import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ImagePreprocessor } from "../src/preprocess.js";

describe("ImagePreprocessor", () => {
  it("normalizes an image and returns dimensions", async () => {
    const input = await sharp({
      create: {
        width: 160,
        height: 80,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    const prepared = await new ImagePreprocessor().preprocess(input);
    const metadata = await sharp(prepared.buffer).metadata();

    expect(prepared.width).toBeGreaterThan(0);
    expect(prepared.height).toBeGreaterThan(0);
    expect(metadata.format).toBe("png");
  });

  it("upscales and crops a normalized failing region", async () => {
    const input = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();
    const cropped = await new ImagePreprocessor().cropForRetry(input, {
      left: 0.25,
      top: 0.25,
      width: 0.5,
      height: 0.5,
    });
    const metadata = await sharp(cropped).metadata();

    expect(metadata.width).toBeGreaterThan(60);
    expect(metadata.height).toBeGreaterThan(40);
  });

  it("rejects invalid image bytes explicitly", async () => {
    await expect(new ImagePreprocessor().preprocess(Buffer.from("not an image")))
      .rejects.toThrow("could not be decoded");
  });
});
