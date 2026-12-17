/**
 * Frame encoder and incremental frame decoder (the TypeScript reference implementation).
 *
 *   u32 frame_len | u32 header_len | header (UTF-8 JSON object) | payload
 *
 * Little-endian. frame_len counts the bytes after itself (4 + header_len + payload_len).
 * Encoders add ASCII spaces to the header, so that the payload starts at a multiple of 8 from the
 * start of the frame. The decoder copies each frame one time into its own ArrayBuffer. Thus typed
 * arrays can read the payload in place, and the buffer can go to a webview without changes.
 *
 * This file has no Node or VS Code imports: the extension, the mock agent and the webviews share it.
 */

import { MAX_FRAME_LEN, PAYLOAD_ALIGN } from './types.ts';

export type FramingErrorKind =
  /** frame_len < 4: there is no space for header_len. */
  | 'frame_too_short'
  /** frame_len is above the limit of the receiver. */
  | 'frame_too_large'
  /** header_len > frame_len - 4. */
  | 'header_too_long'
  /** The header is not valid UTF-8. */
  | 'bad_utf8'
  /** The header is not valid JSON (this includes a byte-order mark, NaN and trailing commas). */
  | 'bad_json'
  /** The header is valid JSON but not an object. */
  | 'not_object'
  /** The stream stopped inside a frame. */
  | 'truncated';

export class FramingError extends Error {
  readonly kind: FramingErrorKind;
  constructor(kind: FramingErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = 'FramingError';
  }
}

/** A decoded frame. The payload is a view into `buffer`, which contains only this frame. */
export interface Frame {
  header: Record<string, unknown>;
  /** The buffer of this frame. Payload typed arrays can view it. It is safe to transfer. */
  buffer: ArrayBuffer;
  /** The byte offset of the payload in `buffer`. A multiple of 8 when the payload is not empty. */
  payloadOffset: number;
  payloadLength: number;
}

/** The payload of a frame as a Uint8Array view (not a copy). */
export function framePayload(f: Frame): Uint8Array {
  return new Uint8Array(f.buffer, f.payloadOffset, f.payloadLength);
}

const utf8Encoder = new TextEncoder();
// fatal: refuse invalid UTF-8. ignoreBOM: keep a BOM, so that JSON.parse refuses it (as Python and Julia do).
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The number of padding bytes after a header of `n` bytes, so that the payload starts at a multiple of 8. */
function headerPadding(n: number): number {
  return (PAYLOAD_ALIGN - ((8 + n) % PAYLOAD_ALIGN)) % PAYLOAD_ALIGN;
}

export type PayloadInput = Uint8Array | ArrayBuffer | readonly Uint8Array[];

function payloadParts(p: PayloadInput | undefined): readonly Uint8Array[] {
  if (p === undefined) return [];
  if (p instanceof ArrayBuffer) return [new Uint8Array(p)];
  if (p instanceof Uint8Array) return [p];
  return p;
}

/**
 * Encodes one frame. `payload` can be in parts. The encoder joins the parts and does not copy them
 * first. The encoder adds padding to the header only when there is a payload.
 */
export function encodeFrame(header: object, payload?: PayloadInput): Uint8Array {
  const json = utf8Encoder.encode(JSON.stringify(header));
  const parts = payloadParts(payload);
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.byteLength;
  const pad = payloadLen > 0 ? headerPadding(json.length) : 0;
  const headerLen = json.length + pad;
  const frameLen = 4 + headerLen + payloadLen;
  if (frameLen > 0xffffffff) throw new RangeError(`frame of ${frameLen} bytes is too large to encode`);
  const out = new Uint8Array(4 + frameLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, frameLen, true);
  dv.setUint32(4, headerLen, true);
  out.set(json, 8);
  out.fill(0x20, 8 + json.length, 8 + headerLen);
  let o = 8 + headerLen;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/**
 * An incremental decoder. Give it socket chunks of any size. It returns the complete frames.
 * After it throws a FramingError, the stream cannot be used, and the connection must close.
 */
export class FrameDecoder {
  /** The frame_len limit. The connection can increase it after the handshake. */
  maxFrameLen: number;

  /** The bytes of the 4-byte length prefix that the decoder has at this time. */
  private readonly lenBuf = new Uint8Array(4);
  private lenHave = 0;
  /** The frame that the decoder fills, with its prefix, or null while the decoder reads a prefix. */
  private cur: Uint8Array | null = null;
  private curHave = 0;
  private failed: FramingError | null = null;

  constructor(maxFrameLen: number = MAX_FRAME_LEN) {
    this.maxFrameLen = maxFrameLen;
  }

  /** True when the decoder holds no part of a frame. */
  get idle(): boolean {
    return this.cur === null && this.lenHave === 0;
  }

  /** The error that ended this stream, or null. It is set when push() returned frames that came before an incorrect frame. */
  get error(): FramingError | null {
    return this.failed;
  }

  /**
   * Returns the complete frames in `chunk`. If an incorrect frame follows correct frames in the same
   * chunk, push() returns the correct frames. The next push() or end() then throws the error, and
   * `error` gives it immediately.
   */
  push(chunk: Uint8Array): Frame[] {
    if (this.failed) throw this.failed;
    const frames: Frame[] = [];
    try {
      this.pushInto(chunk, frames);
    } catch (e) {
      if (frames.length === 0 || !(e instanceof FramingError)) throw e;
    }
    return frames;
  }

  private pushInto(chunk: Uint8Array, frames: Frame[]): void {
    let i = 0;
    const n = chunk.byteLength;
    while (i < n) {
      if (this.cur === null) {
        // Fast path: this chunk contains a full prefix.
        if (this.lenHave === 0 && n - i >= 4) {
          const frameLen = (chunk[i]! | (chunk[i + 1]! << 8) | (chunk[i + 2]! << 16) | (chunk[i + 3]! << 24)) >>> 0;
          this.startFrame(frameLen);
          this.cur!.set(chunk.subarray(i, i + 4), 0);
          this.curHave = 4;
          i += 4;
        } else {
          const take = Math.min(4 - this.lenHave, n - i);
          this.lenBuf.set(chunk.subarray(i, i + take), this.lenHave);
          this.lenHave += take;
          i += take;
          if (this.lenHave < 4) break;
          const frameLen = new DataView(this.lenBuf.buffer).getUint32(0, true);
          this.lenHave = 0;
          this.startFrame(frameLen);
          this.cur!.set(this.lenBuf, 0);
          this.curHave = 4;
        }
      }
      const cur = this.cur!;
      const take = Math.min(cur.byteLength - this.curHave, n - i);
      cur.set(chunk.subarray(i, i + take), this.curHave);
      this.curHave += take;
      i += take;
      if (this.curHave === cur.byteLength) {
        this.cur = null;
        this.curHave = 0;
        frames.push(this.finishFrame(cur));
      }
    }
  }

  /** Call at the end of the stream. Throws `truncated` when the decoder holds a part of a frame. */
  end(): void {
    if (this.failed) throw this.failed;
    if (!this.idle) this.fail('truncated', 'stream ended inside a frame');
  }

  private fail(kind: FramingErrorKind, message: string): never {
    this.failed = new FramingError(kind, message);
    throw this.failed;
  }

  private startFrame(frameLen: number): void {
    if (frameLen < 4) this.fail('frame_too_short', `frame_len ${frameLen} < 4`);
    if (frameLen > this.maxFrameLen) this.fail('frame_too_large', `frame_len ${frameLen} exceeds the limit of ${this.maxFrameLen}`);
    this.cur = new Uint8Array(new ArrayBuffer(4 + frameLen));
  }

  private finishFrame(buf: Uint8Array): Frame {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const frameLen = buf.byteLength - 4;
    const headerLen = dv.getUint32(4, true);
    if (headerLen > frameLen - 4) this.fail('header_too_long', `header_len ${headerLen} > frame_len - 4 (${frameLen - 4})`);
    let text: string;
    try {
      text = utf8Decoder.decode(buf.subarray(8, 8 + headerLen));
    } catch {
      this.fail('bad_utf8', 'header is not valid UTF-8');
    }
    let header: unknown;
    try {
      header = JSON.parse(text);
    } catch (e) {
      this.fail('bad_json', `header is not valid JSON: ${(e as Error).message}`);
    }
    if (header === null || typeof header !== 'object' || Array.isArray(header)) {
      this.fail('not_object', 'header is not a JSON object');
    }
    const payloadOffset = 8 + headerLen;
    const payloadLength = frameLen - 4 - headerLen;
    if (payloadLength > 0 && payloadOffset % PAYLOAD_ALIGN !== 0) {
      // The sender did not add padding: copy the payload into its own aligned buffer.
      const copy = buf.slice(payloadOffset, payloadOffset + payloadLength);
      return { header: header as Record<string, unknown>, buffer: copy.buffer, payloadOffset: 0, payloadLength };
    }
    return { header: header as Record<string, unknown>, buffer: buf.buffer as ArrayBuffer, payloadOffset, payloadLength };
  }
}
