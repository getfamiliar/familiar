import sharp from "sharp";

/** Bounding box of an automation's preview image (fit inside, aspect kept). */
export const THUMBNAIL_SIZE = { width: 320, height: 240 } as const;

/** JPEG quality of the preview image. */
const THUMBNAIL_QUALITY = 70;

/**
 * Shrink a screencast frame to the preview image stored in
 * `automation.json`.
 *
 * @param frame A JPEG frame of the live view.
 * @returns `data:image/jpeg;base64,…`, at most {@link THUMBNAIL_SIZE}.
 * @throws Error when the frame cannot be decoded.
 */
export async function thumbnailDataUrl(frame: Uint8Array): Promise<string> {
    const jpeg = await sharp(frame)
        .resize(THUMBNAIL_SIZE.width, THUMBNAIL_SIZE.height, {
            fit: "inside",
            withoutEnlargement: true,
        })
        .jpeg({ quality: THUMBNAIL_QUALITY })
        .toBuffer();
    return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}
