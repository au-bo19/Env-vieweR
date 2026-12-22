// The texts of the preview banner: they always tell that the rows are a preview, and never give a minimum as a total.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { countNote, countTitle, previewSizeText, previewText, previewTitle } from '../webview/shared/previewText.ts';

const COUNT_NOTE = 'Runs the full query, like collect()';

describe('preview texts', () => {
  test('the rows', () => {
    assert.equal(previewText(1000, false), 'Only showing a preview of this lazy object (first 1,000 rows).');
    assert.equal(previewText(42, true), 'Showing a preview of this lazy object (all 42 rows).');
    assert.equal(previewText(1, true), 'Showing a preview of this lazy object (its only row).');
    assert.equal(previewText(0, true), 'Showing a preview of this lazy object (no rows).');
  });

  test('the method that gives all rows', () => {
    assert.equal(countNote(), COUNT_NOTE);
    assert.equal(previewSizeText({ state: 'unknown' }, 'df()').note, 'Runs the full query, like df()');
    assert.ok(countTitle('df()').startsWith('Does about the same work as df(): '));
    assert.ok(previewTitle('df()').includes('into a variable with df() and open'));
    assert.ok(previewTitle().includes('into a variable and open'));
  });

  test('the full result', () => {
    assert.deepEqual(previewSizeText({ state: 'running', full: false }), { text: 'Estimated size when collected: …', button: null });
    assert.deepEqual(previewSizeText({ state: 'running', full: true, nrows: 12_000 }), { text: 'Counting rows… 12,000', button: 'Stop' });
    assert.deepEqual(previewSizeText({ state: 'done', nrows: 12_004_701, bytes: 346_700_000 }), { text: 'Estimated size when collected: 331 MB (12,004,701 rows)', button: null });
    assert.deepEqual(previewSizeText({ state: 'partial', nrows: 5000, bytes: 40_000 }), { text: 'Estimated size when collected: at least 39.1 KB (5,000+ rows)', button: 'Count all rows', note: COUNT_NOTE });
    assert.equal(previewSizeText({ state: 'partial', nrows: 5000 }).text, 'Estimated size when collected: at least 5,000 rows');
    assert.deepEqual(previewSizeText({ state: 'unknown' }), { text: 'Estimated size when collected: unknown', button: 'Run query to estimate', note: COUNT_NOTE });
    assert.deepEqual(previewSizeText({ state: 'failed', code: 'QUERY_FAILED', message: 'The query failed: KeyError.' }), { text: 'The query failed: KeyError.', button: 'Try again', note: COUNT_NOTE, error: true });
    assert.equal(previewSizeText({ state: 'failed', code: 'BUSY', message: '' }).text, 'The session is busy; try again when it finishes.');
  });
});
