import { AVATAR_IMAGE_MAX_BYTES, AVATAR_RAW_MAX_BYTES } from "@agency_hub_core/db";

import { loadSharp, MEDIA_DESCRIBE_MAX_INPUT_PIXELS, sniffImageFormat } from "../ai-media-describe/image.ts";

/** Twice the largest circle a screen draws (Details, 42 px; the page's, 44 px), and then some. */
export const AVATAR_EDGE_PX = 128;

const ACCEPTED_FORMATS = new Set(["jpeg", "png", "webp", "gif", "avif", "heif"]);

/**
 * The picture Hub keeps of an avatar: the middle square, 128 px at most, WebP, the first frame of an animation, no EXIF
 * and no place it was taken at (sharp writes none unless told to); a see-through one stands on white, over the letter
 * under it. Null: not a picture, or one that does not fit.
 */
export async function encodeAvatar(bytes: Uint8Array): Promise<Buffer | null> {
  if (bytes.length > AVATAR_RAW_MAX_BYTES || sniffImageFormat(bytes) === null) return null;
  const sharp = await loadSharp();
  try {
    const source = sharp(bytes, { limitInputPixels: MEDIA_DESCRIBE_MAX_INPUT_PIXELS, failOn: "error", pages: 1 });
    const { format } = await source.metadata();
    if (!format || !ACCEPTED_FORMATS.has(format)) return null;
    const square = source.autoOrient().flatten({ background: "#ffffff" })
      .resize(AVATAR_EDGE_PX, AVATAR_EDGE_PX, { fit: "cover", position: "centre", withoutEnlargement: true });
    for (const quality of [80, 60]) {
      const image = await square.clone().webp({ quality }).toBuffer();
      if (image.length <= AVATAR_IMAGE_MAX_BYTES) return image;
    }
    return null;
  } catch {
    return null;
  }
}
