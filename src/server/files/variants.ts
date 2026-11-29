// Smaller copies of the chat's images, for the chat view: a thumbnail for
// the strips, the cards and the screenshots in a trace ("thumb"), and a copy
// for an image shown in a reply ("view"). A chat can hold hundreds of photos
// of many megabytes each, and showing them small from the originals made
// opening such a chat pull hundreds of megabytes. A copy is made the first
// time it is asked for, stored with its attachment (the AttachmentVariant
// model) and served from then on. The original is served where the whole
// image is wanted (the viewer, a new tab, a download), and for an image that
// needs no copy: one that is small already, an SVG, a GIF shown in a reply
// (it may be animated), or one that cannot be read.

import sharp from "sharp";
import { isInlineImage, type ImageSize } from "@/lib/files";
import { isUniqueConstraintError, prisma } from "@/server/db/prisma";

/** The longest side of each size, in pixels: twice what the chat shows them at, for high-density screens. */
export const VARIANT_SIDES: Record<ImageSize, number> = { thumb: 512, view: 1280 };
// An original that fits the side and has at most this many bytes is served as it is
const KEEP_BYTES: Record<ImageSize, number> = { thumb: 100 * 1024, view: 1024 * 1024 };
// Most copies in the making at once: a chat opened with hundreds of images asks
// for all of them at once, and the server may be small
const MAX_JOBS = 2;
// An image of more pixels than this is served as it is: decoding it takes too much memory
const MAX_PIXELS = 80_000_000;

/** The size a request asks for, or null for the original. */
export const parseImageSize = (raw: string | null): ImageSize | null => (raw === "thumb" || raw === "view" ? raw : null);

export type Variant = { mimeType: string; data: Buffer<ArrayBuffer> };

type Made = Variant & { width: number; height: number };

// The copies that are being made, by attachment id and size: a second request for one waits for the first
const making = new Map<string, Promise<Variant | null>>();

let jobs = 0;
const queue: (() => void)[] = [];

/** Runs `job` once fewer than MAX_JOBS run. */
async function withJob<T>(job: () => Promise<T>): Promise<T> {
  if (jobs >= MAX_JOBS) await new Promise<void>((resolve) => queue.push(resolve));
  jobs++;
  try {
    return await job();
  } finally {
    jobs--;
    queue.shift()?.();
  }
}

/**
 * The copy of `size` of the image `data`, whose type is `mimeType`, or null
 * when the original will do: it fits the size and is small, or it is a GIF
 * shown in a reply. The copy is turned the way the camera held the original,
 * a JPEG, or a PNG when the original has transparency. Throws when the image
 * cannot be read.
 */
export async function makeVariant(data: Buffer, mimeType: string, size: ImageSize): Promise<Made | null> {
  if (mimeType === "image/gif" && size === "view") return null;
  const side = VARIANT_SIDES[size];
  const image = sharp(data, { limitInputPixels: MAX_PIXELS, animated: false }).rotate();
  const meta = await image.metadata();
  // As shown: an EXIF orientation of 5 to 8 turns the image on its side
  const [width, height] = (meta.orientation ?? 1) >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
  if (Math.max(width, height) <= side && data.length <= KEEP_BYTES[size]) return null;
  const resized = image.resize({ width: side, height: side, fit: "inside", withoutEnlargement: true });
  const alpha = !!meta.hasAlpha;
  const out = await (alpha ? resized.png() : resized.jpeg({ quality: 82, mozjpeg: true })).toBuffer({ resolveWithObject: true });
  // A copy: what sharp gives is typed more loosely than what the store takes
  return { mimeType: alpha ? "image/png" : "image/jpeg", data: Buffer.from(out.data), width: out.info.width, height: out.info.height };
}

/**
 * The copy of `size` of the image attachment `id`, whose type is `mimeType`:
 * the stored one, or one made now and stored. Null when the original is to
 * be served (see makeVariant), also when the image cannot be read. `original`
 * reads the attachment's bytes, only when a copy has to be made.
 */
export async function imageVariant(id: string, mimeType: string, size: ImageSize, original: () => Promise<Buffer>): Promise<Variant | null> {
  if (!isInlineImage(mimeType)) return null;
  const stored = await prisma.attachmentVariant.findUnique({
    where: { attachmentId_kind: { attachmentId: id, kind: size } },
    select: { mimeType: true, data: true },
  });
  if (stored) return { mimeType: stored.mimeType, data: Buffer.from(stored.data) };

  const key = `${id}:${size}`;
  const pending = making.get(key);
  if (pending) return pending;
  const make = withJob(async () => {
    const data = await original();
    let made: Made | null;
    try {
      made = await makeVariant(data, mimeType, size);
    } catch (err) {
      console.error(`Making the ${size} copy of image ${id} failed: ${(err as Error)?.message || err}`);
      return null;
    }
    if (!made) return null;
    try {
      await prisma.attachmentVariant.create({
        data: { attachmentId: id, kind: size, mimeType: made.mimeType, width: made.width, height: made.height, size: made.data.length, data: made.data },
      });
    } catch (err) {
      // Made twice at once (the first copy is stored), or the attachment is gone meanwhile: this copy still serves
      if (!isUniqueConstraintError(err)) console.error(`Storing the ${size} copy of image ${id} failed: ${(err as Error)?.message || err}`);
    }
    return { mimeType: made.mimeType, data: made.data };
  }).finally(() => making.delete(key));
  making.set(key, make);
  return make;
}
