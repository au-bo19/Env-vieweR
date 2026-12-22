/**
 * The texts of the banner above a preview of a lazy query. The banner always tells that the rows are only a preview,
 * and what the full result would be. Node tests examine it (test/previewText.test.ts).
 */
import type { PreviewSize } from './messages.ts';
import { formatBytes } from './bytes.ts';
import { errorText } from './errorText.ts';

const count = (n: number) => n.toLocaleString('en-US');
const rows = (n: number) => `${count(n)} row${n === 1 ? '' : 's'}`;

export const PREVIEW_RUNNING = 'Running the query for a preview…';
export const PREVIEW_FAILED = 'No preview to show.';
/** The tooltips keep the details out of the banner. */
export const PREVIEW_TITLE = 'Sort, filter and search use only these rows. To see all rows, collect the lazy object into a variable and open that variable.';
export const COUNT_TITLE = 'Does about the same work as collect(): it runs the full query in your session, which can take as long and use a lot of memory. The rows are not kept.';
/** Next to the buttons that run the full query. */
export const COUNT_NOTE = 'Runs the full query, like collect()';

const SIZE = 'Estimated size when collected:';

export function previewText(nrows: number, complete: boolean): string {
  return complete
    ? `Showing a preview of this lazy object (${nrows === 0 ? 'no rows' : nrows === 1 ? 'its only row' : `all ${rows(nrows)}`}).`
    : `Only showing a preview of this lazy object (first ${rows(nrows)}).`;
}

/** The text about the full result, the label of the button after it (null: no button), and a note about the cost of the button. */
export function previewSizeText(s: PreviewSize): { text: string; button: string | null; note?: string; error?: boolean } {
  switch (s.state) {
    case 'running':
      return s.full
        ? { text: `Counting rows…${s.nrows ? ` ${count(s.nrows)}` : ''}`, button: 'Stop' }
        : { text: `${SIZE} …`, button: null };
    case 'done':
      return { text: s.bytes === undefined ? `${SIZE} ${rows(s.nrows)}` : `${SIZE} ${formatBytes(s.bytes)} (${rows(s.nrows)})`, button: null };
    case 'partial':
      return { text: `${SIZE} at least ${s.bytes === undefined ? rows(s.nrows) : `${formatBytes(s.bytes)} (${count(s.nrows)}+ rows)`}`, button: 'Count all rows', note: COUNT_NOTE };
    case 'unknown':
      return { text: `${SIZE} unknown`, button: 'Run query to estimate', note: COUNT_NOTE };
    case 'failed':
      return {
        text: s.code === 'BUSY' ? 'The session is busy; try again when it finishes.' : errorText('preview', s.code, s.message).text,
        button: 'Try again', note: COUNT_NOTE, error: true,
      };
  }
}
