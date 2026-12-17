/**
 * The tile cache and the fetch planner. Pure functions, no DOM.
 *
 * A tile is TILE_ROWS rows × one group of GROUP_COLS columns, fetched with one get_page. Fixed
 * column groups make a horizontal scroll through a wide table as fast as a vertical scroll. With 32
 * columns or fewer, there is one group: the tile is a block of 256 rows of the visible columns.
 */

export const TILE_ROWS = 256;
export const GROUP_COLS = 32;
/** The budget of the block cache (32 MB). */
export const CACHE_BYTES = 32 * 1024 * 1024;
/** The tile requests in progress during a normal scroll, and during a fast thumb drag. */
export const MAX_INFLIGHT = 24;
export const MAX_INFLIGHT_FAST = 2;

export interface TileGrid {
  nrows: number;
  ncols: number;
}

export const blockCount = (g: TileGrid) => Math.ceil(g.nrows / TILE_ROWS);
export const groupCount = (g: TileGrid) => Math.ceil(g.ncols / GROUP_COLS);
export const tileKey = (g: TileGrid, block: number, group: number) => block * groupCount(g) + group;
export const tileBlock = (g: TileGrid, key: number) => Math.floor(key / groupCount(g));
export const tileGroup = (g: TileGrid, key: number) => key % groupCount(g);

/** The rows and columns of a tile: rows [rowStart, rowStart + rowCount), columns `cols`. */
export function tileSpan(g: TileGrid, key: number): { rowStart: number; rowCount: number; cols: number[] } {
  const b = tileBlock(g, key);
  const grp = tileGroup(g, key);
  const rowStart = b * TILE_ROWS;
  const c0 = grp * GROUP_COLS;
  const c1 = Math.min(g.ncols, c0 + GROUP_COLS);
  const cols: number[] = [];
  for (let c = c0; c < c1; c++) cols.push(c);
  return { rowStart, rowCount: Math.min(TILE_ROWS, g.nrows - rowStart), cols };
}

/** The content of the screen: inclusive row and column ranges. An empty table has r1 < r0. */
export interface Viewport {
  r0: number;
  r1: number;
  c0: number;
  c1: number;
}

interface Box { b0: number; b1: number; g0: number; g1: number }

function box(g: TileGrid, vp: Viewport): Box | null {
  if (g.nrows === 0 || g.ncols === 0 || vp.r1 < vp.r0 || vp.c1 < vp.c0) return null;
  return {
    b0: Math.floor(Math.max(0, vp.r0) / TILE_ROWS),
    b1: Math.floor(Math.min(g.nrows - 1, vp.r1) / TILE_ROWS),
    g0: Math.floor(Math.max(0, vp.c0) / GROUP_COLS),
    g1: Math.floor(Math.min(g.ncols - 1, vp.c1) / GROUP_COLS),
  };
}

function keysIn(g: TileGrid, b0: number, b1: number, g0: number, g1: number, out: number[]): void {
  const nb = blockCount(g);
  const ng = groupCount(g);
  for (let b = Math.max(0, b0); b <= Math.min(nb - 1, b1); b++) {
    for (let grp = Math.max(0, g0); grp <= Math.min(ng - 1, g1); grp++) out.push(tileKey(g, b, grp));
  }
}

/** The tiles below the viewport, from top to bottom, from left to right. */
export function visibleTiles(g: TileGrid, vp: Viewport): number[] {
  const bx = box(g, vp);
  const out: number[] = [];
  if (bx) keysIn(g, bx.b0, bx.b1, bx.g0, bx.g1, out);
  return out;
}

export interface PlanInput {
  grid: TileGrid;
  vp: Viewport;
  /** The view moves more than a few screens in each frame (a thumb drag): get only the tiles on the screen. */
  fast: boolean;
  isCached(key: number): boolean;
  /** The tiles that are requested now. */
  inflight: Iterable<number>;
  /** Tiles not to request now (for example, refused with BUSY until the session is idle). */
  isBlocked(key: number): boolean;
}

export interface Plan {
  /** The tiles to request, most important first. */
  request: number[];
  /** The tiles in progress to cancel: the user scrolled past them. */
  cancel: number[];
  visible: number[];
}

/**
 * Decides what to get and what to cancel.
 * - Normal: the visible tiles, then one tile row above and below, then one column group to the left and right.
 *   The planner cancels the tiles in progress that are outside this area.
 * - Fast (thumb drag): only the visible tiles, MAX_INFLIGHT_FAST at a time at most. The planner cancels all
 *   other tiles in progress, so that the newest target replaces older targets.
 */
export function planFetch(p: PlanInput): Plan {
  const bx = box(p.grid, p.vp);
  const visible: number[] = [];
  const wanted: number[] = [];
  const keep = new Set<number>();
  if (bx) {
    keysIn(p.grid, bx.b0, bx.b1, bx.g0, bx.g1, visible);
    wanted.push(...visible);
    if (!p.fast) {
      keysIn(p.grid, bx.b1 + 1, bx.b1 + 1, bx.g0, bx.g1, wanted); // the scroll direction is usually down
      keysIn(p.grid, bx.b0 - 1, bx.b0 - 1, bx.g0, bx.g1, wanted);
      keysIn(p.grid, bx.b0, bx.b1, bx.g1 + 1, bx.g1 + 1, wanted);
      keysIn(p.grid, bx.b0, bx.b1, bx.g0 - 1, bx.g0 - 1, wanted);
    }
    for (const k of wanted) keep.add(k);
    if (!p.fast) {
      // The planner does not request tiles one step away on a diagonal, but it does not cancel them.
      const around: number[] = [];
      keysIn(p.grid, bx.b0 - 1, bx.b1 + 1, bx.g0 - 1, bx.g1 + 1, around);
      for (const k of around) keep.add(k);
    }
  }
  const cancel: number[] = [];
  const inflight = new Set<number>();
  for (const k of p.inflight) {
    if (keep.has(k)) inflight.add(k);
    else cancel.push(k);
  }
  const limit = p.fast ? MAX_INFLIGHT_FAST : MAX_INFLIGHT;
  const request: number[] = [];
  for (const k of wanted) {
    if (inflight.size + request.length >= limit) break;
    if (inflight.has(k) || p.isCached(k) || p.isBlocked(k) || request.includes(k)) continue;
    request.push(k);
  }
  return { request, cancel, visible };
}

/**
 * A least-recently-used cache of tiles, with a limit in bytes. The tiles in use on the screen can be protected
 * from eviction. The cache can then be larger than the limit until they scroll away.
 */
export class TileCache<T> {
  private readonly map = new Map<number, { value: T; bytes: number }>();
  private total = 0;
  readonly capBytes: number;

  constructor(capBytes: number = CACHE_BYTES) {
    this.capBytes = capBytes;
  }

  get bytes(): number {
    return this.total;
  }

  get size(): number {
    return this.map.size;
  }

  has(key: number): boolean {
    return this.map.has(key);
  }

  /** Returns the tile and marks it as the most recently used tile. */
  get(key: number): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  /** Returns the tile and does not change its recency. */
  peek(key: number): T | undefined {
    return this.map.get(key)?.value;
  }

  set(key: number, value: T, bytes: number): void {
    const old = this.map.get(key);
    if (old) {
      this.total -= old.bytes;
      this.map.delete(key);
    }
    this.map.set(key, { value, bytes });
    this.total += bytes;
  }

  /** Adds to the size of a tile (memoized strings make it larger while the grid draws it). */
  grow(key: number, delta: number): void {
    const e = this.map.get(key);
    if (!e) return;
    e.bytes += delta;
    this.total += delta;
  }

  delete(key: number): void {
    const e = this.map.get(key);
    if (!e) return;
    this.total -= e.bytes;
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }

  /** Removes least-recently-used tiles until the cache is below the limit. Skips protected tiles. Returns the removed keys. */
  evict(isProtected: (key: number) => boolean = () => false): number[] {
    const out: number[] = [];
    if (this.total <= this.capBytes) return out;
    for (const [k, e] of this.map) {
      if (this.total <= this.capBytes) break;
      if (isProtected(k)) continue;
      this.map.delete(k);
      this.total -= e.bytes;
      out.push(k);
    }
    return out;
  }

  keys(): IterableIterator<number> {
    return this.map.keys();
  }
}
