/**
 * The filter row and the search box. DOM only. The model is core/filterModel.ts, and the requests go through
 * the ViewController of the grid.
 *
 * - The filter row (toolbar button, Ctrl+Shift+F) has one widget for each column on the screen. The widgets
 *   align with the columns and follow the horizontal scroll: minimum and maximum boxes for numbers and times, a
 *   checklist of levels for categoricals and booleans (and for strings, in the menu of the widget, when their
 *   levels profile is complete), and a text box with a mode menu for strings. The menu of each widget has the
 *   Missing choice.
 * - A widget requests its profile when the user first uses it (focus, or an open menu).
 * - When the user types, the widget waits 150 ms after the last key. Then it sends the full filter set (the
 *   controller cancels the running job or puts the request in the queue).
 * - The search box (Ctrl+F) searches all columns, with the same delay.
 * - Enter applies the filters now, also when they did not change: the data of the table can be different.
 */
import type { ColumnInfo, ErrorDetail, Filter, LevelsProfile, RangeProfile, Scalar } from '../../protocol/types.ts';
import { errorText } from '../shared/errorText.ts';
import type { SearchSpec } from '../shared/messages.ts';
import {
  filterFloors, fromFilters, isActive, levelLabel, profileKindFor, rangePlaceholders, toFilters, widgetKind,
  type ColFilter, type MissingMode, type TextMode,
} from './core/filterModel.ts';
import { revertedWidgets } from './core/filterRevert.ts';
import { fmtCount } from './core/format.ts';
import { ProfileCache } from './core/profiles.ts';
import { filterKey } from './core/viewctl.ts';
import type { Grid, ViewUiState } from './grid.ts';
import type { Rpc } from './rpc.ts';

/** The time to wait after the last key. */
export const DEBOUNCE_MS = 150;

export interface FilterElements {
  filterBtn: HTMLButtonElement;
  search: HTMLInputElement;
  searchCase: HTMLButtonElement;
  row: HTMLElement;
  pop: HTMLElement;
}

type Profile = RangeProfile | LevelsProfile;
type ProfileError = { code?: string; message?: string; detail?: ErrorDetail };

const MODES: [TextMode, string][] = [['contains', 'Contains'], ['starts_with', 'Starts with'], ['equals', 'Equals'], ['regex', 'Regular expression']];
const MISSING: [MissingMode, string][] = [['any', 'Any'], ['only', 'Only missing'], ['hide', 'Hide missing']];

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
}

export class FilterBar {
  open = false;
  private readonly state = new Map<number, ColFilter>();
  private readonly profiles = new ProfileCache<Profile, ProfileError>();
  private readonly widgets = new Map<number, HTMLElement>();
  private readonly errors = new Map<number, string>();
  /** The reason that the profile of a column failed (errorText.ts). The tooltip of the widget shows it until the profile operates. */
  private readonly profileNotes = new Map<number, string>();
  private searchCase = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private popCol = -1;
  private readonly el: FilterElements;
  private readonly grid: Grid;
  private readonly rpc: Rpc;
  private readonly columns: ColumnInfo[];
  private readonly regex: boolean;

  constructor(el: FilterElements, grid: Grid, rpc: Rpc) {
    this.el = el;
    this.grid = grid;
    this.rpc = rpc;
    this.columns = grid.columns;
    this.regex = grid.capabilities.includes('filter.regex');
    const ctl = grid.ctl!;
    // The state of the agent view has priority. The saved state adds what filters cannot express (raw text, modes).
    const saved = grid.restoredState;
    const applied = ctl.applied;
    const savedState = new Map(saved?.colFilters ?? []);
    const fromSaved = toFilters(this.columns, savedState).filters;
    const restored = filterKey(fromSaved, undefined) === filterKey(applied.filters, undefined) ? savedState : fromFilters(this.columns, applied.filters);
    for (const [c, f] of restored) this.state.set(c, f);
    for (const [c, f] of savedState) if (!isActive(f) && f.mode) this.state.set(c, { mode: f.mode, caseSensitive: f.caseSensitive });
    el.search.value = applied.search?.text ?? '';
    this.searchCase = applied.search?.case_sensitive ?? (saved?.search?.caseSensitive ?? false);
    el.searchCase.classList.toggle('on', this.searchCase);
    el.searchCase.setAttribute('aria-pressed', String(this.searchCase));
    this.open = saved?.filterRow ?? applied.filters.length > 0;

    el.filterBtn.addEventListener('click', () => this.toggle());
    el.search.addEventListener('input', () => this.schedule());
    el.search.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        this.applyNow(true);
        ev.preventDefault();
      } else if (ev.key === 'Escape') {
        if (el.search.value) {
          el.search.value = '';
          this.applyNow();
        } else grid.canvas.focus();
        ev.preventDefault();
      }
    });
    el.searchCase.addEventListener('click', () => {
      this.searchCase = !this.searchCase;
      el.searchCase.classList.toggle('on', this.searchCase);
      el.searchCase.setAttribute('aria-pressed', String(this.searchCase));
      if (el.search.value) this.applyNow();
      else this.grid.uiChanged();
    });
    document.addEventListener('mousedown', (ev) => {
      if (this.popCol >= 0 && !el.pop.contains(ev.target as Node) && !(ev.target as HTMLElement).closest?.('.fw-menu, .fw-levels')) this.closePop();
    });
    el.pop.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        const c = this.popCol;
        this.closePop();
        this.widgets.get(c)?.querySelector<HTMLElement>('input, button')?.focus();
        ev.preventDefault();
      } else if (ev.key === 'Enter' && ev.target instanceof HTMLInputElement) { // a button keeps its own Enter
        this.applyNow(true);
        ev.preventDefault();
      }
    });
    grid.onViewMoved = () => this.layout();
    grid.onViewState = () => this.refreshButton();
    grid.onFilterReverted = (filters, search) => this.revert(filters, search);
    grid.onFind = () => {
      el.search.focus();
      el.search.select();
    };
    grid.onToggleFilters = () => this.toggle(true);
    grid.uiState = () => this.uiState();
    this.render();
  }

  /** The saved state of the filter row and the search box. */
  uiState(): ViewUiState {
    return {
      filterRow: this.open,
      colFilters: [...this.state].filter(([, f]) => isActive(f) || f.mode !== undefined || f.caseSensitive),
      search: { text: this.el.search.value, caseSensitive: this.searchCase },
    };
  }

  toggle(focus = false): void {
    this.open = !this.open;
    this.render();
    this.grid.uiChanged();
    if (this.open && focus) this.widgets.values().next().value?.querySelector<HTMLElement>('input, button')?.focus();
    if (!this.open) this.grid.canvas.focus();
  }

  private render(): void {
    this.el.row.classList.toggle('show', this.open);
    this.el.filterBtn.classList.toggle('on', this.open);
    this.el.filterBtn.setAttribute('aria-pressed', String(this.open));
    if (!this.open) this.closePop();
    this.refreshButton();
    // While the row is open, the grid draws each column at least as wide as its widget needs.
    this.grid.setColumnFloors(this.open ? filterFloors(this.columns) : null);
    // The canvas changes its height: the ResizeObserver of the grid draws again. Put the widgets in position now.
    this.layout();
  }

  private refreshButton(): void {
    const n = toFilters(this.columns, this.state).filters.length;
    this.el.filterBtn.textContent = n > 0 ? `Filter (${n})` : 'Filter';
  }

  // ---- layout ---------------------------------------------------------------------------------

  /** Puts the widgets of the columns on the screen in position. Makes and removes them when columns scroll in and out. */
  layout(): void {
    if (!this.open) {
      for (const w of this.widgets.values()) w.remove();
      this.widgets.clear();
      return;
    }
    const rects = this.grid.columnRects();
    const seen = new Set<number>();
    const left = this.grid.rowNumberWidth;
    const right = left + this.grid.bodyWidth;
    for (const r of rects) {
      seen.add(r.col);
      let w = this.widgets.get(r.col);
      if (!w) {
        w = this.makeWidget(r.col);
        this.widgets.set(r.col, w);
        this.el.row.append(w);
      }
      const x0 = Math.max(left, r.x), x1 = Math.min(right, r.x + r.w);
      w.style.left = `${r.x}px`;
      w.style.width = `${r.w}px`;
      // Clip columns that are partly visible to the body, so that widgets never cover the row numbers.
      w.style.clipPath = x0 > r.x || x1 < r.x + r.w ? `inset(0 ${r.x + r.w - x1}px 0 ${x0 - r.x}px)` : '';
    }
    for (const [c, w] of this.widgets) {
      if (seen.has(c) || w.contains(document.activeElement) || c === this.popCol) continue;
      w.remove();
      this.widgets.delete(c);
    }
  }

  private rebuild(col: number): void {
    const old = this.widgets.get(col);
    if (!old) return;
    const focusedInput = old.contains(document.activeElement) ? [...old.querySelectorAll('input')].indexOf(document.activeElement as HTMLInputElement) : -1;
    const w = this.makeWidget(col);
    w.style.cssText = old.style.cssText;
    old.replaceWith(w);
    this.widgets.set(col, w);
    if (focusedInput >= 0) w.querySelectorAll('input')[focusedInput]?.focus();
  }

  // ---- widgets --------------------------------------------------------------------------------

  private get(col: number): ColFilter {
    let f = this.state.get(col);
    if (!f) this.state.set(col, (f = {}));
    return f;
  }

  private profile(col: number): Profile | undefined {
    return this.profiles.get(col);
  }

  /**
   * Asks for the profile of the column one time. The widget is made again when the profile arrives. `then` gets
   * null, or the sentence of the error. After an error, the widget asks again the next time.
   */
  private needProfile(col: number, then?: (error: string | null) => void): void {
    const kind = profileKindFor(this.columns[col]!);
    if (!kind) return;
    const load = () => {
      const { promise } = this.rpc.profile(col, kind);
      return promise.then((p) => {
        this.profileNotes.delete(col);
        return p;
      }, (e: ProfileError) => {
        if (e.code !== 'CANCELLED') {
          const note = errorText('profile', e.code, e.message, e.detail).text;
          this.profileNotes.set(col, note);
          // Only the tooltip: a new widget gets the focus again, and its focus event would send the request again.
          const w = this.widgets.get(col);
          if (w && !this.errors.has(col)) w.title = note;
        }
        throw e;
      });
    };
    const isNew = !this.profile(col);
    this.profiles.need(col, load, (e) => {
      if (isNew && !e) this.rebuild(col);
      then?.(e ? errorText('profile', e.code, e.message, e.detail).text : null);
    });
  }

  private makeWidget(col: number): HTMLElement {
    const info = this.columns[col]!;
    const p = this.profile(col);
    const kind = widgetKind(info, info.logical_type === 'string' ? null : (p?.kind === 'levels' ? p : null));
    const f = this.get(col);
    const err = this.errors.get(col);
    const box = h('div', { class: `fw fw-${kind}${isActive(f) ? ' active' : ''}${err ? ' invalid' : ''}`, 'data-col': String(col) });
    const note = err ?? this.profileNotes.get(col);
    if (note) box.title = note;
    const only = f.missing === 'only';
    switch (kind) {
      case 'none':
        box.title = `${info.name} can't be filtered: it holds mixed values.`;
        return box;
      case 'range': {
        const [pmin, pmax] = rangePlaceholders(info, p?.kind === 'range' ? p : null);
        for (const which of ['min', 'max'] as const) {
          const inp = h('input', { type: 'text', class: `fw-${which}`, placeholder: which === 'min' ? pmin : pmax, 'aria-label': `${info.name} ${which === 'min' ? 'minimum' : 'maximum'}`, spellcheck: 'false' });
          inp.value = f[which] ?? '';
          inp.disabled = only;
          inp.addEventListener('focus', () => this.needProfile(col));
          inp.addEventListener('input', () => {
            f[which] = inp.value;
            this.schedule();
          });
          inp.addEventListener('keydown', (ev) => this.inputKey(ev, col));
          box.append(inp);
        }
        break;
      }
      case 'text': {
        const mode = f.mode ?? 'contains';
        const inp = h('input', { type: 'text', class: 'fw-text', placeholder: MODES.find((m) => m[0] === mode)![1].toLowerCase() + '…', 'aria-label': `${info.name} filter`, spellcheck: 'false' });
        inp.value = f.text ?? '';
        inp.disabled = only;
        inp.addEventListener('focus', () => this.needProfile(col));
        inp.addEventListener('input', () => {
          f.text = inp.value;
          this.errors.delete(col);
          box.classList.remove('invalid');
          this.schedule();
        });
        inp.addEventListener('keydown', (ev) => this.inputKey(ev, col));
        box.append(inp);
        break;
      }
      case 'levels': {
        const btn = h('button', { class: 'fw-levels', 'aria-haspopup': 'true', 'aria-label': `${info.name} values` }, this.levelsSummary(col));
        btn.addEventListener('click', () => this.openPop(col, box));
        box.append(btn);
        break;
      }
    }
    if (kind !== 'levels') {
      const menu = h('button', { class: 'fw-menu', title: 'Filter options', 'aria-haspopup': 'true', 'aria-label': `${info.name} filter options` }, '▾');
      menu.addEventListener('click', () => this.openPop(col, box));
      box.append(menu);
    }
    return box;
  }

  private levelsSummary(col: number): string {
    const f = this.get(col);
    if (f.missing === 'only') return 'Only NA';
    if (f.values === undefined) return 'All ▾';
    const p = this.profile(col);
    const total = p?.kind === 'levels' ? p.levels.length + (p.missing > 0 ? 1 : 0) : 0;
    return f.values.length === 1 ? `${levelLabel(f.values[0]!)} ▾` : `${f.values.length}${total ? ` of ${total}` : ''} ▾`;
  }

  private inputKey(ev: KeyboardEvent, col: number): void {
    if (ev.key === 'Enter') {
      this.applyNow(true);
      ev.preventDefault();
    } else if (ev.key === 'Escape') {
      this.grid.canvas.focus();
      ev.preventDefault();
    } else if (ev.key === 'ArrowDown' && ev.altKey) {
      const w = this.widgets.get(col);
      if (w) this.openPop(col, w);
      ev.preventDefault();
    }
  }

  // ---- the popup: modes, missing, checklist -----------------------------------------------------

  private closePop(): void {
    this.popCol = -1;
    this.el.pop.classList.remove('show');
    this.el.pop.replaceChildren();
  }

  private openPop(col: number, anchor: HTMLElement): void {
    if (this.popCol === col) {
      this.closePop();
      return;
    }
    this.popCol = col;
    const info = this.columns[col]!;
    const f = this.get(col);
    const pop = this.el.pop;
    pop.replaceChildren();
    const lt = info.logical_type;
    const levelsCol = lt === 'categorical' || lt === 'bool' || lt === 'string';
    if (lt === 'string') {
      // The text mode and the case.
      const modes = h('div', { class: 'pop-group', role: 'radiogroup', 'aria-label': 'Match' });
      for (const [m, label] of MODES) {
        if (m === 'regex' && !this.regex) continue;
        const id = `pm-${m}`;
        const r = h('input', { type: 'radio', name: 'pm', id });
        r.checked = (f.mode ?? 'contains') === m;
        r.addEventListener('change', () => {
          f.mode = m;
          this.rebuild(col);
          if (f.text) this.applyNow();
          else this.grid.uiChanged();
        });
        modes.append(h('label', { for: id }, r, label));
      }
      const cs = h('input', { type: 'checkbox', id: 'pm-case' });
      cs.checked = !!f.caseSensitive;
      cs.addEventListener('change', () => {
        f.caseSensitive = cs.checked;
        if (f.text) this.applyNow();
        else this.grid.uiChanged();
      });
      pop.append(modes, h('div', { class: 'pop-group' }, h('label', { for: 'pm-case' }, cs, 'Match case (Aa)')));
    }
    if (!levelsCol || lt === 'string') {
      const miss = h('div', { class: 'pop-group', role: 'radiogroup', 'aria-label': 'Missing values' }, h('div', { class: 'pop-title' }, 'Missing values'));
      for (const [m, label] of MISSING) {
        const id = `pmiss-${m}`;
        const r = h('input', { type: 'radio', name: 'pmiss', id });
        r.checked = (f.missing ?? 'any') === m;
        r.addEventListener('change', () => {
          f.missing = m;
          this.rebuild(col);
          this.applyNow();
        });
        miss.append(h('label', { for: id }, r, label));
      }
      pop.append(miss);
    }
    if (levelsCol) {
      const list = h('div', { class: 'pop-levels' }, h('div', { class: 'pop-note' }, 'Loading values…'));
      pop.append(list);
      this.needProfile(col, (error) => {
        if (!list.isConnected) return; // the menu closed in the meantime
        if (error === null) this.fillLevels(col, list);
        else list.replaceChildren(h('div', { class: 'pop-note' }, error));
      });
    }
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.max(0, Math.min(r.left, window.innerWidth - 260))}px`;
    pop.style.top = `${r.bottom + 2}px`;
    pop.classList.add('show');
    pop.querySelector<HTMLElement>('input')?.focus();
  }

  /** The checklist of levels with counts, a search box, and All / None. */
  private fillLevels(col: number, list: HTMLElement): void {
    const p = this.profile(col);
    list.replaceChildren();
    if (!p || p.kind !== 'levels') return;
    if (!p.complete) {
      list.append(h('div', { class: 'pop-note' }, 'More than 1,000 distinct values: type in the box instead.'));
      return;
    }
    const f = this.get(col);
    const values: Scalar[] = p.levels.map((l) => l.value);
    const counts = p.levels.map((l) => l.count);
    if (p.missing > 0) {
      values.push(null);
      counts.push(p.missing);
    }
    const checked = new Set<string>((f.values ?? values).map((v) => JSON.stringify(v)));
    const find = h('input', { type: 'text', class: 'pop-find', placeholder: 'Find a value', spellcheck: 'false', 'aria-label': 'Find a value' });
    const all = h('button', { class: 'pop-btn' }, 'All');
    const none = h('button', { class: 'pop-btn' }, 'None');
    const rows = h('div', { class: 'pop-rows', role: 'group' });
    const commit = () => {
      f.values = checked.size === values.length ? undefined : values.filter((v) => checked.has(JSON.stringify(v)));
      const w = this.widgets.get(col);
      const btn = w?.querySelector('.fw-levels');
      if (btn) btn.textContent = this.levelsSummary(col);
      w?.classList.toggle('active', isActive(f));
      this.schedule();
    };
    const boxes: HTMLInputElement[] = [];
    values.forEach((v, i) => {
      const id = `pl-${i}`;
      const cb = h('input', { type: 'checkbox', id });
      cb.checked = checked.has(JSON.stringify(v));
      cb.addEventListener('change', () => {
        if (cb.checked) checked.add(JSON.stringify(v));
        else checked.delete(JSON.stringify(v));
        commit();
      });
      boxes.push(cb);
      const count = counts[i];
      rows.append(h('label', { for: id, class: v === null ? 'na' : '' }, cb, h('span', { class: 'lv' }, levelLabel(v)), h('span', { class: 'ct' }, count === undefined ? '' : fmtCount(count))));
    });
    find.addEventListener('input', () => {
      const q = find.value.toLowerCase();
      rows.querySelectorAll('label').forEach((l, i) => { l.style.display = !q || levelLabel(values[i]!).toLowerCase().includes(q) ? '' : 'none'; });
    });
    const setAll = (on: boolean) => {
      const q = find.value.toLowerCase();
      values.forEach((v, i) => {
        if (q && !levelLabel(v).toLowerCase().includes(q)) return;
        boxes[i]!.checked = on;
        if (on) checked.add(JSON.stringify(v));
        else checked.delete(JSON.stringify(v));
      });
      commit();
    };
    all.addEventListener('click', () => setAll(true));
    none.addEventListener('click', () => setAll(false));
    list.append(h('div', { class: 'pop-find-row' }, find, all, none), rows);
    find.focus();
  }

  // ---- requests -------------------------------------------------------------------------------

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.applyNow(), DEBOUNCE_MS);
    this.grid.uiChanged();
  }

  /** Sends the filter set and the search now. `again` (the Enter key): also when the view already has them. */
  applyNow(again = false): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { filters, errors } = toFilters(this.columns, this.state);
    for (const c of new Set([...this.errors.keys(), ...errors.keys()])) {
      const had = this.errors.get(c), now = errors.get(c);
      if (had === now) continue;
      if (now) this.errors.set(c, now);
      else this.errors.delete(c);
      this.rebuild(c);
    }
    for (const [c, w] of this.widgets) w.classList.toggle('active', isActive(this.state.get(c)));
    const text = this.el.search.value;
    const search: SearchSpec | undefined = text ? (this.searchCase ? { text, case_sensitive: true } : { text }) : undefined;
    // Text that does not parse is not in `filters`: do not repeat the other filters without it.
    this.grid.ctl?.filter(filters, search, again && errors.size === 0);
    this.refreshButton();
    this.grid.uiChanged();
  }

  /** After Cancel: the widgets and the search box show the filters of the view again. */
  private revert(filters: Filter[], search: SearchSpec | undefined): void {
    if (this.timer !== undefined) return; // the user typed in the meantime: that request goes out soon
    for (const [c, f] of revertedWidgets(this.columns, this.state, filters)) {
      this.state.set(c, f);
      this.errors.delete(c);
      if (c === this.popCol) this.closePop();
      this.rebuild(c);
    }
    const text = search?.text ?? '';
    if (this.el.search.value !== text) this.el.search.value = text;
    if (search?.text) {
      this.searchCase = !!search.case_sensitive;
      this.el.searchCase.classList.toggle('on', this.searchCase);
      this.el.searchCase.setAttribute('aria-pressed', String(this.searchCase));
    }
    this.refreshButton();
    this.grid.uiChanged();
  }

  /** For tests only: sets the widget of a column as typing would, then applies the filter after the delay. */
  setForTest(col: number, f: Partial<ColFilter>): void {
    Object.assign(this.get(col), f);
    this.rebuild(col);
    this.schedule();
  }

  /** For tests only (the soak test): clears the widget of a column, as its Clear item does, then applies the filter after the delay. */
  clearForTest(col: number): void {
    this.state.delete(col);
    this.rebuild(col);
    this.schedule();
  }

  /** For tests only: presses Enter in the first box of the widget of a column. */
  enterForTest(col: number): void {
    this.widgets.get(col)?.querySelector('input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  }

  /** For tests only: types into the search box. */
  searchForTest(text: string): void {
    this.el.search.value = text;
    this.el.search.dispatchEvent(new Event('input'));
  }

  /** A filter request failed with BAD_REQUEST (an incorrect regular expression): mark the regex widgets. */
  markError(message: string, filters: Filter[]): void {
    for (const f of filters) {
      if (f.op !== 'regex') continue;
      this.errors.set(f.col, message);
      this.rebuild(f.col);
    }
  }
}
