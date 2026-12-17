/**
 * The location of the IPC socket.
 * - Windows: a named pipe \\.\pipe\varpane-<32 hex>. Node cannot set the access list of the pipe, and
 *   the default list lets all local users open it to read. Thus the random name and the token give
 *   the protection (refer to docs/SECURITY.md).
 * - Linux and macOS: a Unix socket in a directory that only the user can read:
 *   $XDG_RUNTIME_DIR/varpane, or $TMPDIR/varpane-<uid>, mode 0700. The file name is short, because
 *   macOS limits socket paths to 104 bytes.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function ipcDirectory(): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && fs.existsSync(runtime)) return path.join(runtime, 'varpane');
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `varpane-${uid}`);
}

/** Makes (or checks) the private socket directory. Throws if the directory has a different owner or other users can read it. */
export function preparePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} is owned by another user`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** A socket path. With `id` (32 hex), the path stays the same after reloads (refer to endpoint.ts). Without it, the path is random. */
export function makeIpcPath(id?: string): string {
  const hex = id ?? randomBytes(16).toString('hex');
  if (process.platform === 'win32') return `\\\\.\\pipe\\varpane-${hex}`;
  const dir = ipcDirectory();
  preparePrivateDir(dir);
  return path.join(dir, `${hex.slice(0, 12)}.sock`);
}

/** Removes a Unix socket file. Does nothing for named pipes. */
export function removeIpcPath(p: string): void {
  if (process.platform === 'win32') return;
  try {
    fs.unlinkSync(p);
  } catch {
    /* the file is already gone */
  }
}
