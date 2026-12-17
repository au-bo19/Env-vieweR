/**
 * The scripted grid benchmark, which runs in the real webview (npm run bench:grid, and a short version in
 * npm run integration). It operates the grid through its real input paths (wheel events, thumb drags,
 * jumps), records each frame, and reports for each benchmark phase:
 * - the frame intervals and the dropped frames (interval > 1.5 × the baseline interval), and the missed
 *   60 fps frames (interval > 25 ms);
 * - the draw times;
 * - the frames with placeholders, in two groups: permitted frames (the frames after a jump until the screen
 *   is full, the frames during a thumb drag, the frames while the session is busy) and violations (all other
 *   frames, for example at wheel speed);
 * - the fill times after jumps, and the JS heap and the tile cache over time.
 */
import type { BenchPhaseName, BenchPlan } from '../shared/messages.ts';
import type { FrameInfo, Grid } from './grid.ts';

interface PhaseStats {
  frames: number;
  intervals: number[];
  draws: number[];
  blankFrames: number;
  allowedBlank: number;
  violations: number;
  fills: number[];
  extra: Record<string, unknown>;
}

interface Ctx {
  grid: Grid;
  el: number;
  ts: number;
  dt: number;
  stats: PhaseStats;
  /** Placeholders are permitted until the screen is full after a jump. */
  jump(row: number): void;
  jumpPending: boolean;
  rand(): number;
  control(cmd: string): void;
  state: Record<string, unknown>;
}

interface Phase {
  name: BenchPhaseName;
  ms: number;
  start?(c: Ctx): void;
  /** Returns true when the benchmark phase is complete before its time. */
  step(c: Ctx): boolean | void;
  end?(c: Ctx): void;
}

const q = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(2);
};
const max = (xs: number[]) => (xs.length ? +Math.max(...xs).toFixed(2) : null);
const heapMB = () => {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return m ? +(m.usedJSHeapSize / 1048576).toFixed(1) : null;
};

function wheel(grid: Grid, dx: number, dy: number): void {
  grid.canvas.dispatchEvent(new WheelEvent('wheel', { deltaX: dx, deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true }));
}

function phases(plan: BenchPlan, grid: Grid): Phase[] {
  const speed = plan.wheelPxPerS;
  const wheelStep = (c: Ctx, dir = 1) => wheel(grid, 0, (dir * speed * c.dt) / 1000);
  const all: Record<BenchPhaseName, Phase> = {
    baseline: { name: 'baseline', ms: 1000, step() {} },
    wheel: {
      name: 'wheel', ms: 4000,
      start(c) { c.jump(1000); },
      step(c) { if (c.el > 0) wheelStep(c); },
    },
    'wheel-cold': {
      name: 'wheel-cold', ms: 3000,
      start(c) { c.jump(Math.floor(grid.nrows * 0.41)); }, // row 12.3M of 30M
      step(c) { if (c.el > 0) wheelStep(c); },
    },
    'thumb-sweep': {
      name: 'thumb-sweep', ms: 3000,
      start() { grid.setTop(0); },
      step(c) { grid.dragThumbTo(Math.min(1, c.el / 3000)); },
      end() { grid.dragThumbTo(null); },
    },
    jumps: {
      name: 'jumps', ms: 30000,
      start(c) { c.state.count = 0; c.state.next = 0; },
      step(c) {
        const s = c.state as { count: number; next: number; at?: number };
        if (s.at !== undefined) {
          if (!c.jumpPending) {
            c.stats.fills.push(c.ts - s.at);
            delete s.at;
            s.next = c.el + 100;
          }
          return;
        }
        if (c.el < s.next) return;
        if (s.count >= 25) return true;
        s.count++;
        s.at = c.ts;
        c.jump(Math.floor(c.rand() * grid.nrows));
      },
    },
    busy: {
      // The session stops for 2 s (mock `run 2000`, as Julia does) while the user continues to scroll and jump.
      name: 'busy', ms: 10000,
      start(c) {
        c.jump(Math.floor(grid.nrows * 0.2));
        Object.assign(c.state, { phase: 'fill', cancels0: grid.counters.cancelsSent });
      },
      step(c) {
        const s = c.state as { phase: string; runAt?: number; busyAt?: number; idleAt?: number; jumps?: number; cancels0: number; filledAt?: number };
        if (s.phase === 'fill') {
          if (!c.jumpPending && c.el > 300) {
            c.control('run 2000');
            s.runAt = c.ts;
            s.phase = 'stall';
            s.jumps = 0;
          }
          return;
        }
        if (s.phase === 'stall') {
          wheelStep(c);
          if (s.busyAt === undefined && grid.session === 'busy') s.busyAt = c.ts;
          const since = c.ts - s.runAt!;
          if (s.jumps === 0 && since > 500) { s.jumps = 1; c.jump(Math.floor(c.rand() * grid.nrows)); }
          if (s.jumps === 1 && since > 1000) { s.jumps = 2; c.jump(Math.floor(c.rand() * grid.nrows)); }
          if (s.busyAt !== undefined && grid.session === 'idle') {
            s.idleAt = c.ts;
            s.phase = 'recover';
            c.jumpPending = true; // the screen fills again, as after a jump
          }
          return;
        }
        if (!grid.lastBlank) {
          s.filledAt = c.ts;
          c.stats.extra = {
            busyShownMs: s.busyAt !== undefined ? +(s.busyAt - s.runAt!).toFixed(1) : null,
            stallMs: s.idleAt !== undefined ? +(s.idleAt - s.runAt!).toFixed(1) : null,
            recoverMs: +(s.filledAt - (s.idleAt ?? s.filledAt)).toFixed(1),
            cancelsSent: grid.counters.cancelsSent - s.cancels0,
          };
          return true;
        }
      },
    },
    hscroll: {
      name: 'hscroll', ms: 6000,
      start(c) { grid.setScrollX(0); c.jump(5000); },
      step(c) { if (c.el > 0) wheel(grid, (3000 * c.dt) / 1000, 0); },
    },
    soak: {
      name: 'soak', ms: plan.soakMs,
      start(c) {
        Object.assign(c.state, { seg: null, segEnd: 0, samples: [] as unknown[], nextSample: 0, segments: {} as Record<string, number> });
      },
      step(c) {
        const s = c.state as { seg: { kind: string; dir: number; v: number; from: number; to: number } | null; segEnd: number; samples: unknown[]; nextSample: number; segments: Record<string, number> };
        if (c.el >= s.nextSample) {
          s.samples.push({ t: Math.round(c.el / 1000), heapMB: heapMB(), cacheMB: +(grid.cacheBytes / 1048576).toFixed(1), tiles: grid.tileCount });
          s.nextSample += 10000;
        }
        if (!s.seg || c.el >= s.segEnd) {
          if (s.seg?.kind === 'drag') grid.dragThumbTo(null);
          const wide = grid.contentWidth > grid.viewWidth * 3;
          const kinds = wide ? ['wheel', 'wheel', 'jump', 'drag', 'hwheel', 'hjump'] : ['wheel', 'wheel', 'wheel', 'jump', 'drag'];
          const kind = kinds[Math.floor(c.rand() * kinds.length)]!;
          const dir = c.rand() < 0.6 ? 1 : -1;
          const v = 2000 + c.rand() * 4000;
          const len = kind === 'jump' || kind === 'hjump' ? 400 : kind === 'drag' ? 1200 : 2000 + c.rand() * 2000;
          s.seg = { kind, dir, v, from: grid.top / Math.max(1, grid.nrows), to: c.rand() };
          s.segEnd = c.el + len;
          s.segments[kind] = (s.segments[kind] ?? 0) + 1;
          if (kind === 'jump') c.jump(Math.floor(c.rand() * grid.nrows));
          if (kind === 'hjump') { grid.setScrollX(c.rand() * (grid.contentWidth - grid.viewWidth)); c.jumpPending = true; }
          if (kind === 'drag') s.seg.v = s.segEnd - len; // start time
          return;
        }
        const g = s.seg;
        if (g.kind === 'wheel') {
          if (g.dir < 0 && grid.top <= 0) g.dir = 1;
          if (g.dir > 0 && grid.top >= grid.nrows - 50) g.dir = -1;
          wheel(grid, 0, (g.dir * g.v * c.dt) / 1000);
        } else if (g.kind === 'hwheel') {
          if (g.dir < 0 && grid.scrollX <= 0) g.dir = 1;
          if (g.dir > 0 && grid.scrollX >= grid.contentWidth - grid.viewWidth - 1) g.dir = -1;
          wheel(grid, (g.dir * 3000 * c.dt) / 1000, 0);
        } else if (g.kind === 'drag') {
          const f = Math.min(1, (c.el - g.v) / 1000);
          grid.dragThumbTo(g.from + (g.to - g.from) * f);
          if (f >= 1) c.jumpPending = true; // after the drag, the screen fills as after a jump
        }
      },
      end(c) {
        grid.dragThumbTo(null);
        c.stats.extra = { heapSamples: c.state.samples, segments: c.state.segments };
      },
    },
  };
  return plan.phases.map((n) => all[n]);
}

const newStats = (): PhaseStats => ({ frames: 0, intervals: [], draws: [], blankFrames: 0, allowedBlank: 0, violations: 0, fills: [], extra: {} });

/** Runs `plan` on `grid`. Resolves with the results object. */
export function runBench(grid: Grid, plan: BenchPlan, control: (cmd: string) => void, log: (t: string) => void): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const list = phases(plan, grid);
    const results: Record<string, unknown> = {};
    let seed = plan.seed >>> 0 || 12345;
    const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
    let i = 0;
    let phaseStart: number | null = null;
    let lastTs: number | null = null;
    let baselineInterval = 1000 / 60;
    const c: Ctx = {
      grid, el: 0, ts: 0, dt: 0, stats: newStats(), jumpPending: false, rand, control, state: {},
      jump(row: number) { grid.goToRow(row); c.jumpPending = true; },
    };
    const startedAt = performance.now();
    log(`benchmark start: phases ${plan.phases.join(', ')}; viewport ${grid.viewWidth}×${grid.viewHeight}, dpr ${devicePixelRatio}; visibility ${document.visibilityState}`);

    const finishPhase = (ph: Phase) => {
      ph.end?.(c);
      const s = c.stats;
      const r: Record<string, unknown> = {
        frames: s.frames,
        intervalP50: q(s.intervals, 0.5), intervalP95: q(s.intervals, 0.95), intervalMax: max(s.intervals),
        dropped: s.intervals.filter((x) => x > baselineInterval * 1.5).length,
        missed60: s.intervals.filter((x) => x > 25).length,
        over50: s.intervals.filter((x) => x > 50).length,
        drawP50: q(s.draws, 0.5), drawP95: q(s.draws, 0.95), drawMax: max(s.draws),
        blankFrames: s.blankFrames, allowedBlank: s.allowedBlank, violations: s.violations,
        ...(s.fills.length ? { jumps: s.fills.length, fillP50: q(s.fills, 0.5), fillP95: q(s.fills, 0.95), fillMax: max(s.fills) } : {}),
        ...s.extra,
      };
      if (ph.name === 'baseline') baselineInterval = (r.intervalP50 as number | null) ?? baselineInterval;
      results[ph.name] = r;
      log(`phase ${ph.name}: ${JSON.stringify(r).slice(0, 600)}`);
    };

    const before = (ts: number) => {
      const ph = list[i];
      if (!ph) return;
      if (phaseStart === null) {
        phaseStart = ts;
        c.stats = newStats();
        c.state = {};
        c.jumpPending = false;
        ph.start?.(c);
      }
      c.dt = lastTs === null ? 0 : ts - lastTs;
      c.el = ts - phaseStart;
      c.ts = ts;
      const done = ph.step(c) === true;
      if (done || c.el >= ph.ms) {
        finishPhase(ph);
        i++;
        phaseStart = null;
      }
    };

    const after = (f: FrameInfo) => {
      if (lastTs !== null && phaseStart !== null) {
        c.stats.frames++;
        c.stats.intervals.push(f.ts - lastTs);
        if (f.drew) {
          c.stats.draws.push(f.drawMs);
          if (f.blank) {
            c.stats.blankFrames++;
            if (c.jumpPending || f.thumbDrag || grid.session !== 'idle') c.stats.allowedBlank++;
            else c.stats.violations++;
          }
        }
      }
      if (f.drew && !f.blank) c.jumpPending = false;
      lastTs = f.ts;
      if (i >= list.length) {
        grid.continuous = false;
        grid.beforeFrame = undefined;
        grid.afterFrame = undefined;
        resolve({
          phases: results,
          viewport: { W: grid.viewWidth, H: grid.viewHeight, dpr: devicePixelRatio, rowH: grid.rowHeight },
          table: { nrows: grid.nrows, ncols: grid.columns.length },
          cacheMB: +(grid.cacheBytes / 1048576).toFixed(1), cacheTiles: grid.tileCount,
          heapMB: heapMB(), counters: { ...grid.counters },
          durationS: Math.round((performance.now() - startedAt) / 1000),
          userAgent: navigator.userAgent,
        });
      }
    };

    grid.beforeFrame = before;
    grid.afterFrame = after;
    grid.continuous = true;
    grid.invalidate();
  });
}
