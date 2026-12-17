// The contrast calculation behind the selection probe of the grid.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { contrastRatio, luminance } from '../../webview/grid/core/color.ts';

describe('color', () => {
  test('luminance of black and white', () => {
    assert.equal(luminance([0, 0, 0]), 0);
    assert.equal(luminance([255, 255, 255]), 1);
  });
  test('contrast ratio: known WCAG values', () => {
    assert.equal(contrastRatio([0, 0, 0], [255, 255, 255]), 21);
    assert.equal(contrastRatio([255, 255, 255], [0, 0, 0]), 21);
    assert.equal(contrastRatio([119, 119, 119], [255, 255, 255]), 4.48);
    assert.equal(contrastRatio([4, 57, 94], [4, 57, 94]), 1);
  });
  test('VS Code Dark Modern list selection pair reads well; the old fill with editor text did not', () => {
    // list.activeSelectionBackground #04395E with #FFFFFF
    assert.ok(contrastRatio([0x04, 0x39, 0x5e], [255, 255, 255]) > 7);
    // a theme whose editor selection is almost the same as its text color: the failure that a user saw
    assert.ok(contrastRatio([0xcc, 0xcc, 0xcc], [0xd4, 0xd4, 0xd4]) < 1.2);
  });
});
