import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** A fresh session token: 32 hex characters (128 bits). */
export function newToken(): string {
  return randomBytes(16).toString('hex');
}

/** Constant-time comparison. Returns false for anything that is not a string. */
export function tokenEquals(expected: string, got: unknown): boolean {
  if (typeof got !== 'string') return false;
  // Hash both sides so lengths match and timing does not reveal the length.
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(got).digest();
  return timingSafeEqual(a, b) && got.length === expected.length;
}
