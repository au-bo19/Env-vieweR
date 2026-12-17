/**
 * A small seeded generator for the fuzz tests: splitmix64, so that the seed alone is sufficient to replay a failed
 * input. The Python and Julia frame runners use their own splitmix64, only for chunk sizes. This module makes the
 * inputs themselves.
 */
const M64 = (1n << 64n) - 1n;

export class Rng {
  private s: bigint;
  constructor(seed: number | bigint) {
    this.s = BigInt.asUintN(64, BigInt(seed));
  }

  /** The next 64 random bits. */
  next64(): bigint {
    this.s = (this.s + 0x9e3779b97f4a7c15n) & M64;
    let z = this.s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
    return z ^ (z >> 31n);
  }

  /** A float in [0, 1). */
  float(): number {
    return Number(this.next64() >> 11n) / 2 ** 53;
  }

  /** An integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.float() * n);
  }

  /** An integer in [lo, hi]. */
  range(lo: number, hi: number): number {
    return lo + this.int(hi - lo + 1);
  }

  chance(p: number): boolean {
    return this.float() < p;
  }

  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }

  bytes(n: number): Uint8Array {
    const b = new Uint8Array(n);
    for (let i = 0; i < n; i++) b[i] = this.int(256);
    return b;
  }

  /** A size, usually small: 0 to 8 often, up to `max` seldom. */
  size(max: number): number {
    const r = this.float();
    if (r < 0.5) return this.int(9);
    if (r < 0.85) return this.int(Math.min(max, 64) + 1);
    if (r < 0.97) return this.int(Math.min(max, 1024) + 1);
    return this.int(max + 1);
  }
}
