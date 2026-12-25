/**
 * The session state that the status bar shows. No DOM.
 *
 * The extension reports the state. In a basic Python REPL there is no busy event, so a BUSY reply to a page can be the
 * only sign that user code runs. The grid then shows "busy" until the agent answers a page again. A busy state that the
 * extension reported stays until the extension reports a different state, even when pages load (some agents answer
 * pages while user code runs).
 */
import type { GridSessionState } from '../../shared/messages.ts';

export class SessionView {
  private reported: GridSessionState = 'idle';
  /** A page got BUSY, and no page got a different answer after that. */
  private refused = false;

  get state(): GridSessionState {
    return this.reported === 'idle' && this.refused ? 'busy' : this.reported;
  }

  /** The state from the extension. After "disconnected", nothing changes it. Returns true when something changed. */
  report(state: GridSessionState): boolean {
    if (this.reported === 'disconnected' || (this.reported === state && !this.refused)) return false;
    this.reported = state;
    this.refused = false;
    return true;
  }

  /** A page got BUSY. Returns true when the shown state changed. */
  pageRefused(): boolean {
    const before = this.state;
    this.refused = true;
    return this.state !== before;
  }

  /** The agent answered a page, a sort or a filter, or no page waits for the session now. Returns true when the shown state changed. */
  pageAnswered(): boolean {
    const before = this.state;
    this.refused = false;
    return this.state !== before;
  }
}
