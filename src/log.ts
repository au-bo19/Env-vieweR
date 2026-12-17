/** The log interface of the core modules that do not import vscode. extension.ts connects it to a LogOutputChannel. */

export interface Logger {
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string | Error): void;
}

export const nullLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LEVELS)[number];

/** Writes the log to stderr, for tests, the benchmark and the mock agent. */
export function consoleLogger(min: LogLevel = 'info', prefix = ''): Logger {
  const at = LEVELS.indexOf(min);
  const log = (level: LogLevel) => (m: string | Error) => {
    if (LEVELS.indexOf(level) >= at) {
      process.stderr.write(`${new Date().toISOString().slice(11, 23)} ${prefix}[${level}] ${m instanceof Error ? m.stack ?? m.message : m}\n`);
    }
  };
  return { trace: log('trace'), debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}
