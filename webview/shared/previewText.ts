/**
 * The texts of the banner above a preview of a lazy query. The banner always says that the rows are only a preview, and
 * what the full result would be. Node tests cover it (test/previewText.test.ts).
 */
import type { PreviewSize } from './messages.ts';
import { formatBytes } from './bytes.ts';
import { errorText } from './errorText.ts';

const count = (n: number) => n.toLocaleString('en-US');
const rows = (n: number) => `${count(n)} row${n === 1 ? '' : 's'}`;

export const PREVIEW_RUNNING = 'Running the query for a preview…';
export const PREVIEW_FAILED = 'No preview to show.';
/** The method that gives all rows (PreviewInfo.collect_call), when the agent does not tell it. */
export const COLLECT_CALL = 'collect()';
/** The tooltips keep the details out of the banner. */
export const previewTitle = (call?: string) =>
  `Sort, filter and search use only these rows. To see all rows, collect the lazy object into a variable${call ? ` with ${call}` : ''} and open that variable.`;
export const countTitle = (call = COLLECT_CALL) =>
  `Does about the same work as ${call}: it runs the full query in your session. This can take as long and use a lot of memory. Env vieweR does not keep the rows.`;
/** Next to the buttons that run the full query. */
export const countNote = (call = COLLECT_CALL) => `Runs the full query, like ${call}`;

const SIZE = 'Estimated size when collected:';

export function previewText(nrows: number, complete: boolean): string {
  return complete
    ? `Showing a preview of this lazy object (${nrows === 0 ? 'no rows' : nrows === 1 ? 'its only row' : `all ${rows(nrows)}`}).`
    : `Only showing a preview of this lazy object (first ${rows(nrows)}).`;
}

/** The text about the full result, the label of the button after it (null: no button), and a note about the cost of the button. */
export function previewSizeText(s: PreviewSize, call = COLLECT_CALL): { text: string; button: string | null; note?: string; error?: boolean } {
  switch (s.state) {
    case 'running':
      return s.full
        ? { text: `Counting rows…${s.nrows ? ` ${count(s.nrows)}` : ''}`, button: 'Stop' }
        : { text: `${SIZE} …`, button: null };
    case 'done':
      return { text: s.bytes === undefined ? `${SIZE} ${rows(s.nrows)}` : `${SIZE} ${formatBytes(s.bytes)} (${rows(s.nrows)})`, button: null };
    case 'partial':
      return { text: `${SIZE} at least ${s.bytes === undefined ? rows(s.nrows) : `${formatBytes(s.bytes)} (${count(s.nrows)}+ rows)`}`, button: 'Count all rows', note: countNote(call) };
    case 'unknown':
      return { text: `${SIZE} unknown`, button: 'Run query to estimate', note: countNote(call) };
    case 'failed':
      return {
        text: s.code === 'BUSY' ? 'The session is busy. Try again when it finishes.' : errorText('preview', s.code, s.message).text,
        button: 'Try again', note: countNote(call), error: true,
      };
  }
}
