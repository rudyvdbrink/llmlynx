import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError } from "@/server/http";
import { disposition, FILE_CSP, PDF_CSP } from "@/server/files/served";
import { fileData } from "@/server/files/store";
import { imageVariant, parseImageSize } from "@/server/files/variants";
import { isInlineImage, isPdf, isSvg } from "@/lib/files";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/attachments/:id[?download=1][?size=thumb|view] -> the file: a
// screenshot a tool returned, a file the user attached, or one of the chat's
// sandbox (made by a tool, code or a download), any version of it. Only for
// the user whose conversation it belongs to. Images, SVG and PDF show in the
// browser (unless ?download=1), SVG without running its scripts and PDF in
// the browser's own viewer; every other file only downloads, so that a file
// such as HTML never runs on this site (HTML shows in a sandboxed frame
// instead, see ./frame). With ?size, an image comes as a smaller copy for the
// chat view (see server/files/variants.ts), or as it is when it needs none.
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  // Without the bytes: a copy that is stored already does not need them
  const attachment = await prisma.messageAttachment.findFirst({
    where: { id, deleted: false, message: { conversation: { userId: user.id } } },
    select: { mimeType: true, name: true },
  });
  if (!attachment) return jsonError("Not found", 404);

  const params = new URL(req.url).searchParams;
  const download = params.get("download") === "1";
  const size = download ? null : parseImageSize(params.get("size"));
  const original = () => fileData(id);
  const copy = size ? await imageVariant(id, attachment.mimeType, size, original) : null;
  const { mimeType, data } = copy ?? { mimeType: attachment.mimeType, data: await original() };
  const inline = (isInlineImage(mimeType) || isSvg(mimeType) || isPdf(mimeType)) && !download;
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": mimeType,
      "Content-Disposition": disposition(inline ? "inline" : "attachment", attachment.name),
      // An attachment never changes, nor does a copy of it
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": inline && isPdf(mimeType) ? PDF_CSP : FILE_CSP,
    },
  });
}
