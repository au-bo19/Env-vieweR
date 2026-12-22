/**
 * One agent connection: the handshake, the match of requests to responses, events, and the busy rule.
 *
 * The busy rule: an agent can be unable to reply while user code runs (Julia does not run libuv tasks
 * then). Thus, if no frame of any kind arrives within `busyTimeoutMs` of a request, the connection fires
 * `onUnresponsive`, and then `onResponsive` when the agent sends frames again. A job (a sort, for example) can
 * be silent for longer: its first sign of life is a progress event, JOB_PROGRESS_MS after its start.
 * The request stays open, and the connection still delivers its late reply. A request
 * does not time out by itself: the caller aborts it with an AbortSignal (which also sends `cancel`).
 * Only a closed socket ends the connection. It then fails the pending requests with DISCONNECTED.
 *
 * This module does not import vscode.
 */
import type { Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { FrameDecoder, FramingError, encodeFrame, type Frame, type PayloadInput } from '../../protocol/framing.ts';
import {
  HANDSHAKE_TIMEOUT_MS, MAX_FRAME_LEN, MAX_HANDSHAKE_FRAME_LEN, PROTOCOL_MIN_VERSION, PROTOCOL_VERSION,
  type ErrorCode, type ErrorDetail, type EventMsg, type Hello, type Method, type ParamsOf, type ProtoError,
  type Reject, type ResultOf, type SessionKind, type Welcome,
} from '../../protocol/types.ts';
import type { Logger } from '../log.ts';
import { Emitter } from '../util/emitter.ts';
import { tokenEquals } from './auth.ts';

export class RequestError extends Error {
  readonly code: ErrorCode;
  readonly detail: ErrorDetail | undefined;
  readonly method: string;
  /** The response header, when the error came from the agent. */
  readonly header: Record<string, unknown> | undefined;
  /** The sentence of the agent (or of the extension, for DISCONNECTED), without the prefix for the logs. */
  readonly agentMessage: string;
  constructor(method: string, e: ProtoError, header?: Record<string, unknown>) {
    super(`${method}: ${e.code}: ${e.message}`);
    this.name = 'RequestError';
    this.agentMessage = typeof e.message === 'string' ? e.message : '';
    this.code = e.code;
    this.detail = e.detail;
    this.method = method;
    this.header = header;
  }
}

export interface Reply<M extends Method> {
  result: ResultOf<M>;
  /** The full response frame. Its payload contains the binary data (get_page). */
  frame: Frame;
}

export interface RequestOptions {
  /** An abort rejects the request with CANCELLED immediately and sends `cancel` to the agent. */
  signal?: AbortSignal;
  /** Called with the request ID when the request goes out (to match `progress` events to the request). */
  onId?: (id: number) => void;
}

export interface ConnectionOptions {
  token: string;
  logger: Logger;
  busyTimeoutMs: number;
  extensionVersion: string;
  handshakeTimeoutMs?: number;
  /** The extension refused an agent with a valid token because of its protocol version (the user gets a message). */
  onRejected?(hello: Hello): void;
}

interface Pending {
  method: string;
  sentAt: number;
  resolve: (r: Reply<Method>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

/** The requests that the agents run as jobs. They reply when the job is complete, and send progress before that. */
const JOB_METHODS: ReadonlySet<Method> = new Set<Method>(['set_sort', 'set_filter', 'column_profile', 'estimate_size', 'estimate_collect']);
/** open_view is a job only when it runs a lazy query. */
const isJob = (method: Method, params: object): boolean => JOB_METHODS.has(method) || (method === 'open_view' && (params as { preview?: boolean } | null)?.preview === true);
/** The time from the start of a job to its first progress event (protocol/README.md "Progress"). */
const JOB_PROGRESS_MS = 250;

const SESSION_KINDS: readonly SessionKind[] = ['repl', 'native_repl', 'kernel'];

/** Returns a description of the problem in a hello, or null. The token check is separate. */
export function validateHello(h: Record<string, unknown>): string | null {
  const str = (k: string) => typeof h[k] === 'string';
  const int = (k: string) => Number.isSafeInteger(h[k]) && (h[k] as number) >= 0;
  if (!int('protocol')) return 'protocol must be a non-negative integer';
  for (const k of ['language', 'language_version', 'agent_version', 'label', 'cwd']) if (!str(k)) return `${k} must be a string`;
  if (!SESSION_KINDS.includes(h.kind as SessionKind)) return `kind must be one of ${SESSION_KINDS.join(', ')}`;
  if (!int('pid')) return 'pid must be a non-negative integer';
  if (h.ppid !== undefined && !int('ppid')) return 'ppid must be a non-negative integer';
  if (h.frontend !== undefined && !str('frontend')) return 'frontend must be a string';
  if (h.link_id !== undefined && !str('link_id')) return 'link_id must be a string';
  if (!Array.isArray(h.capabilities) || !h.capabilities.every((c) => typeof c === 'string')) return 'capabilities must be an array of strings';
  return null;
}

/** For tests only (the soak test): gets all error replies and protocol errors of all connections. */
export interface ConnectionObserver {
  replyError(conn: AgentConnection, method: string, code: string, message: string): void;
  protocolError(conn: AgentConnection, message: string): void;
}

export class AgentConnection {
  /** For tests only: the soak driver sets it. It is not set in normal use. */
  static observer: ConnectionObserver | undefined;
  /** Set when the handshake is successful. */
  hello: Hello | undefined;
  sessionId: string | undefined;
  protocol = 0;

  private readonly onReadyEmitter = new Emitter<AgentConnection>();
  private readonly onEventEmitter = new Emitter<EventMsg>();
  private readonly onUnresponsiveEmitter = new Emitter<{ method: string; id: number; waitedMs: number }>();
  private readonly onResponsiveEmitter = new Emitter<{ busy: boolean }>();
  private readonly onCloseEmitter = new Emitter<{ reason: string }>();
  /** The handshake was successful. */
  readonly onReady = this.onReadyEmitter.event;
  readonly onEvent = this.onEventEmitter.event;
  /** No frame arrived within busyTimeoutMs of a request: the session is busy, not dead. */
  readonly onUnresponsive = this.onUnresponsiveEmitter.event;
  /** The agent sent frames again after onUnresponsive. Fires after those frames. `busy`: one of them was a BUSY error. */
  readonly onResponsive = this.onResponsiveEmitter.event;
  readonly onClose = this.onCloseEmitter.event;

  /** The time of the last received frame (performance.now()). */
  lastFrameAt = 0;
  readonly framesIn = { count: 0, bytes: 0 };

  private readonly decoder = new FrameDecoder(MAX_HANDSHAKE_FRAME_LEN);
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;
  /** onUnresponsive fired, and no frame arrived after it. */
  private silent = false;
  /** A BUSY error is in the frames that onData handles now. */
  private sawBusy = false;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly sock: Socket;
  private readonly opts: ConnectionOptions;
  private readonly log: Logger;

  constructor(sock: Socket, opts: ConnectionOptions) {
    this.sock = sock;
    this.opts = opts;
    this.log = opts.logger;
    this.handshakeTimer = setTimeout(() => this.close('no hello within the handshake timeout'), opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    this.handshakeTimer.unref?.();
    sock.on('data', (chunk: Buffer) => this.onData(chunk));
    sock.on('end', () => this.close('agent closed the connection'));
    sock.on('close', () => this.close('socket closed'));
    sock.on('error', (e) => this.close(`socket error: ${e.message}`));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** A short description for the logs. */
  get name(): string {
    return this.hello ? `${this.hello.language} ${this.hello.kind} pid ${this.hello.pid} (${this.sessionId})` : 'unidentified agent';
  }

  request<M extends Method>(method: M, params: ParamsOf<M>, opts: RequestOptions = {}): Promise<Reply<M>> {
    if (this.closed) return Promise.reject(new RequestError(method, { code: 'DISCONNECTED', message: 'The session is disconnected.' }));
    if (!this.hello) return Promise.reject(new Error('request before the handshake completed'));
    if (opts.signal?.aborted) return Promise.reject(new RequestError(method, { code: 'CANCELLED', message: 'Cancelled.' }));
    const id = this.nextId;
    this.nextId = this.nextId >= 0x7fffffff ? 1 : this.nextId + 1;
    return new Promise<Reply<M>>((resolve, reject) => {
      const sentAt = performance.now();
      const timer = setTimeout(() => {
        if (this.pending.has(id) && this.lastFrameAt < sentAt) {
          this.silent = true;
          this.onUnresponsiveEmitter.fire({ method, id, waitedMs: performance.now() - sentAt });
        }
      }, this.opts.busyTimeoutMs + (isJob(method, params) ? JOB_PROGRESS_MS : 0));
      timer.unref?.();
      const p: Pending = { method, sentAt, resolve: resolve as (r: Reply<Method>) => void, reject, timer };
      if (opts.signal) {
        const signal = opts.signal;
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.settle(id);
          reject(new RequestError(method, { code: 'CANCELLED', message: 'Cancelled.' }));
          if (method !== 'cancel') this.request('cancel', { id }).catch(() => { /* late, or the socket closed */ });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        p.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.pending.set(id, p);
      opts.onId?.(id);
      this.write({ type: 'request', id, method, params });
    });
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.handshakeTimer);
    this.log.info(`${this.name}: disconnected (${reason})`);
    for (const id of [...this.pending.keys()]) {
      const p = this.pending.get(id)!;
      this.settle(id);
      p.reject(new RequestError(p.method, { code: 'DISCONNECTED', message: 'The session is disconnected.' }));
    }
    this.sock.destroy();
    this.onCloseEmitter.fire({ reason });
    this.onReadyEmitter.dispose();
    this.onEventEmitter.dispose();
    this.onUnresponsiveEmitter.dispose();
    this.onResponsiveEmitter.dispose();
    this.onCloseEmitter.dispose();
  }

  private settle(id: number): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    p.cleanup?.();
    this.pending.delete(id);
  }

  private write(header: object, payload?: PayloadInput): void {
    if (this.closed) return;
    this.sock.write(encodeFrame(header, payload));
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (e) {
      this.protocolError(e instanceof FramingError ? `${e.kind}: ${e.message}` : String(e));
      return;
    }
    this.lastFrameAt = performance.now();
    this.sawBusy = false;
    for (const f of frames) {
      if (this.closed) return;
      this.framesIn.count++;
      this.framesIn.bytes += f.buffer.byteLength;
      if (this.hello) this.onFrame(f);
      else this.onHandshakeFrame(f);
    }
    if (this.decoder.error) return this.protocolError(`${this.decoder.error.kind}: ${this.decoder.error.message}`);
    if (this.silent && frames.length > 0) {
      this.silent = false;
      this.onResponsiveEmitter.fire({ busy: this.sawBusy });
    }
  }

  private protocolError(msg: string): void {
    try {
      AgentConnection.observer?.protocolError(this, msg);
    } catch { /* test hook */ }
    this.log.warn(`${this.name}: protocol error, closing: ${msg}`);
    this.close(`protocol error: ${msg}`);
  }

  private onHandshakeFrame(f: Frame): void {
    const h = f.header;
    if (h.type !== 'hello') return this.protocolError(`expected hello, got ${JSON.stringify(h.type)}`);
    if (!tokenEquals(this.opts.token, h.token)) {
      // Send nothing to the peer: an incorrect token only closes the socket.
      this.log.warn(`rejected a connection with a wrong token (pid ${JSON.stringify(h.pid)})`);
      return this.close('wrong token');
    }
    const problem = validateHello(h);
    if (problem) return this.protocolError(`invalid hello: ${problem}`);
    const hello = h as unknown as Hello;
    if (hello.protocol < PROTOCOL_MIN_VERSION || hello.protocol > PROTOCOL_VERSION) {
      const reject: Reject = {
        type: 'reject',
        code: 'UNSUPPORTED',
        message: `Env vieweR supports protocol ${PROTOCOL_MIN_VERSION} to ${PROTOCOL_VERSION}; the agent speaks ${hello.protocol}.`,
        supported: [PROTOCOL_MIN_VERSION, PROTOCOL_VERSION],
      };
      this.write(reject);
      this.log.warn(`rejected ${hello.language} agent pid ${hello.pid}: protocol ${hello.protocol} is not supported`);
      try {
        this.opts.onRejected?.(hello);
      } catch { /* the notice is optional */ }
      this.sock.end();
      setTimeout(() => this.close('protocol version rejected'), 1000).unref?.();
      return;
    }
    clearTimeout(this.handshakeTimer);
    this.hello = hello;
    this.protocol = hello.protocol;
    this.sessionId = `s-${randomBytes(4).toString('hex')}`;
    this.decoder.maxFrameLen = MAX_FRAME_LEN;
    const welcome: Welcome = { type: 'welcome', protocol: this.protocol, session_id: this.sessionId, extension_version: this.opts.extensionVersion };
    this.write(welcome);
    this.log.info(`${this.name}: connected, "${hello.label}" ${hello.language} ${hello.language_version}${hello.frontend ? ` via ${hello.frontend}` : ''}`);
    this.onReadyEmitter.fire(this);
  }

  private onFrame(f: Frame): void {
    const h = f.header;
    if (h.type === 'response') {
      // Also for a reply to a cancelled request, which the code below drops.
      if ((h.error as Partial<ProtoError> | undefined)?.code === 'BUSY') this.sawBusy = true;
      const id = h.id as number;
      const p = this.pending.get(id);
      if (!p) {
        this.log.debug(`${this.name}: dropped a late reply to request ${id}`);
        return;
      }
      this.settle(id);
      if (h.error && typeof h.error === 'object') {
        if (AgentConnection.observer) {
          const e = h.error as Partial<ProtoError>;
          try {
            AgentConnection.observer.replyError(this, p.method, String(e.code), String(e.message ?? ''));
          } catch { /* test hook */ }
        }
        p.reject(new RequestError(p.method, h.error as ProtoError, h));
      } else if (h.result && typeof h.result === 'object') {
        p.resolve({ result: h.result as ResultOf<Method>, frame: f });
      } else {
        p.reject(new RequestError(p.method, { code: 'INTERNAL', message: 'The agent sent a response with neither result nor error.' }));
      }
    } else if (h.type === 'event') {
      if (typeof h.method !== 'string' || !h.params || typeof h.params !== 'object') return this.protocolError('malformed event');
      this.onEventEmitter.fire(h as unknown as EventMsg);
    } else {
      this.protocolError(`unexpected frame type ${JSON.stringify(h.type)} after the handshake`);
    }
  }
}
