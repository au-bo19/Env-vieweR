/** Color calculations for tests and probes (pure functions, no DOM). */

/** The WCAG 2 relative luminance of an sRGB color, from channels of 0 to 255. */
export function luminance(rgb: readonly number[]): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0] ?? 0) + 0.7152 * lin(rgb[1] ?? 0) + 0.0722 * lin(rgb[2] ?? 0);
}

/** The WCAG 2 contrast ratio between two opaque colors (1 to 21), rounded to two decimals. */
export function contrastRatio(a: readonly number[], b: readonly number[]): number {
  const la = luminance(a), lb = luminance(b);
  const r = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  return Math.round(r * 100) / 100;
}
