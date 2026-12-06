import { describe, expect, it } from "vitest";
import { decodeValues, encodeValues, isValuesText } from "./values.js";

describe("values text", () => {
  it("round-trips 16-bit values in about 2.7 bytes each", () => {
    const values = Array.from({ length: 4096 }, (_, n) => (n * 37) % 65536);
    const text = encodeValues(values);
    expect([...decodeValues(text)]).toEqual(values);
    expect(text.length).toBe(Math.ceil(8192 / 3) * 4);
    expect(isValuesText(text, 4096)).toBe(true);
  });

  it("refuses text that is not base64 of a whole number of values, or too many", () => {
    expect(isValuesText("", 4)).toBe(true);
    expect(isValuesText("AQ==", 4)).toBe(false);
    expect(isValuesText("AQI=", 4)).toBe(true);
    expect(isValuesText("AQID", 4)).toBe(false);
    expect(isValuesText("AQIDBA==", 4)).toBe(true);
    expect(isValuesText("AQ I=", 4)).toBe(false);
    expect(isValuesText(encodeValues([1, 2, 3, 4, 5]), 4)).toBe(false);
  });
});
