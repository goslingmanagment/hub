import { createRequire } from "node:module";
import path from "node:path";

import type SharpFactory from "../apps/runtime/node_modules/sharp/lib/index.js";
import { AVATAR_IMAGE_MAX_BYTES, AVATAR_RAW_MAX_BYTES } from "@agency_hub_core/db";
import { describe, expect, it } from "vitest";

import { encodeAvatar } from "../apps/runtime/src/services/avatars/image.ts";

// The picture Hub keeps of an avatar: a small WebP square that says nothing but what it shows. Every picture is drawn here.

const sharp = createRequire(path.resolve("apps/runtime/package.json"))("sharp") as typeof SharpFactory;

const RED = { r: 220, g: 30, b: 30 };
const BLUE = { r: 30, g: 30, b: 220 };
const plain = (width: number, height: number, background: typeof RED = RED) => sharp({ create: { width, height, channels: 3, background } });
const middleOf = async (image: Buffer) => {
  const { data } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (64 * 128 + 64) * 3;
  return [...data.subarray(at, at + 3)];
};
const near = (color: number[], { r, g, b }: typeof RED) => [r, g, b].every((value, i) => Math.abs(value - color[i]!) < 30);

describe("the picture of an avatar", () => {
  it("is a WebP square of 128 px, cut from the middle", async () => {
    const strip = await plain(900, 300, BLUE).composite([{ input: await plain(300, 300).png().toBuffer(), left: 300, top: 0 }]).jpeg().toBuffer();
    const image = (await encodeAvatar(strip))!;
    expect(await sharp(image).metadata()).toMatchObject({ format: "webp", width: 128, height: 128 });
    expect(image.length).toBeLessThanOrEqual(AVATAR_IMAGE_MAX_BYTES);
    expect(near(await middleOf(image), RED)).toBe(true);
    const corner = [...(await sharp(image).removeAlpha().raw().toBuffer()).subarray(0, 3)];
    expect(near(corner, RED)).toBe(true);
  });

  it("carries no EXIF, and stands as the camera held it", async () => {
    const shot = await plain(400, 200).withExif({ IFD0: { Copyright: "Somebody", ImageDescription: "Somewhere" } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect((await sharp(shot).metadata()).exif).toBeDefined();
    const { exif, icc, xmp, orientation } = await sharp((await encodeAvatar(shot))!).metadata();
    expect({ exif, icc, xmp, orientation }).toEqual({ exif: undefined, icc: undefined, xmp: undefined, orientation: undefined });
  });

  it("is the first frame of an animation", async () => {
    const frames = await Promise.all([RED, BLUE].map((color) => plain(200, 200, color).png().toBuffer()));
    const gif = await sharp(frames, { join: { animated: true } }).gif().toBuffer();
    expect((await sharp(gif).metadata()).pages).toBe(2);
    const image = (await encodeAvatar(gif))!;
    expect((await sharp(image).metadata()).pages ?? 1).toBe(1);
    expect(near(await middleOf(image), RED)).toBe(true);
  });

  it("is never blown up, and a see-through one stands on white", async () => {
    expect(await sharp((await encodeAvatar(await plain(60, 60).png().toBuffer()))!).metadata()).toMatchObject({ width: 60, height: 60 });
    const clear = await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    expect(near(await middleOf((await encodeAvatar(clear))!), { r: 255, g: 255, b: 255 })).toBe(true);
  });

  it("is not made of what is no picture, is broken or is too big", async () => {
    const png = await plain(200, 200).png().toBuffer();
    expect(await encodeAvatar(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200"/></svg>'))).toBeNull();
    expect(await encodeAvatar(Buffer.from("<!doctype html><title>Sign in</title>"))).toBeNull();
    expect(await encodeAvatar(Buffer.alloc(0))).toBeNull();
    expect(await encodeAvatar(png.subarray(0, 60))).toBeNull();
    expect(await encodeAvatar(Buffer.concat([png, Buffer.alloc(AVATAR_RAW_MAX_BYTES)]))).toBeNull();
  });
});
