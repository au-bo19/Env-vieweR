/** A small event emitter with the shape of VS Code events (`event(listener)` returns a disposable). This module does not import vscode. */

export interface Disposable {
  dispose(): void;
}

export type Event<T> = (listener: (e: T) => void) => Disposable;

export class Emitter<T> {
  private listeners = new Set<(e: T) => void>();

  readonly event: Event<T> = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(e: T): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        // A listener that fails must not stop the other listeners or the caller.
        queueMicrotask(() => { throw err; });
      }
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}
