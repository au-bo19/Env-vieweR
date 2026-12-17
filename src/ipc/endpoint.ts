/**
 * The socket path and the token of this window.
 *
 * The two values stay the same for a workspace when the window reloads and when the extension host
 * restarts: workspaceState keeps the path suffix, and SecretStorage keeps the token. Terminal REPLs
 * continue to run after a reload (the persistent terminal sessions of VS Code) and keep the VARPANE_IPC
 * and VARPANE_TOKEN values that they started with. Thus their agents connect again to the reloaded window.
 *
 * The window uses a new random path and token when a different window already serves the stable path
 * (a second window on the same folder), or when SecretStorage is not available.
 * This module does not import vscode.
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { newToken } from './auth.ts';
import { makeIpcPath } from './transport.ts';

/** The part of vscode.Memento that this module uses. */
export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

/** The part of vscode.SecretStorage that this module uses. */
export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
}

export interface Endpoint {
  path: string;
  token: string;
  /** True when the path and the token are the stable pair of the workspace. */
  stable: boolean;
}

const ID_KEY = 'varpane.ipcId';
const TOKEN_KEY = (id: string) => `varpane.ipcToken.${id}`;
const isHex32 = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);

export function freshEndpoint(): Endpoint {
  return { path: makeIpcPath(), token: newToken(), stable: false };
}

/** True when a process accepts connections on `path` within `timeoutMs`. */
export function isServed(path: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(path);
    const done = (v: boolean) => {
      clearTimeout(t);
      s.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done(false), timeoutMs);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** The stable endpoint of the workspace, or a new endpoint when the stable one cannot be used. */
export async function chooseEndpoint(state: StateStore, secrets: SecretStore): Promise<Endpoint> {
  try {
    let id = state.get<string>(ID_KEY);
    if (!isHex32(id)) {
      id = randomBytes(16).toString('hex');
      await state.update(ID_KEY, id);
    }
    let token = await secrets.get(TOKEN_KEY(id));
    if (!isHex32(token)) {
      token = newToken();
      await secrets.store(TOKEN_KEY(id), token);
    }
    const path = makeIpcPath(id);
    if (await isServed(path)) return freshEndpoint(); // a different window serves this workspace
    return { path, token, stable: true };
  } catch {
    return freshEndpoint();
  }
}
