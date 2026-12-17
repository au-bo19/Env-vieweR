/**
 * The real IPC server, for the live handshake tests of Python and Julia.
 *
 *   node test/support/handshake-server.ts
 *
 * Prints one JSON line {"event":"listening","ipc":...,"token":...}. For each agent that completes the handshake,
 * it prints {"event":"session",...}, validates the hello against the schema, sends one list_variables request,
 * validates the reply and prints {"event":"response","ok":...}.
 * It stops when stdin closes.
 */
import { newToken } from '../../src/ipc/auth.ts';
import { RequestError } from '../../src/ipc/connection.ts';
import { IpcServer } from '../../src/ipc/server.ts';
import { makeIpcPath } from '../../src/ipc/transport.ts';
import { nullLogger } from '../../src/log.ts';
import { validator } from '../conformance/session-runner.ts';

const out = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');
const token = newToken();
const server = new IpcServer({ path: makeIpcPath(), token, logger: nullLogger, busyTimeoutMs: 250, extensionVersion: 'test' });

server.onSession(async (conn) => {
  const hv = validator('Hello');
  out({ event: 'session', session_id: conn.sessionId, language: conn.hello!.language, hello_valid: hv(conn.hello), hello_errors: hv.errors ?? null });
  conn.onEvent((e) => out({ event: 'agent_event', method: e.method, valid: validator('EventMsg')(e) }));
  conn.onClose(({ reason }) => out({ event: 'closed', session_id: conn.sessionId, reason }));
  try {
    const { result, frame } = await conn.request('list_variables', {});
    const rv = validator('ListVariablesResult');
    const ok = rv(result) && validator('Response')(frame.header);
    out({ event: 'response', ok, result, errors: rv.errors ?? null });
  } catch (e) {
    out({ event: 'response', ok: false, error: e instanceof RequestError ? e.code : String(e) });
  }
});

await server.listen();
out({ event: 'listening', ipc: server.path, token });
process.stdin.resume();
process.stdin.on('end', () => void server.close().then(() => process.exit(0)));
