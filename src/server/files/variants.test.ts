// Tests of the smaller copies of images for the chat view (variants.ts): a
// large photo gets a thumbnail and a view copy, turned the way the camera
// held it, made once and then stored; a small image, a GIF shown in a reply
// and an SVG are served as they are.

import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { prisma } from "@/server/db/prisma";
import { addMessage, newConversation, newUser } from "@/test/db";
import { imageVariant, makeVariant, parseImageSize, VARIANT_SIDES } from "./variants";

/** A JPEG photo of `width` by `height` with noise in it, so that it has the bytes a photo has. */
const photo = (width: number, height: number, orientation?: number) => {
  const image = sharp({ create: { width, height, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg({ quality: 90 });
  return (orientation ? image.withMetadata({ orientation }) : image).toBuffer();
};

const sizeOf = async (data: Buffer) => {
  const { width, height, hasAlpha, format } = await sharp(data).metadata();
  return { width, height, hasAlpha, format };
};

async function storedImage(data: Buffer, mimeType = "image/jpeg") {
  const conversationId = await newConversation(await newUser());
  const messageId = await addMessage(conversationId, { role: "tool", content: "", toolName: "web_fetch" });
  const file = await prisma.messageAttachment.create({ data: { messageId, name: "photo.jpg", mimeType, data: Buffer.from(data), size: data.length }, select: { id: true } });
  return file.id;
}

describe("the copy of an image", () => {
  it("fits the side of its size, as a JPEG", async () => {
    const large = await photo(3000, 2000);
    const thumb = (await makeVariant(large, "image/jpeg", "thumb"))!;
    expect(thumb).toMatchObject({ mimeType: "image/jpeg", width: VARIANT_SIDES.thumb, height: 341 });
    expect(await sizeOf(thumb.data)).toMatchObject({ width: 512, height: 341, format: "jpeg" });
    expect(thumb.data.length).toBeLessThan(large.length / 10);
    const view = (await makeVariant(large, "image/jpeg", "view"))!;
    expect(view).toMatchObject({ width: VARIANT_SIDES.view, height: 853 });
  });

  it("is turned the way the camera held the original", async () => {
    // Orientation 6: the camera was turned, so the photo is a portrait
    const view = (await makeVariant(await photo(3000, 2000, 6), "image/jpeg", "view"))!;
    expect(view).toMatchObject({ width: 853, height: 1280 });
    expect(await sizeOf(view.data)).toMatchObject({ width: 853, height: 1280 });
  });

  it("is not made of an image that is small already, but is of one that fits and is heavy", async () => {
    expect(await makeVariant(await photo(400, 300), "image/jpeg", "thumb")).toBeNull();
    expect(await makeVariant(await photo(400, 300), "image/jpeg", "view")).toBeNull();
    // A PNG of noise at the thumbnail's size is far over the bytes a thumbnail may have
    const heavy = await sharp({ create: { width: 500, height: 500, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).png().toBuffer();
    expect(heavy.length).toBeGreaterThan(100 * 1024);
    const thumb = (await makeVariant(heavy, "image/png", "thumb"))!;
    expect(thumb).toMatchObject({ mimeType: "image/jpeg", width: 500, height: 500 });
    expect(thumb.data.length).toBeLessThan(heavy.length);
  });

  it("keeps transparency, as a PNG", async () => {
    const clear = await sharp({ create: { width: 2000, height: 1000, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer();
    const thumb = (await makeVariant(clear, "image/png", "thumb"))!;
    expect(thumb).toMatchObject({ mimeType: "image/png", width: 512, height: 256 });
    expect(await sizeOf(thumb.data)).toMatchObject({ hasAlpha: true, format: "png" });
  });

  it("is a still thumbnail of a GIF, which is shown in a reply as it is", async () => {
    const gif = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 30 } } }).gif().toBuffer();
    expect(await makeVariant(gif, "image/gif", "view")).toBeNull();
    const thumb = (await makeVariant(gif, "image/gif", "thumb"))!;
    expect(thumb).toMatchObject({ width: 512, height: 384 });
  });

  it("is refused for what is not an image", async () => {
    await expect(makeVariant(Buffer.from("not an image"), "image/jpeg", "thumb")).rejects.toThrow();
  });
});

describe("the copy of an image attachment", () => {
  it("is made once, stored, and served from the store from then on", async () => {
    const large = await photo(3000, 2000);
    const id = await storedImage(large);
    let reads = 0;
    const original = async () => {
      reads++;
      return large;
    };
    const first = (await imageVariant(id, "image/jpeg", "thumb", original))!;
    expect(first.mimeType).toBe("image/jpeg");
    expect(reads).toBe(1);
    const stored = await prisma.attachmentVariant.findUnique({ where: { attachmentId_kind: { attachmentId: id, kind: "thumb" } } });
    expect(stored).toMatchObject({ mimeType: "image/jpeg", width: 512, height: 341, size: first.data.length });
    const again = (await imageVariant(id, "image/jpeg", "thumb", original))!;
    expect(reads).toBe(1);
    expect(again.data.equals(first.data)).toBe(true);
    // The other size is a copy of its own
    expect(await imageVariant(id, "image/jpeg", "view", original)).toMatchObject({ mimeType: "image/jpeg" });
    expect(reads).toBe(2);
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(2);
  });

  it("is made once when asked for twice at once", async () => {
    const large = await photo(3000, 2000);
    const id = await storedImage(large);
    let reads = 0;
    const original = async () => {
      reads++;
      return large;
    };
    const [a, b] = await Promise.all([imageVariant(id, "image/jpeg", "view", original), imageVariant(id, "image/jpeg", "view", original)]);
    expect(reads).toBe(1);
    expect(a!.data.equals(b!.data)).toBe(true);
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(1);
  });

  it("goes with its attachment", async () => {
    const id = await storedImage(await photo(3000, 2000));
    await imageVariant(id, "image/jpeg", "thumb", async () => (await prisma.messageAttachment.findUniqueOrThrow({ where: { id } })).data as Buffer);
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(1);
    await prisma.messageAttachment.delete({ where: { id } });
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(0);
  });

  it("is null, without reading the original, for a small image, an image that cannot be read, and what is not an image", async () => {
    const small = await photo(400, 300);
    const id = await storedImage(small);
    expect(await imageVariant(id, "image/jpeg", "thumb", async () => small)).toBeNull();
    const broken = await storedImage(Buffer.from("not an image"));
    expect(await imageVariant(broken, "image/jpeg", "thumb", async () => Buffer.from("not an image"))).toBeNull();
    let read = false;
    expect(
      await imageVariant(await storedImage(Buffer.from("<svg/>"), "image/svg+xml"), "image/svg+xml", "thumb", async () => {
        read = true;
        return Buffer.from("<svg/>");
      })
    ).toBeNull();
    expect(read).toBe(false);
  });
});

it("reads the size a request asks for", () => {
  expect(parseImageSize("thumb")).toBe("thumb");
  expect(parseImageSize("view")).toBe("view");
  expect(parseImageSize("large")).toBeNull();
  expect(parseImageSize(null)).toBeNull();
});
