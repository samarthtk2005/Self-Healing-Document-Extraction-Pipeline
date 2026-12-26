import sharp from "sharp";
import {
  BoundingBoxSchema,
  type NormalizedBoundingBox,
} from "./schemas/invoice.js";
import { InvalidDocumentError } from "./errors.js";

const MAX_INPUT_PIXELS = 40_000_000;

export interface PreparedImage {
  buffer: Buffer;
  width: number;
  height: number;
  deskewAngle: number;
}

export interface DocumentPreprocessor {
  preprocess(input: Buffer): Promise<PreparedImage>;
  cropForRetry(
    image: Buffer,
    box?: NormalizedBoundingBox,
  ): Promise<Buffer>;
}

export class ImagePreprocessor implements DocumentPreprocessor {
  async preprocess(input: Buffer): Promise<PreparedImage> {
    if (input.length === 0) {
      throw new InvalidDocumentError("Image is empty");
    }
    try {
      const deskewAngle = await estimateSkewAngle(input);
      const { data, info } = await sharp(input, {
        limitInputPixels: MAX_INPUT_PIXELS,
      })
        .rotate()
        .rotate(deskewAngle, {
          background: { r: 255, g: 255, b: 255, alpha: 1 },
        })
        .greyscale()
        .normalise()
        .median(3)
        .raw()
        .toBuffer({ resolveWithObject: true });

      const thresholded = adaptiveThreshold(data, info.width, info.height);
      const buffer = await sharp(thresholded, {
        raw: { width: info.width, height: info.height, channels: 1 },
      })
        .png()
        .toBuffer();
      return {
        buffer,
        width: info.width,
        height: info.height,
        deskewAngle,
      };
    } catch (error) {
      throw new InvalidDocumentError("Uploaded image could not be decoded", {
        cause: error,
      });
    }
  }

  async cropForRetry(
    image: Buffer,
    box?: NormalizedBoundingBox,
  ): Promise<Buffer> {
    const metadata = await sharp(image, {
      limitInputPixels: MAX_INPUT_PIXELS,
    }).metadata();
    if (!metadata.width || !metadata.height) {
      throw new Error("Unable to read image dimensions for retry crop");
    }

    let pipeline = sharp(image, { limitInputPixels: MAX_INPUT_PIXELS });
    if (box) {
      const validated = BoundingBoxSchema.parse(box);
      const paddingX = Math.max(4, Math.round(validated.width * metadata.width * 0.12));
      const paddingY = Math.max(4, Math.round(validated.height * metadata.height * 0.2));
      const left = Math.max(0, Math.floor(validated.left * metadata.width) - paddingX);
      const top = Math.max(0, Math.floor(validated.top * metadata.height) - paddingY);
      const right = Math.min(
        metadata.width,
        Math.ceil((validated.left + validated.width) * metadata.width) + paddingX,
      );
      const bottom = Math.min(
        metadata.height,
        Math.ceil((validated.top + validated.height) * metadata.height) + paddingY,
      );
      pipeline = pipeline.extract({
        left,
        top,
        width: Math.max(1, right - left),
        height: Math.max(1, bottom - top),
      });
    }

    const { data, info } = await pipeline
      .resize({
        width: 1800,
        height: 1800,
        fit: "inside",
        withoutEnlargement: false,
      })
      .rotate()
      .greyscale()
      .normalise()
      .median(3)
      .raw()
      .toBuffer({ resolveWithObject: true });
    return sharp(adaptiveThreshold(data, info.width, info.height), {
      raw: { width: info.width, height: info.height, channels: 1 },
    })
      .png()
      .toBuffer();
  }
}

export class MockPreprocessor implements DocumentPreprocessor {
  async preprocess(input: Buffer): Promise<PreparedImage> {
    if (input.length === 0) {
      throw new InvalidDocumentError("Mock fixture is empty");
    }
    return { buffer: input, width: 0, height: 0, deskewAngle: 0 };
  }

  async cropForRetry(image: Buffer): Promise<Buffer> {
    return image;
  }
}

export async function estimateSkewAngle(input: Buffer): Promise<number> {
  const { data, info } = await sharp(input, {
    limitInputPixels: MAX_INPUT_PIXELS,
  })
    .rotate()
    .resize({ width: 900, height: 900, fit: "inside", withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const baseline = projectionScore(data, info.width, info.height, 0);
  let bestAngle = 0;
  let bestScore = baseline;
  for (let angle = -5; angle <= 5.001; angle += 0.5) {
    if (angle === 0) {
      continue;
    }
    const score = projectionScore(data, info.width, info.height, angle);
    if (score > bestScore) {
      bestScore = score;
      bestAngle = angle;
    }
  }
  return bestScore >= baseline * 1.03 ? bestAngle : 0;
}

function projectionScore(
  pixels: Buffer,
  width: number,
  height: number,
  angleDegrees: number,
): number {
  const angle = (angleDegrees * Math.PI) / 180;
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const centerX = width / 2;
  const centerY = height / 2;
  const rows = new Uint32Array(height + width);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (pixels[y * width + x]! >= 180) {
        continue;
      }
      const rotatedY = Math.round(
        (x - centerX) * sin + (y - centerY) * cos + centerY,
      );
      if (rotatedY >= 0 && rotatedY < rows.length) {
        rows[rotatedY] = rows[rotatedY]! + 1;
      }
    }
  }

  let score = 0;
  for (const rowCount of rows) {
    score += rowCount * rowCount;
  }
  return score;
}

function adaptiveThreshold(
  pixels: Buffer,
  width: number,
  height: number,
): Buffer {
  const tileSize = 32;
  const columns = Math.ceil(width / tileSize);
  const rows = Math.ceil(height / tileSize);
  const sums = new Float64Array(columns * rows);
  const counts = new Uint32Array(columns * rows);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const tile = Math.floor(y / tileSize) * columns + Math.floor(x / tileSize);
      sums[tile] = sums[tile]! + pixels[y * width + x]!;
      counts[tile] = counts[tile]! + 1;
    }
  }

  const thresholds = sums.map((sum, index) =>
    Math.max(70, Math.min(220, sum / Math.max(1, counts[index]!) - 12)),
  );
  const result = Buffer.allocUnsafe(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const tile = Math.floor(y / tileSize) * columns + Math.floor(x / tileSize);
      result[y * width + x] =
        pixels[y * width + x]! < thresholds[tile]! ? 0 : 255;
    }
  }
  return result;
}
