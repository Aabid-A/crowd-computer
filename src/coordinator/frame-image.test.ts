import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { encodePng } from "./frame-image.js";

describe("encodePng", () => {
  it("writes a PNG signature, the size, and the rows behind filter bytes", () => {
    const png = encodePng(2, 2, Uint8Array.from([0, 255, 10, 20]));
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([2, 2]);
    const idatLength = png.readUInt32BE(33);
    expect([...inflateSync(png.subarray(41, 41 + idatLength))]).toEqual([0, 0, 255, 0, 10, 20]);
  });
});
