/**
 * The fuzz test of the frame decoders.
 *
 * Inputs: mutations of the framing conformance cases (protocol/conformance/framing/cases.json), valid frames
 * around hostile headers, and random bytes. The TypeScript decoder here and the Python and Julia decoders
 * (agents/python/tests/support/fuzz_frames.py, agents/julia/VarPaneAgent/test/fuzz_frames.jl) decode each input
 * from the same file. Each decoder gets the input complete, byte by byte, in 7-byte chunks and in random chunks.
 * Each runner prints the same canonical result, and the three must agree: the same frames, or the same error
 * kind after the same frames.
 *
 * The canonical form: headers as `n`, `t`, `f`, `#<float64 bits in hex>` (0 for the two zeros, inf, -inf),
 * `s<UTF-16 code units in hex>`, `[…]`, and `{key:value,…}` sorted by key. Payloads in hex.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FrameDecoder, FramingError } from '../../protocol/framing.ts';
import { Rng } from './rng.ts';

export interface FrameInput {
  id: number;
  hex: string;
  max: number;
}

const REPO = path.resolve(import.meta.dirname, '..', '..');
export const DEFAULT_MAX = 64 * 1024 * 1024;
const HANDSHAKE_MAX = 64 * 1024;

function baseCases(): { bytes: Uint8Array; max: number }[] {
  const cases = JSON.parse(fs.readFileSync(path.join(REPO, 'protocol', 'conformance', 'framing', 'cases.json'), 'utf8'));
  return cases.decode.map((c: { input_hex: string; max_frame_len?: number }) => ({
    bytes: new Uint8Array(Buffer.from(c.input_hex, 'hex')),
    max: c.max_frame_len ?? cases.default_max_frame_len,
  }));
}

// ---- hostile JSON text ---------------------------------------------------------------------------

const KEYS = ['type', 'id', 'method', 'params', 'result', 'error', 'token', 'protocol', '', 'é', '__proto__', 'constructor', 'a'];
const NUMBERS = ['0', '-0', '1', '-1', '0.0', '-0.0', '1e2', '1E+2', '1e-2', '0.1', '9007199254740991', '9007199254740992', '9007199254740993',
  '-9007199254740993', '9223372036854775807', '9223372036854775808', '-9223372036854775809', '18446744073709551616', '1e308', '1.7976931348623157e308',
  '1e309', '-1e309', '5e-324', '1e-400', '2.2250738585072014e-308', '123456789012345678901234567890', '0.30000000000000004', '1.0e0', '4.35'];
const ESCAPES = ['\\"', '\\\\', '\\/', '\\b', '\\f', '\\n', '\\r', '\\t', '\\u0000', '\\u001f', '\\u00e9', '\\u00E9', '\\u2028', '\\uffff', '\\ufeff',
  '\\ud83d\\ude00', '\\uD83D\\uDE00'];
const RAW = ['a', 'é', '漢', '😀', '\u007f', ' ', '�', ' ', 'z'];

function jsonString(r: Rng, maxLen = 40): string {
  let s = '"';
  const n = r.size(maxLen);
  for (let i = 0; i < n; i++) {
    const k = r.float();
    if (k < 0.15) s += r.pick(ESCAPES);
    else if (k < 0.3) s += r.pick(RAW);
    else s += String.fromCharCode(0x61 + r.int(26));
  }
  return s + '"';
}

function jsonValue(r: Rng, depth: number): string {
  const k = r.float();
  if (depth > 6 || k < 0.55) {
    const s = r.float();
    if (s < 0.3) return r.pick(NUMBERS);
    if (s < 0.75) return jsonString(r);
    return r.pick(['true', 'false', 'null']);
  }
  return k < 0.8 ? jsonObject(r, depth + 1) : jsonArray(r, depth + 1);
}

const ws = (r: Rng) => (r.chance(0.85) ? '' : r.pick([' ', '\t', '\n', '\r', '  \r\n ']));

function jsonArray(r: Rng, depth: number): string {
  const n = r.size(6);
  const items: string[] = [];
  for (let i = 0; i < n; i++) items.push(ws(r) + jsonValue(r, depth) + ws(r));
  return `[${items.join(',')}]`;
}

function jsonObject(r: Rng, depth: number): string {
  const n = r.size(6);
  const items: string[] = [];
  for (let i = 0; i < n; i++) {
    const key = r.chance(0.7) ? JSON.stringify(r.pick(KEYS)) : jsonString(r, 8);
    items.push(`${ws(r)}${key}${ws(r)}:${ws(r)}${jsonValue(r, depth)}${ws(r)}`);
  }
  if (n > 0 && r.chance(0.05)) items.push(items[0]!); // a key two times
  return `{${items.join(',')}}`;
}

/** Breaks valid JSON text in one of the ways that the protocol does not permit. */
function breakJson(r: Rng, t: string): string {
  switch (r.int(14)) {
    case 0: return t.replace(/}$/, ',}');
    case 1: return t.replace(/}$/, ',"x":NaN}');
    case 2: return t.replace(/}$/, ',"x":Infinity}');
    case 3: return t.replace(/}$/, ',"x":-Infinity}');
    case 4: return `/* c */${t}`;
    case 5: return `﻿${t}`;
    case 6: return t.replace(/}$/, ",'x':1}");
    case 7: return t.replace(/}$/, ',"x":01}');
    case 8: return t.replace(/}$/, ',"x":+1}');
    case 9: return t.replace(/}$/, ',"x":.5}');
    case 10: return t.replace(/}$/, ',"x":"a\u0001b"}');
    case 11: return t.slice(0, r.int(t.length));
    case 12: return `${t}${r.pick(['x', '{}', ' ', '\f', '0'])}`;
    default: return t.replace(/}$/, ',"x":tru}');
  }
}

/** Headers outside the limits of the protocol ("Header limits" in the README): added seldom, identified by openFeatures(). */
function openCase(r: Rng): string {
  switch (r.int(3)) {
    case 0: return `{"s":"a${r.pick(['\\ud800', '\\udc00', '\\ud83d x', '\\ude00\\ud83d'])}b"}`;
    case 1: { const d = r.range(480, 1100); return `{"x":${'['.repeat(d)}${']'.repeat(d)}}`; }
    default: return `{"n":${'7'.repeat(r.range(4200, 12000))}}`;
  }
}

/** The text of a header: usually a valid object, sometimes broken, a different JSON value, or an open question. */
function headerText(r: Rng): string {
  const k = r.float();
  if (k < 0.02) return openCase(r);
  if (k < 0.07) return jsonValue(r, 6); // a scalar or (rarely) an array: not_object
  if (k < 0.1) return jsonArray(r, 1);
  const t = `${ws(r)}${jsonObject(r, 0)}${ws(r)}`;
  return r.chance(0.2) ? breakJson(r, t) : t;
}

const enc = new TextEncoder();
const BAD_UTF8 = [[0xc0, 0x80], [0xed, 0xa0, 0x80], [0x80], [0xe6, 0xbc], [0xf8, 0x88, 0x80, 0x80, 0x80], [0xff], [0xf4, 0x90, 0x80, 0x80]];

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** One frame around a hostile header: correct lengths, with or without padding, with or without a payload. */
function frame(r: Rng): Uint8Array {
  let h = enc.encode(headerText(r));
  if (r.chance(0.05)) {
    // Invalid UTF-8 in the header.
    const at = r.int(h.length + 1);
    h = concat([h.subarray(0, at), new Uint8Array(r.pick(BAD_UTF8)), h.subarray(at)]);
  }
  const payload = r.chance(0.4) ? r.bytes(r.size(256)) : new Uint8Array(0);
  const pad = payload.length > 0 && r.chance(0.7) ? (8 - ((8 + h.length) % 8)) % 8 : 0;
  const header = concat([h, new Uint8Array(pad).fill(0x20)]);
  return concat([u32(4 + header.length + payload.length), u32(header.length), header, payload]);
}

const EDGE_LENS = (len: number, max: number) => [0, 1, 3, 4, 5, 8, len - 4, len - 3, len + 1, max, max + 1, 2 ** 31, 2 ** 32 - 1, HANDSHAKE_MAX, HANDSHAKE_MAX + 1];

/** 1 to 4 mutations of `b`. */
function mutate(r: Rng, b: Uint8Array, others: Uint8Array[], max: number): Uint8Array {
  let out = b.slice();
  const n = r.range(1, 4);
  for (let i = 0; i < n; i++) {
    const len = out.length;
    switch (r.int(9)) {
      case 0: if (len) out[r.int(len)]! ^= 1 << r.int(8); break;
      case 1: if (len) out[r.int(len)] = r.int(256); break;
      case 2: { const at = r.int(len + 1); out = concat([out.subarray(0, at), r.bytes(r.range(1, 8)), out.subarray(at)]); break; }
      case 3: { if (!len) break; const at = r.int(len); out = concat([out.subarray(0, at), out.subarray(Math.min(len, at + r.range(1, 8)))]); break; }
      case 4: { if (!len) break; const at = r.int(len); const e = Math.min(len, at + r.range(1, 16)); out = concat([out.subarray(0, e), out.subarray(at, e), out.subarray(e)]); break; }
      case 5: case 6: {
        // A length field: frame_len (0) or header_len (4) of the first frame, or a random offset.
        if (len < 8) break;
        const at = r.chance(0.7) ? r.pick([0, 4]) : r.int(len - 3);
        out.set(u32(r.pick(EDGE_LENS(len, max)) + (r.chance(0.2) ? r.range(-2, 2) : 0)), at);
        break;
      }
      case 7: out = out.subarray(0, r.int(len + 1)).slice(); break;
      default: { const o = r.pick(others); out = concat([out.subarray(0, r.int(len + 1)), o.subarray(r.int(o.length + 1))]); break; }
    }
  }
  return out;
}

/** The fuzz inputs for `seed`: `n` of them, IDs `first`… */
export function frameInputs(seed: number, n: number, first = 0): FrameInput[] {
  const base = baseCases();
  const others = base.map((c) => c.bytes);
  const out: FrameInput[] = [];
  for (let i = 0; i < n; i++) {
    const id = first + i;
    const r = new Rng(BigInt(seed) * 1_000_003n + BigInt(id));
    const k = r.float();
    const max = r.chance(0.8) ? DEFAULT_MAX : r.chance(0.5) ? HANDSHAKE_MAX : r.range(8, 300);
    let bytes: Uint8Array;
    if (k < 0.4) {
      const c = r.pick(base);
      bytes = mutate(r, c.bytes, others, c.max);
    } else if (k < 0.9) {
      const frames: Uint8Array[] = [];
      const nf = r.chance(0.7) ? 1 : r.range(2, 4);
      for (let j = 0; j < nf; j++) frames.push(frame(r));
      bytes = concat(frames);
      if (r.chance(0.3)) bytes = mutate(r, bytes, others, max);
    } else {
      bytes = r.bytes(r.size(64));
    }
    out.push({ id, hex: Buffer.from(bytes).toString('hex'), max });
  }
  return out;
}

// ---- the canonical outcome -------------------------------------------------------------------------

const f64 = new DataView(new ArrayBuffer(8));
function numCanon(x: number): string {
  if (x === 0) return '0';
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf';
  f64.setFloat64(0, x);
  return f64.getBigUint64(0).toString(16).padStart(16, '0');
}
function u16hex(s: string): string {
  let h = '';
  for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).padStart(4, '0');
  return h;
}

export function canon(v: unknown): string {
  if (v === null) return 'n';
  if (v === true) return 't';
  if (v === false) return 'f';
  if (typeof v === 'number') return `#${numCanon(v)}`;
  if (typeof v === 'string') return `s${u16hex(v)}`;
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).map((k) => [u16hex(k), k] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `{${keys.map(([h, k]) => `${h}:${canon(o[k])}`).join(',')}}`;
}

/** The chunk sizes of a chunk plan: 0 complete, 1 byte by byte, 7, or splitmix64-random (seed = id) up to 300. */
export function chunkPlans(len: number): (number | 'random')[] {
  return len <= 4096 ? [0, 1, 7, 'random'] : [0, 7, 'random'];
}

/** Decodes `bytes` one time with the chunk plan `plan`. Returns the canonical result. */
function decodeOnce(bytes: Uint8Array, max: number, plan: number | 'random', id: number): string {
  const d = new FrameDecoder(max);
  const parts: string[] = [];
  const r = new Rng(id);
  let i = 0;
  try {
    while (i < bytes.length) {
      const step = plan === 0 ? bytes.length : plan === 'random' ? r.range(1, 300) : plan;
      for (const f of d.push(bytes.subarray(i, i + step))) {
        parts.push(`F${canon(f.header)}|${Buffer.from(f.buffer, f.payloadOffset, f.payloadLength).toString('hex')}`);
      }
      i += step;
    }
    d.end();
  } catch (e) {
    if (!(e instanceof FramingError)) return `${parts.join(';')};CRASH ${(e as Error)?.name}: ${(e as Error)?.message}`;
    return `${parts.join(';')};E${e.kind}`;
  }
  return `${parts.join(';')};OK`;
}

export interface Outcome {
  id: number;
  out: string;
  ms: number;
  /** Set when the chunk plans did not agree, or an exception other than a FramingError occurred. */
  problem?: string;
}

/** The result of the TypeScript decoder for one input, examined across the chunk plans. */
export function decodeTs(inp: FrameInput): Outcome {
  const bytes = new Uint8Array(Buffer.from(inp.hex, 'hex'));
  let first: string | undefined;
  let ms = 0;
  let problem: string | undefined;
  for (const plan of chunkPlans(bytes.length)) {
    const t0 = performance.now();
    const out = decodeOnce(bytes, inp.max, plan, inp.id);
    ms = Math.max(ms, performance.now() - t0);
    if (out.includes(';CRASH ')) problem = `plan ${plan}: ${out.slice(out.indexOf('CRASH'))}`;
    if (first === undefined) first = out;
    else if (out !== first && !problem) problem = `plan ${plan} gave another outcome than plan 0`;
  }
  return { id: inp.id, out: first!, ms, ...(problem ? { problem } : {}) };
}

/**
 * An error in JSON.parse of V8, which this fuzz test found: an object key of one character, written as an
 * escape ("A", "\n", " "), can come back as a backslash. Values and longer keys are correct.
 * - In standalone Node 24.21 (V8 13.6): after JSON.parse reads the key "\\", such keys come back incorrect for
 *   the remaining life of the process.
 * - A second form occurs without that trigger, also in the runtime of VS Code (Electron 42.8.1, Node 24.18.1,
 *   V8 14.8): after many parses, the same header of 19,137 characters, parsed two times in one process, gave
 *   the key " " one time as a backslash and one time correctly. Thus the fuzz test cannot know when it
 *   occurs, and openFeatures() counts each input with such a key, on all Node versions.
 * No agent sends such a key: each key that an agent writes is a protocol name of more than one ASCII letter,
 * and no user value becomes a key.
 */
export const V8_KEY_BUG = 'V8 JSON.parse one-character escaped key bug';

/**
 * A `\uXXXX` surrogate escape that is not part of a high-low pair. Escapes are read in order, so the `\u` in
 * `\\uD83D` (an escaped backslash, then the text "uD83D") is not an escape. (A regular expression over the text
 * took it as the high half of a pair. The fuzz test found this with seed 407680186.)
 */
export function hasLoneSurrogateEscape(s: string): boolean {
  let high = false; // the previous escape was a high surrogate, which waits for its low half
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') {
      if (high) return true;
      continue;
    }
    const hex = s.slice(i + 2, i + 6);
    if (s[i + 1] === 'u' && /^[0-9a-fA-F]{4}$/.test(hex)) {
      const u = parseInt(hex, 16);
      const low = u >= 0xdc00 && u <= 0xdfff;
      if (low !== high) return true; // a low half alone, or a high half not followed by one
      high = !low && u >= 0xd800 && u <= 0xdbff;
      i += 5;
    } else {
      if (high) return true;
      i += 1; // the escaped character, which can itself be a backslash
    }
  }
  return high;
}

/**
 * The differences that the protocol permits ("Header limits" in protocol/README.md): a receiver can refuse or
 * read a header outside the limits, so disagreements on such inputs are counted, not failed. Also the Node error
 * above, when the Node that runs the fuzz test has it. `latin1` is the input, read byte by byte.
 */
export function openFeatures(latin1: string): string[] {
  const f: string[] = [];
  if (/"\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])"\s*:/.test(latin1)) f.push(V8_KEY_BUG);
  if (hasLoneSurrogateEscape(latin1)) f.push('lone surrogate escape');
  let depth = 0, max = 0;
  for (const ch of latin1) {
    if (ch === '[' || ch === '{') max = Math.max(max, ++depth);
    else if (ch === ']' || ch === '}') depth--;
  }
  if (max > 64) f.push('nesting deeper than 64');
  if (/\d{4300,}/.test(latin1)) f.push('an integer of 4,300 digits or more');
  return f;
}
