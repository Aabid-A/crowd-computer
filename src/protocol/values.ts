// Values text (docs/PROTOCOL.md): a tile's values as base64 of little-endian
// Uint16s, so results and log entries stay compact. Browser-safe.

/** Smooth iteration counts are kept in 64ths of an iteration. */
export const SMOOTH_SCALE = 64;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function encodeValues(values: ArrayLike<number>): string {
  let binary = "";
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    binary += String.fromCharCode(value & 0xff, (value >>> 8) & 0xff);
  }
  return btoa(binary);
}

/** The values in `text`. Assumes it passed `isValuesText`. */
export function decodeValues(text: string): Uint16Array {
  const binary = atob(text);
  const values = new Uint16Array(binary.length >>> 1);
  for (let i = 0; i < values.length; i++) values[i] = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8);
  return values;
}

/** Whether `text` is base64 of a whole number of values, at most `max` of them. */
export function isValuesText(text: string, max: number): boolean {
  if (text.length > Math.ceil((2 * max) / 3) * 4 || !BASE64.test(text)) return false;
  const bytes = (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);
  return bytes % 2 === 0 && bytes / 2 <= max;
}
