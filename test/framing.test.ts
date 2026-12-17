// The framing conformance (shared cases) and the page encode and decode tests for the TypeScript implementation.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FrameDecoder, FramingError, encodeFrame, framePayload, type Frame } from '../protocol/framing.ts';
import { PageBuilder, decodePage, cellToJson, cutUtf8, isTruncated, type DictCache } from '../protocol/page.ts';
import { MAX_CELL_BYTES } from '../protocol/types.ts';

const casesPath = path.join(import.meta.dirname, '..', 'protocol', 'conformance', 'framing', 'cases.json');
const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Gives `input` in chunks of `size` (0 = complete). Returns the frames and the error kind, if there is one. */
function run(input: Uint8Array, size: number, max: number): { frames: Frame[]; error?: string } {
  const d = new FrameDecoder(max);
  const frames: Frame[] = [];
  try {
    const step = size || Math.max(1, input.length);
    for (let i = 0; i < input.length; i += step) frames.push(...d.push(input.subarray(i, i + step)));
    d.end();
  } catch (e) {
    if (!(e instanceof FramingError)) throw e;
    return { frames, error: e.kind };
  }
  return { frames };
}

describe('framing conformance: decode', () => {
  for (const c of cases.decode) {
    for (const [mode, size] of [['whole', 0], ['bytewise', 1], ['7-byte chunks', 7]] as const) {
      test(`${c.name} (${mode})`, () => {
        const r = run(fromHex(c.input_hex), size, c.max_frame_len ?? cases.default_max_frame_len);
        assert.equal(r.error, c.expect.error);
        assert.equal(r.frames.length, c.expect.frames.length);
        r.frames.forEach((f, i) => {
          assert.deepEqual(f.header, c.expect.frames[i].header);
          assert.equal(toHex(framePayload(f)), c.expect.frames[i].payload_hex);
          if (f.payloadLength > 0) assert.equal(f.payloadOffset % 8, 0, 'payload view must be 8-aligned');
        });
      });
    }
  }
});

describe('framing conformance: encode', () => {
  for (const c of cases.encode) {
    test(c.name, () => {
      const payload = fromHex(c.payload_hex);
      const bytes = encodeFrame(c.header, payload);
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const frameLen = dv.getUint32(0, true);
      const headerLen = dv.getUint32(4, true);
      assert.equal(frameLen, bytes.length - 4);
      assert.equal(frameLen, 4 + headerLen + payload.length);
      if (payload.length > 0) assert.equal((8 + headerLen) % 8, 0, 'payload must start 8-aligned');
      const r = run(bytes, 0, cases.default_max_frame_len);
      assert.equal(r.error, undefined);
      assert.equal(r.frames.length, 1);
      assert.deepEqual(r.frames[0]!.header, c.header);
      assert.equal(toHex(framePayload(r.frames[0]!)), c.payload_hex);
    });
  }

  test('payload given in parts', () => {
    const f = encodeFrame({ a: 1 }, [new Uint8Array([1, 2]), new Uint8Array([3])]);
    const r = run(f, 0, 1 << 20);
    assert.deepEqual([...framePayload(r.frames[0]!)], [1, 2, 3]);
  });

  test('decoder state is reusable across many frames and the limit can be raised', () => {
    const d = new FrameDecoder(64);
    assert.throws(() => new FrameDecoder(64).push(encodeFrame({ x: 'y'.repeat(100) })), (e: FramingError) => e.kind === 'frame_too_large');
    d.maxFrameLen = 1 << 20;
    const all = new Uint8Array(Buffer.concat(Array.from({ length: 50 }, (_, i) => encodeFrame({ i }, new Uint8Array(i)))));
    const frames = d.push(all);
    assert.equal(frames.length, 50);
    assert.deepEqual(frames.map((f) => f.header.i), Array.from({ length: 50 }, (_, i) => i));
    assert.ok(d.idle);
  });
});

describe('page builder and decoder', () => {
  test('every encoding round-trips through a frame', () => {
    const n = 5;
    const b = new PageBuilder(n);
    b.numeric(0, 'i64', (a) => { for (let i = 0; i < n; i++) a[i] = BigInt(29_999_995 + i); });
    b.numeric(1, 'f64', (a) => { a.set([1.5, NaN, -Infinity, 0, 2]); }, (i) => i !== 3);
    b.numeric(2, 'i8', (a) => { a.set([-128, 127, 0, 1, -1]); });
    b.numeric(3, 'u64', (a) => { a.set([0n, 18446744073709551615n, 1n, 2n, 3n]); });
    b.numeric(4, 'f32', (a) => { a.set([0.5, 1, 2, 3, 4]); });
    b.bool(5, (i) => i % 2 === 0, (i) => i !== 4);
    b.utf8(6, (i) => (i === 1 ? null : i === 2 ? 'é'.repeat(400) : `s${i}漢`));
    b.dict32(7, (i) => (i === 0 ? null : i % 3), 3, ['red', 'green', 'blue']);
    b.numeric(8, 'i32', (a) => { a.set([0, 1, 2, 3, 4]); });
    const rowIds = b.rowIds([10, 20, 3_000_000_000, 40, 50]);
    const header = { view_id: 'v1', view_version: 1, row_start: 0, row_count: n, nrows_visible: n, columns: b.columns, ...(rowIds ? { row_ids: rowIds } : {}) };
    const frame = encodeFrame({ type: 'response', id: 1, result: header }, b.w.parts);
    const [f] = new FrameDecoder().push(frame);
    const dicts: DictCache = new Map();
    const p = decodePage((f!.header.result as typeof header), f!.buffer, f!.payloadOffset, f!.payloadLength, dicts);
    const col = (c: number) => Array.from({ length: n }, (_, i) => cellToJson(p.byCol.get(c)!, i));
    assert.deepEqual(col(0), ['29999995', '29999996', '29999997', '29999998', '29999999']);
    assert.deepEqual(col(1), [1.5, 'NaN', '-Infinity', null, 2]);
    assert.deepEqual(col(2), [-128, 127, 0, 1, -1]);
    assert.deepEqual(col(3), ['0', '18446744073709551615', '1', '2', '3']);
    assert.deepEqual(col(4), [0.5, 1, 2, 3, 4]);
    assert.deepEqual(col(5), [true, false, true, false, null]);
    const s = col(6);
    assert.deepEqual([s[0], s[1], s[3], s[4]], ['s0漢', null, 's3漢', 's4漢']);
    assert.equal(new TextEncoder().encode(s[2] as string).length, 512, 'cut at a character boundary at 512 bytes');
    assert.ok(isTruncated(p.byCol.get(6)!, 2) && !isTruncated(p.byCol.get(6)!, 0));
    assert.deepEqual(col(7), [null, 'green', 'blue', 'red', 'green']);
    assert.deepEqual(dicts.get(7), { version: 3, levels: ['red', 'green', 'blue'] });
    assert.ok(p.rowIds instanceof BigInt64Array);
    assert.deepEqual([...p.rowIds!].map(String), ['10', '20', '3000000000', '40', '50']);
    // Zero-copy: the views share the buffer of the frame.
    assert.equal(p.byCol.get(1)!.values.buffer, f!.buffer);
  });

  test('a dict32 page without its dictionary uses the cache', () => {
    const b = new PageBuilder(2);
    b.dict32(0, (i) => i, 5);
    const header = { view_id: 'v', view_version: 1, row_start: 0, row_count: 2, nrows_visible: 2, columns: b.columns };
    const [f] = new FrameDecoder().push(encodeFrame({ result: header }, b.w.parts));
    const dicts: DictCache = new Map([[0, { version: 5, levels: ['a', 'b'] }]]);
    const p = decodePage(header, f!.buffer, f!.payloadOffset, f!.payloadLength, dicts);
    assert.deepEqual([cellToJson(p.byCol.get(0)!, 0), cellToJson(p.byCol.get(0)!, 1)], ['a', 'b']);
  });

  test('a page with no rows decodes (its empty payload is unaligned)', () => {
    const b = new PageBuilder(0);
    b.numeric(0, 'i64', () => {});
    b.utf8(1, () => 'x');
    const header = { view_id: 'v', view_version: 1, row_start: 30, row_count: 0, nrows_visible: 30, columns: b.columns };
    const [f] = new FrameDecoder().push(encodeFrame({ result: header }, b.w.parts));
    const p = decodePage(header, f!.buffer, f!.payloadOffset, f!.payloadLength);
    assert.equal(p.byCol.get(0)!.values.length, 0);
  });

  test('bad buffer references are rejected', () => {
    const b = new PageBuilder(4);
    b.numeric(0, 'f64', (a) => a.fill(1));
    const bad = { view_id: 'v', view_version: 1, row_start: 0, row_count: 4, nrows_visible: 4, columns: [{ ...b.columns[0]!, values: { offset: 8, length: 32 } }] };
    const [f] = new FrameDecoder().push(encodeFrame({ result: bad }, b.w.parts));
    assert.throws(() => decodePage(bad, f!.buffer, f!.payloadOffset, f!.payloadLength), /past the end/);
  });

  test('cutUtf8 never splits a character', () => {
    const b = new TextEncoder().encode('a' + '漢'.repeat(300));
    const cut = cutUtf8(b, MAX_CELL_BYTES);
    assert.ok(cut.length <= MAX_CELL_BYTES);
    assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(cut));
  });
});
