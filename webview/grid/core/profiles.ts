/**
 * The column profiles of the filter widgets. No DOM. One request for each column: a caller that comes while the
 * request runs waits for the same reply. A failed request is forgotten, so the next caller asks again.
 */
export class ProfileCache<P, E> {
  private readonly ready = new Map<number, P>();
  private readonly waiting = new Map<number, ((error: E | null) => void)[]>();

  get(col: number): P | undefined {
    return this.ready.get(col);
  }

  /**
   * Gets the profile of `col`, with `load` if necessary. `then` is called one time: with null when the profile is
   * there (immediately if it is already there), or with the error.
   */
  need(col: number, load: () => Promise<P>, then?: (error: E | null) => void): void {
    if (this.ready.has(col)) {
      then?.(null);
      return;
    }
    const running = this.waiting.get(col);
    if (running) {
      if (then) running.push(then);
      return;
    }
    const waiters = then ? [then] : [];
    this.waiting.set(col, waiters);
    const settle = (error: E | null) => {
      this.waiting.delete(col);
      for (const w of waiters) w(error);
    };
    load().then((p) => {
      this.ready.set(col, p);
      settle(null);
    }, settle);
  }
}
