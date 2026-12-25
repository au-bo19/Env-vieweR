/**
 * All error sentences that the user sees, in one place. This module does not depend on a language:
 * it knows the error codes of the protocol, never the language of an agent.
 *
 * The rule: the extension owns the sentence. The module shows the message of an agent only where that
 * message is the content, and only when it is a sentence:
 * - UNSUPPORTED ("A dict cannot be shown as a table.", "This column can't be sorted: x holds mixed values.").
 * - BAD_REQUEST for a regular expression ("Invalid regular expression: missing )").
 * - QUERY_FAILED ("The query failed: ColumnNotFoundError: unable to find column \"b\".").
 * - TOO_SLOW in the pane ("That entry is too far into the collection to reach quickly.").
 * INTERNAL, and all other BAD_REQUEST errors, are defects in Env vieweR. The sentence gives the exception type at most
 * and points to the logs (`logs: true`), and the surfaces offer Show Agent Logs.
 *
 * Node tests (test/errorText.test.ts) check it for each code on each surface, with the real messages of the agents.
 */
import type { ErrorCode, ErrorDetail } from '../../protocol/types.ts';

/** The location where the error shows. */
export type ErrorSurface =
  | 'open' // the first screen of the table tab (open_view)
  | 'preview' // the same for a preview of a lazy query, and the count of its rows (estimate_collect)
  | 'rows' // pages of the grid
  | 'cell' // the cell popover (get_cell)
  | 'copy' // Copy (pages read for the clipboard)
  | 'sort' | 'filter' | 'search' // the status bar (set_sort, set_filter)
  | 'profile' // the summary of a filter widget (column_profile)
  | 'children'; // the Variables pane, when the user expands a node (get_children)

export const ERROR_SURFACES: readonly ErrorSurface[] = ['open', 'preview', 'rows', 'cell', 'copy', 'sort', 'filter', 'search', 'profile', 'children'];

export interface ErrorText {
  /** One plain sentence (two at most) that ends with a period or a question mark. */
  text: string;
  /** A defect in Env vieweR: the agent's details are in the logs, so the surface offers Show Agent Logs. */
  logs: boolean;
  /** Expected, and not needed to show (a cancel). The surfaces show nothing. */
  silent: boolean;
}

const PREFIX: Record<ErrorSurface, string> = {
  open: 'Could not open the table',
  preview: 'Could not run the query',
  rows: 'Could not load rows',
  cell: 'Could not show the cell',
  copy: 'Copy failed',
  sort: 'Sorting failed',
  filter: 'Filtering failed',
  search: 'Searching failed',
  profile: 'No summary for this column',
  children: 'Could not show the contents',
};

const VERB: Partial<Record<ErrorSurface, string>> = { sort: 'Sorting', filter: 'Filtering', search: 'Searching' };
const tableSurface = (s: ErrorSurface) => s !== 'children';

const fmtCount = (n: number) => Math.round(n).toLocaleString('en-US');
/** Bytes as MB or GB. Zero is "0 MB" (a budget that is fully used). All other values are "1 MB" or more. */
/** The Variables pane: a children request that got no reply (main.ts, CHILDREN_TIMEOUT_MS). */
export const CHILDREN_NO_ANSWER = 'The session did not answer. Collapse and expand to try again.';

export const fmtBytes =(b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b <= 0 ? '0 MB' : `${fmtCount(Math.max(1, Math.round(b / 1e6)))} MB`);
export const fmtDuration = (ms: number) => (ms >= 90_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.max(1, Math.round(ms / 1000))} seconds`);

/** True when an agent message can show: short plain text (two sentences at most), not an internal message. */
function sentence(message: string): boolean {
  return message.length > 0 && message.length <= 200 && /^[A-Z]/.test(message) && /[.?]$/.test(message)
    && !/^(Invalid params|The agent failed|Unknown method)/.test(message) && !message.includes('\n');
}

/** "The agent failed: KeyError." → "KeyError" (both agents use these words for INTERNAL). */
function exceptionType(message: string): string | null {
  const m = /^The agent failed: ([A-Za-z_][\w.]*?)\.?$/.exec(message);
  return m ? m[1]! : null;
}

function bug(surface: ErrorSurface, message: string): ErrorText {
  const type = exceptionType(message);
  return { text: `${PREFIX[surface]}: something went wrong in Env vieweR's agent${type ? ` (${type})` : ''}. Details are in the logs.`, logs: true, silent: false };
}

const say = (text: string): ErrorText => ({ text, logs: false, silent: false });

/** The sentence of each code. A Record, so that a new ErrorCode without a sentence fails the type check. */
const BY_CODE: Record<ErrorCode, (s: ErrorSurface, message: string, detail: ErrorDetail | undefined) => ErrorText> = {
  TOO_LARGE: (s, _m, d) => {
    const verb = VERB[s];
    if (verb) {
      const need = d?.needed_bytes, have = d?.available_bytes;
      return say(need !== undefined && have !== undefined
        ? `${verb} needs about ${fmtBytes(need)}, but only ${fmtBytes(have)} is available.`
        : `${verb} needs more memory than is available.`);
    }
    switch (s) {
      case 'rows': return say('This part of the table is too large to load.');
      case 'cell': return say('This cell is too large to show.');
      case 'copy': return say('The selection is too large to copy.');
      case 'open': return say('The table is too large to open.');
      case 'preview': return say('The query ran out of memory.');
      default: return say(`${PREFIX[s]}: not enough memory.`);
    }
  },
  TOO_SLOW: (s, m, d) => {
    const verb = VERB[s];
    if (verb) return say(`${verb} would take about ${fmtDuration(d?.estimated_ms ?? 30_000)}.`);
    if (s === 'children' && sentence(m)) return say(m);
    return say(`${PREFIX[s]}: it would take too long.`);
  },
  BUSY: (s) => {
    switch (s) {
      case 'open': return say('The session is busy. The table opens when it finishes.');
      case 'preview': return say('The session is busy. The preview starts when it finishes.');
      case 'children': return say('The session is busy. Expand again when it finishes.');
      default: return say('The session is busy. Try again when it finishes.');
    }
  },
  CANCELLED: () => ({ text: 'Cancelled.', logs: false, silent: true }),
  STALE: (s) => say(tableSurface(s) ? 'The table changed. Reopen it.' : 'This value changed during the read. Expand it again.'),
  NOT_FOUND: (s) => say(s === 'open' || s === 'preview' || s === 'children' ? 'This variable no longer exists.' : 'The table was closed in the session. Reopen it.'),
  UNSUPPORTED: (s, m) => {
    if (/^Unknown method/.test(m)) return say("This session's agent can't do that. It may be from another version of Env vieweR.");
    if (s === 'profile') return say('No summary for this column.');
    if (!sentence(m)) return say(`${PREFIX[s]}: this is not supported here.`);
    if (s === 'sort' || s === 'filter' || s === 'search') {
      return say(m.startsWith('This column') ? m : `This column can't be ${s === 'sort' ? 'sorted' : 'filtered'}: ${m}`);
    }
    return say(m);
  },
  // The words of the engine for a pattern that it refused. They often have no period at the end ("missing )").
  BAD_REQUEST: (s, m) => (m.startsWith('Invalid regular expression') && !m.includes('\n') && m.length <= 200
    ? say(/[.?!]$/.test(m) ? m : `${m}.`) : bug(s, m)),
  // The words of the library about the user's query: this message is the content.
  QUERY_FAILED: (_s, m) => say(sentence(m) ? m : 'The query failed.'),
  INTERNAL: (s, m) => bug(s, m),
  DISCONNECTED: () => say('The session is disconnected.'),
};

/** The sentence for an error `code` on `surface`, from the `message` and the agent's `detail`. */
export function errorText(surface: ErrorSurface, code: ErrorCode | string | undefined, message = '', detail?: ErrorDetail): ErrorText {
  const f = BY_CODE[code as ErrorCode] ?? BY_CODE.INTERNAL; // an unknown code is also a defect
  return f(surface, typeof message === 'string' ? message : '', detail);
}
