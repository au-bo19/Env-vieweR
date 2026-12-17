/** The IPC server that the agents connect to. This module does not import vscode. */
import net from 'node:net';
import type { Logger } from '../log.ts';
import { Emitter } from '../util/emitter.ts';
import { AgentConnection, type ConnectionOptions } from './connection.ts';
import { removeIpcPath } from './transport.ts';

export interface ServerOptions extends ConnectionOptions {
  path: string;
}

export class IpcServer {
  readonly path: string;
  private readonly server: net.Server;
  private readonly connections = new Set<AgentConnection>();
  private readonly onSessionEmitter = new Emitter<AgentConnection>();
  /** An agent completed the handshake. */
  readonly onSession = this.onSessionEmitter.event;
  private readonly log: Logger;

  constructor(opts: ServerOptions) {
    this.path = opts.path;
    this.log = opts.logger;
    this.server = net.createServer((sock) => {
      const conn = new AgentConnection(sock, opts);
      this.connections.add(conn);
      conn.onReady((c) => this.onSessionEmitter.fire(c));
      conn.onClose(() => this.connections.delete(conn));
    });
    this.server.on('error', (e) => this.log.error(`IPC server error: ${e.message}`));
  }

  listen(): Promise<void> {
    removeIpcPath(this.path); // an old Unix socket file from a window that crashed
    return new Promise((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      this.server.once('error', onError);
      this.server.listen(this.path, () => {
        this.server.off('error', onError);
        this.log.info(`IPC listening on ${this.path}`);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const c of [...this.connections]) c.close('extension shutting down');
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    removeIpcPath(this.path);
    this.onSessionEmitter.dispose();
  }
}
