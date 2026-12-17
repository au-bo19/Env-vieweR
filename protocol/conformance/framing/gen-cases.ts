/**
 * Writes protocol/conformance/framing/cases.json. Run: npm run conformance:gen
 *
 * This script makes the frames byte by byte. It does not use the encoder of an implementation.
 * Refer to protocol/README.md for how the runners use the cases.
 */
import fs from 'node:fs';
import path from 'node:path';

const te = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const bytes = (...xs: number[]) => new Uint8Array(xs);
const str = (s: string) => te.encode(s);
/** Payload bytes that are always the same. */
const pattern = (n: number, seed = 1) => {
  const b = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
};

interface FrameOpts { frameLen?: number; headerLen?: number }
/** One frame from raw header bytes and a payload. `pad` adds spaces, so that the payload starts at a multiple of 8. */
function frame(header: Uint8Array, payload: Uint8Array = new Uint8Array(0), opts: FrameOpts & { pad?: boolean } = {}): Uint8Array {
  let h = header;
  if (opts.pad) {
    const padN = (8 - ((8 + h.length) % 8)) % 8;
    h = cat(h, new Uint8Array(padN).fill(0x20));
  }
  const headerLen = opts.headerLen ?? h.length;
  const frameLen = opts.frameLen ?? 4 + h.length + payload.length;
  return cat(u32(frameLen), u32(headerLen), h, payload);
}
const jframe = (obj: unknown, payload?: Uint8Array, pad = true) => frame(str(JSON.stringify(obj)), payload, { pad: pad && !!payload?.length });

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface DecodeCase {
  name: string;
  description?: string;
  input_hex: string;
  max_frame_len?: number;
  expect: { frames: { header: Json; payload_hex: string }[]; error?: string };
}
interface EncodeCase {
  name: string;
  header: { [k: string]: Json };
  payload_hex: string;
}

const decode: DecodeCase[] = [];
const ok = (name: string, input: Uint8Array, frames: { header: Json; payload?: Uint8Array }[], description?: string) =>
  decode.push({ name, ...(description ? { description } : {}), input_hex: hex(input), expect: { frames: frames.map((f) => ({ header: f.header, payload_hex: hex(f.payload ?? new Uint8Array(0)) })) } });
const err = (name: string, input: Uint8Array, error: string, framesBefore: { header: Json; payload?: Uint8Array }[] = [], extra: Partial<DecodeCase> = {}) =>
  decode.push({ name, ...extra, input_hex: hex(input), expect: { frames: framesBefore.map((f) => ({ header: f.header, payload_hex: hex(f.payload ?? new Uint8Array(0)) })), error } });

// ---- valid frames --------------------------------------------------------------------------
ok('empty object, no payload', jframe({}), [{ header: {} }]);
const req = { type: 'request', id: 7, method: 'get_page', params: { view_id: 'v1', row_start: 29999900, row_count: 100, columns: [0, 1, 2] } };
ok('request header, no payload', jframe(req), [{ header: req }]);
const page = { type: 'response', id: 7, result: { view_id: 'v1', row_start: 0, row_count: 2, columns: [] } };
ok('padded header with payload', jframe(page, pattern(16)), [{ header: page, payload: pattern(16) }], 'payload starts 8-aligned');
ok('unpadded header with payload', jframe({ a: 1 }, pattern(13, 2), false), [{ header: { a: 1 }, payload: pattern(13, 2) }], 'receivers must accept a misaligned payload');
ok('header padded with mixed JSON whitespace', frame(str(' \t\r\n{"a":1} \n\t'), pattern(5, 3)), [{ header: { a: 1 }, payload: pattern(5, 3) }]);
const uni = { label: 'Julia REPL ✓ 漢字 é', emoji: '😀', esc: 'line\nnext\t"q" \\ /' };
ok('UTF-8 and escapes', frame(str(JSON.stringify(uni))), [{ header: uni }]);
ok('unicode escapes', frame(str('{"e":"\\u00e9\\u6f22\\ud83d\\ude00","c":"\\u0001\\u001f","s":"\\/\\b\\f\\n\\r\\t"}')),
  [{ header: { e: 'é漢😀', c: '\u0001\u001f', s: '/\b\f\n\r\t' } }]);
const nums = { a: 0, b: -1, c: 9007199254740991, d: 1.5, e: -0.0025, f: 1000, g: [true, false, null], h: { x: { y: [] } }, i: 123456789.25 };
ok('numbers and nesting', frame(str('{"a":0,"b":-1,"c":9007199254740991,"d":1.5,"e":-2.5e-3,"f":1E3,"g":[true,false,null],"h":{"x":{"y":[]}},"i":1.2345678925e8}')),
  [{ header: nums }]);
ok('three frames in one input', cat(jframe({ n: 1 }), jframe({ n: 2 }, pattern(9, 4)), jframe({ n: 3 })),
  [{ header: { n: 1 } }, { header: { n: 2 }, payload: pattern(9, 4) }, { header: { n: 3 } }]);
ok('payload of 3000 bytes', jframe({ big: true }, pattern(3000, 5)), [{ header: { big: true }, payload: pattern(3000, 5) }]);
ok('frame exactly at max_frame_len', jframe({ m: 1 }, pattern(20, 6)), [{ header: { m: 1 }, payload: pattern(20, 6) }]);
decode[decode.length - 1]!.max_frame_len = jframe({ m: 1 }, pattern(20, 6)).length - 4;
ok('empty input', new Uint8Array(0), []);

// ---- framing errors ------------------------------------------------------------------------
err('frame_len 0', cat(u32(0)), 'frame_too_short');
err('frame_len 3', cat(u32(3), bytes(0, 0, 0)), 'frame_too_short');
err('frame_len above limit, detected from the prefix alone', cat(u32(1025), u32(2), str('{}')), 'frame_too_large', [], { max_frame_len: 1024, description: 'a decoder must fail on the length prefix, without waiting for the body' });
err('frame_len 2^32-1', cat(u32(0xffffffff)), 'frame_too_large', [], { max_frame_len: 64 * 1024 * 1024 });
err('header_len past the frame', frame(str('{}'), new Uint8Array(0), { headerLen: 3 }), 'header_too_long');
err('header_len 2^32-1', frame(str('{}'), new Uint8Array(0), { headerLen: 0xffffffff }), 'header_too_long');
err('stream ends inside the prefix', bytes(10, 0), 'truncated');
err('stream ends inside the header', cat(u32(10), u32(6), str('{"a"')), 'truncated');
err('stream ends inside the payload', cat(jframe({ a: 1 }, pattern(16))).subarray(0, 30), 'truncated');
err('error after a valid frame', cat(jframe({ first: true }), frame(str('[1]'))), 'not_object', [{ header: { first: true } }]);

// ---- UTF-8 ---------------------------------------------------------------------------------
err('invalid byte 0xff', frame(cat(str('{"a":"'), bytes(0xff), str('"}'))), 'bad_utf8');
err('overlong encoding of /', frame(cat(str('{"a":"'), bytes(0xc0, 0xaf), str('"}'))), 'bad_utf8');
err('UTF-8-encoded surrogate', frame(cat(str('{"a":"'), bytes(0xed, 0xa0, 0x80), str('"}'))), 'bad_utf8');
err('cut multi-byte character', frame(cat(str('{"a":"'), bytes(0xe6, 0xbc), str('"}'))), 'bad_utf8');
err('code point above U+10FFFF', frame(cat(str('{"a":"'), bytes(0xf4, 0x90, 0x80, 0x80), str('"}'))), 'bad_utf8');

// ---- JSON ----------------------------------------------------------------------------------
const badJson: [string, Uint8Array][] = [
  ['empty header', str('')],
  ['only whitespace', str('   ')],
  ['byte-order mark', cat(bytes(0xef, 0xbb, 0xbf), str('{}'))],
  ['trailing comma', str('{"a":1,}')],
  ['single quotes', str("{'a':1}")],
  ['NaN', str('{"a":NaN}')],
  ['Infinity', str('{"a":Infinity}')],
  ['-Infinity', str('{"a":-Infinity}')],
  ['garbage after the object', str('{"a":1}x')],
  ['two objects', str('{}{}')],
  ['raw control character in a string', cat(str('{"a":"'), bytes(0x01), str('"}'))],
  ['raw tab in a string', str('{"a":"\t"}')],
  ['invalid escape', str('{"a":"\\x41"}')],
  ['short unicode escape', str('{"a":"\\u12"}')],
  ['leading zero', str('{"a":01}')],
  ['leading dot', str('{"a":.5}')],
  ['leading plus', str('{"a":+1}')],
  ['trailing dot', str('{"a":1.}')],
  ['bare exponent', str('{"a":1e}')],
  ['unterminated string', str('{"a":"b}')],
  ['missing colon', str('{"a" 1}')],
  ['unquoted key', str('{a:1}')],
  ['comment', str('{/*x*/}')],
  ['unclosed object', str('{"a":[1,2}')],
  ['literal True', str('{"a":True}')],
];
for (const [name, h] of badJson) err(`bad JSON: ${name}`, frame(h), 'bad_json');

for (const [name, h] of [['array', '[]'], ['number', '1'], ['string', '"x"'], ['null', 'null'], ['true', 'true']] as const) {
  err(`not an object: ${name}`, frame(str(h)), 'not_object');
}

// ---- encoding ------------------------------------------------------------------------------
const encode: EncodeCase[] = [];
// Headers whose JSON lengths give all remainders of a division by 8, each with more than one payload size.
for (let k = 0; k < 8; k++) {
  const header = { type: 'event', method: 'progress', params: { id: 1, done: 0, total: 100, phase: 'x'.repeat(k) } };
  for (const n of [0, 1, 7, 8, 9, 100]) encode.push({ name: `phase length ${k}, payload ${n}`, header, payload_hex: hex(pattern(n, 10 + k)) });
}
encode.push({ name: 'non-ASCII header', header: { label: 'analysis.ipynb · Python 3.12 · 漢字 😀', s: 'a"b\\c\n' }, payload_hex: hex(pattern(24, 99)) });
encode.push({ name: 'nested header', header: { type: 'response', id: 2147483647, result: { generation: 9007199254740991, busy: false, full: true, vars: [], removed: ['x', 'y'] } }, payload_hex: '' });

const out = path.join(import.meta.dirname, 'cases.json');
fs.writeFileSync(out, JSON.stringify({
  $comment: 'Generated by gen-cases.ts; do not edit. See protocol/conformance/README.md.',
  default_max_frame_len: 64 * 1024 * 1024,
  decode,
  encode,
}, null, 1) + '\n');
console.log(`wrote ${decode.length} decode and ${encode.length} encode cases to ${path.relative(process.cwd(), out)}`);
