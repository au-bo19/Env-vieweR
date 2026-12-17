/** Starts and controls mock agents from the extension host (for demonstrations and the integration check). This module does not import vscode. */
import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import type { Logger } from '../log.ts';

export interface MockAgentProcess {
  pid: number;
  label: string;
  proc: ChildProcess;
  control(line: string): void;
}

export class MockAgents {
  private readonly running = new Map<number, MockAgentProcess>();
  private n = 0;
  private readonly script: string;
  private readonly log: Logger;

  constructor(script: string, log: Logger) {
    this.script = script;
    this.log = log;
  }

  list(): MockAgentProcess[] {
    return [...this.running.values()];
  }

  /**
   * Starts the mock with the given environment. In the extension host, process.execPath is the binary of the
   * editor. Thus ELECTRON_RUN_AS_NODE makes it run as plain Node.
   */
  start(env: Record<string, string>, args: string[] = []): MockAgentProcess {
    const label = `Mock agent ${++this.n}`;
    const proc = spawn(process.execPath, [this.script, '--label', label, ...args], {
      env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const m: MockAgentProcess = { pid: proc.pid ?? -1, label, proc, control: (line) => proc.stdin?.write(line + '\n') };
    this.running.set(m.pid, m);
    readline.createInterface({ input: proc.stderr! }).on('line', (l) => this.log.debug(`[${label}] ${l}`));
    readline.createInterface({ input: proc.stdout! }).on('line', (l) => this.log.trace(`[${label}] ${l}`));
    proc.on('exit', (code) => {
      this.running.delete(m.pid);
      this.log.info(`${label} exited (${code})`);
    });
    this.log.info(`started ${label} (pid ${m.pid})`);
    return m;
  }

  dispose(): void {
    for (const m of this.running.values()) m.proc.kill();
    this.running.clear();
  }
}
