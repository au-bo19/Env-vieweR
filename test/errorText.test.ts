// Each error code shows a readable message: each code on each surface, without detail, with full detail, and with the
// messages that the real agents send. The test collects these messages from the sources of the agents, so that it
// checks a new message as soon as somebody writes it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ErrorCode } from '../protocol/types.ts';
import { ERROR_SURFACES, errorText, type ErrorSurface } from '../webview/shared/errorText.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const CODES: ErrorCode[] = ['TOO_LARGE', 'TOO_SLOW', 'BUSY', 'CANCELLED', 'STALE', 'NOT_FOUND', 'UNSUPPORTED', 'BAD_REQUEST', 'QUERY_FAILED', 'INTERNAL', 'DISCONNECTED'];

/** The properties that make a sentence readable here. */
function assertReadable(surface: ErrorSurface, code: string, message: string, text: string): void {
  const what = `${surface} ${code} ${JSON.stringify(message)} → ${JSON.stringify(text)}`;
  assert.ok(text.length > 0, `empty: ${what}`);
  assert.ok(text.length <= 160, `longer than 160: ${what}`);
  assert.match(text, /^[A-Z]/, `not a sentence: ${what}`);
  assert.match(text, /[.?]$/, `no full stop: ${what}`);
  assert.ok(!text.includes('\n'), `several lines: ${what}`);
  for (const bad of ['Invalid params', 'The agent failed', 'Unknown method', 'undefined', 'null', 'NaN', '[object']) {
    assert.ok(!text.includes(bad), `"${bad}" in ${what}`);
  }
}

// ---- the real messages of the agents ---------------------------------------------------------------

interface AgentError { code: string; message: string; where: string }

/** f-string fields and Julia interpolations become a plain sample value. */
const fill = (s: string) => s.replace(/\{[^{}]*\}/g, 'x').replace(/\$\([^()]*(\([^()]*\))*[^()]*\)/g, 'x').replace(/\$\w+/g, 'x').replace(/\\(["'])/g, '$1');

function scan(dir: string, ext: string): AgentError[] {
  const out: AgentError[] = [];
  const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith(ext));
  const str = `f?("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`;
  const pats: [RegExp, (m: RegExpExecArray) => { code: string; message: string }][] = [
    [new RegExp(`ProtoError\\(\\s*"([A-Z_]+)",\\s*${str}`, 'g'), (m) => ({ code: m[1]!, message: m[2]!.slice(1, -1) })],
    [new RegExp(`bad_request\\(\\s*${str}`, 'g'), (m) => ({ code: 'BAD_REQUEST', message: `Invalid params: ${m[1]!.slice(1, -1)}.` })],
    [new RegExp(`(?:unsupported)\\(\\s*${str}`, 'g'), (m) => ({ code: 'UNSUPPORTED', message: m[1]!.slice(1, -1) })],
    [new RegExp(`(?:stale_error)\\(\\s*${str}`, 'g'), (m) => ({ code: 'STALE', message: m[1]!.slice(1, -1) })],
    [new RegExp(`not_found\\(\\s*${str}`, 'g'), (m) => ({ code: 'NOT_FOUND', message: m[1]!.slice(1, -1) })],
  ];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const [re, get] of pats) {
      for (let m = re.exec(text); m; m = re.exec(text)) {
        const e = get(m);
        if (e.message.includes('{what}') || e.message.includes('$what')) continue; // the definitions of the helpers
        out.push({ code: e.code, message: fill(e.message), where: `${path.basename(dir)}/${f}` });
      }
    }
  }
  return out;
}

const python = scan(path.join(REPO, 'agents', 'python', 'varpane_agent'), '.py');
const julia = scan(path.join(REPO, 'agents', 'julia', 'VarPaneAgent', 'src'), '.jl');

describe('error sentences (every code shows a readable message)', () => {
  test('every code on every surface, with and without detail', () => {
    for (const s of ERROR_SURFACES) {
      for (const code of CODES) {
        for (const [message, detail] of [
          ['', undefined],
          ['The agent failed: KeyError.', undefined],
          ['Something odd', { needed_bytes: 480e6, available_bytes: 300e6, estimated_ms: 45_000 }],
          ['', { needed_bytes: 5e9 }],
        ] as const) {
          const t = errorText(s, code, message, detail);
          assertReadable(s, code, message, t.text);
        }
      }
    }
  });

  test('an unknown code, or none, reads as a Env vieweR bug and points to the logs', () => {
    for (const s of ERROR_SURFACES) {
      for (const code of ['NEW_CODE', undefined]) {
        const t = errorText(s, code, 'whatever');
        assertReadable(s, String(code), 'whatever', t.text);
        assert.ok(t.logs);
      }
    }
  });

  test('INTERNAL names the exception type, hides the agent text, and points to the logs', () => {
    const t = errorText('sort', 'INTERNAL', 'The agent failed: KeyError.');
    assert.equal(t.text, "Sorting failed: something went wrong in Env vieweR's agent (KeyError). Details are in the logs.");
    assert.ok(t.logs);
    assert.equal(errorText('rows', 'INTERNAL', 'Traceback (most recent call last):\n  ...').text,
      "Could not load rows: something went wrong in Env vieweR's agent. Details are in the logs.");
  });

  test('BAD_REQUEST is a bug, except a regular expression the engine rejected', () => {
    assert.ok(errorText('filter', 'BAD_REQUEST', 'Invalid params: no column 7.').logs);
    const re = errorText('filter', 'BAD_REQUEST', 'Invalid regular expression: missing )');
    assert.equal(re.text, 'Invalid regular expression: missing ).');
    assert.equal(re.logs, false);
  });

  test('the agent text is shown only where it is the content', () => {
    assert.equal(errorText('open', 'UNSUPPORTED', 'A dict cannot be shown as a table.').text, 'A dict cannot be shown as a table.');
    assert.equal(errorText('sort', 'UNSUPPORTED', "This column can't be sorted: x holds mixed values.").text, "This column can't be sorted: x holds mixed values.");
    assert.equal(errorText('children', 'TOO_SLOW', 'Listing these children takes too long.').text, 'Listing these children takes too long.');
    assert.equal(errorText('cell', 'NOT_FOUND', 'No view v3.').text, 'The table was closed in the session. Reopen it.');
    assert.equal(errorText('children', 'NOT_FOUND', 'No view v3.').text, 'This variable no longer exists.');
    assert.equal(errorText('rows', 'TOO_LARGE', 'The page is too large. Ask for fewer rows or columns.').text, 'This part of the table is too large to load.');
    assert.equal(errorText('open', 'UNSUPPORTED', 'Unknown method open_view.').text, "This session's agent can't do that. It may be from another version of Env vieweR.");
  });

  test('a failed query shows the words of its library, as one sentence', () => {
    const m = 'The query failed: ColumnNotFoundError: unable to find column "b".';
    const t = errorText('preview', 'QUERY_FAILED', m);
    assert.deepEqual([t.text, t.logs], [m, false]);
    assert.equal(errorText('preview', 'QUERY_FAILED', 'line 1\nline 2').text, 'The query failed.');
    assert.equal(errorText('preview', 'BUSY').text, 'The session is busy. The preview starts when it finishes.');
  });

  test('sort and filter keep their sentences', () => {
    assert.equal(errorText('sort', 'TOO_LARGE', '', { needed_bytes: 480e6, available_bytes: 300e6 }).text, 'Sorting needs about 480 MB, but only 300 MB is available.');
    assert.equal(errorText('filter', 'TOO_LARGE', '', { needed_bytes: 480e6 }).text, 'Filtering needs more memory than is available.');
    // The budget can be fully used (the reserve is larger than the free memory).
    assert.equal(errorText('sort', 'TOO_LARGE', '', { needed_bytes: 480e6, available_bytes: 0 }).text, 'Sorting needs about 480 MB, but only 0 MB is available.');
    assert.equal(errorText('search', 'TOO_SLOW', '', { estimated_ms: 120_000 }).text, 'Searching would take about 2 minutes.');
    assert.equal(errorText('sort', 'BUSY', '').text, 'The session is busy. Try again when it finishes.');
  });

  test('CANCELLED is silent everywhere', () => {
    for (const s of ERROR_SURFACES) assert.ok(errorText(s, 'CANCELLED', 'Cancelled.').silent);
  });

  test(`every message the agents send reads well on every surface (Python ${python.length}, Julia ${julia.length})`, () => {
    assert.ok(python.length >= 40, `the Python scan found only ${python.length} messages`);
    assert.ok(julia.length >= 40, `the Julia scan found only ${julia.length} messages`);
    for (const e of [...python, ...julia]) {
      for (const s of ERROR_SURFACES) {
        const t = errorText(s, e.code, e.message);
        try {
          assertReadable(s, e.code, e.message, t.text);
        } catch (err) {
          throw new Error(`${e.where}: ${(err as Error).message}`);
        }
      }
    }
  });

  test('the codes the agents use are all protocol codes', () => {
    for (const e of [...python, ...julia]) assert.ok((CODES as string[]).includes(e.code), `${e.where}: ${e.code}`);
  });
});
