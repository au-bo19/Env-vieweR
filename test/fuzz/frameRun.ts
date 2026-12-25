/**
 * Runs the frame fuzz test. It writes the inputs, decodes them in TypeScript, Python and Julia, and compares the
 * results (test/fuzz/frames.ts). test/fuzz.test.ts (a short run with a fixed seed) and scripts/fuzz.mjs (long runs) use
 * it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { decodeTs, frameInputs, openFeatures, V8_KEY_BUG, type FrameInput, type Outcome } from './frames.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const PY_RUNNER = path.join(REPO, 'agents', 'python', 'tests', 'support', 'fuzz_frames.py');
const JL_RUNNER = path.join(REPO, 'agents', 'julia', 'VarPaneAgent', 'test', 'fuzz_frames.jl');

export interface Runner {
  name: string;
  /** Runs the decoder over the inputs file and writes the results file. */
  run(inputs: string, outputs: string): void;
}

export const pythonRunner = (python: string, label = 'Python'): Runner => ({
  name: label,
  run(inputs, outputs) {
    const r = spawnSync(python, ['-I', PY_RUNNER, inputs, outputs], { encoding: 'utf8', timeout: 30 * 60_000 });
    if (r.status !== 0) throw new Error(`${label} runner failed (${r.status ?? r.error}): ${r.stderr.slice(-2000)}`);
  },
});

export const juliaRunner = (julia: string, label = 'Julia'): Runner => ({
  name: label,
  run(inputs, outputs) {
    const r = spawnSync(julia, ['--startup-file=no', '--history-file=no', JL_RUNNER, inputs, outputs], { encoding: 'utf8', timeout: 30 * 60_000 });
    if (r.status !== 0) throw new Error(`${label} runner failed (${r.status ?? r.error}): ${r.stderr.slice(-2000)}`);
  },
});

export interface Finding {
  id: number;
  kind: 'problem' | 'disagreement' | 'slow';
  /**
   * For disagreements: the allowed differences that this input touches ("Header limits" in the README. Counted, not
   * failed).
   */
  open: string[];
  detail: string;
  hex: string;
  max: number;
  /** Disagreements: the position where the two results first differ, and each side from there (for the report). */
  at?: { index: number; typescript: string; other: string };
}

export interface FrameFuzzResult {
  seed: number;
  inputs: number;
  /** The slowest single decode for each runner, in ms. */
  slowestMs: Record<string, number>;
  /** The kinds of results over the inputs (TypeScript): the decoded frames, and each error kind. */
  outcomes: Record<string, number>;
  findings: Finding[];
}

const SLOW_MS = 1000;
const short = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}… (${s.length} chars)` : s);

/** Decodes `n` inputs from `seed` in TypeScript and in each runner, in batches, and collects the differences. */
export function runFrameFuzz(seed: number, n: number, runners: Runner[], workDir: string, first = 0): FrameFuzzResult {
  fs.mkdirSync(workDir, { recursive: true });
  const res: FrameFuzzResult = { seed, inputs: n, slowestMs: { TypeScript: 0 }, outcomes: {}, findings: [] };
  for (const r of runners) res.slowestMs[r.name] = 0;
  const BATCH = 5000;
  for (let start = 0; start < n; start += BATCH) {
    const inputs = frameInputs(seed, Math.min(BATCH, n - start), first + start);
    const file = path.join(workDir, `frames-${seed}-${first + start}.jsonl`);
    fs.writeFileSync(file, inputs.map((i) => JSON.stringify(i)).join('\n') + '\n');
    const ts = inputs.map(decodeTs);
    const others = runners.map((r) => {
      const out = `${file}.${r.name.replace(/\W+/g, '_')}.out`;
      r.run(file, out);
      const lines = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Outcome);
      fs.rmSync(out, { force: true });
      return { name: r.name, outs: new Map(lines.map((o) => [o.id, o])) };
    });
    fs.rmSync(file, { force: true });
    for (let i = 0; i < inputs.length; i++) {
      const inp: FrameInput = inputs[i]!;
      const t = ts[i]!;
      const kind = t.out.endsWith(';OK') ? 'ok' : t.out.slice(t.out.lastIndexOf(';E') + 2);
      res.outcomes[kind] = (res.outcomes[kind] ?? 0) + 1;
      const add = (k: Finding['kind'], detail: string, open: string[] = []) => res.findings.push({ id: inp.id, kind: k, open, detail, hex: inp.hex.length > 4000 ? `${inp.hex.slice(0, 4000)}…` : inp.hex, max: inp.max });
      res.slowestMs.TypeScript = Math.max(res.slowestMs.TypeScript!, t.ms);
      // If the chunk plans do not agree, the decoder is the cause, unless the V8 key bug can explain the difference (it
      // can make the same text parse differently twice: see V8_KEY_BUG). A crash is always a finding.
      if (t.problem) add('problem', `TypeScript: ${t.problem}`, t.problem.includes('another outcome') ? openFeatures(Buffer.from(inp.hex, 'hex').toString('latin1')).filter((f) => f === V8_KEY_BUG) : []);
      if (t.ms > SLOW_MS) add('slow', `TypeScript took ${t.ms.toFixed(0)} ms`);
      for (const o of others) {
        const x = o.outs.get(inp.id);
        if (!x) {
          add('problem', `${o.name}: no outcome`);
          continue;
        }
        res.slowestMs[o.name] = Math.max(res.slowestMs[o.name]!, x.ms);
        if (x.problem) add('problem', `${o.name}: ${x.problem}`);
        if (x.ms > SLOW_MS) add('slow', `${o.name} took ${x.ms.toFixed(0)} ms`);
        if (x.out !== t.out) {
          add('disagreement', `TypeScript: ${short(t.out)}\n${o.name}: ${short(x.out)}`, openFeatures(Buffer.from(inp.hex, 'hex').toString('latin1')));
          let k = 0;
          while (k < t.out.length && k < x.out.length && t.out[k] === x.out[k]) k++;
          res.findings[res.findings.length - 1]!.at = { index: k, typescript: t.out.slice(Math.max(0, k - 100), k + 100), other: x.out.slice(Math.max(0, k - 100), k + 100) };
        }
      }
    }
  }
  return res;
}

/** The findings that fail a run: all findings except the disagreements that the protocol allows. */
export const failures = (r: FrameFuzzResult) => r.findings.filter((f) => !((f.kind === 'disagreement' || f.kind === 'problem') && f.open.length > 0));
