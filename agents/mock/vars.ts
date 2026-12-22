/** The variables of the mock agent: a fixed set, and some variables that change each time "user code" runs. */
import type { Path, PathElem, VarInfo, VarKind } from '../../protocol/types.ts';
import { cellText, columnInfos, sfTable, standardTable, type MockTableSpec } from './table.ts';

export interface MockNode {
  name: string;
  elem: PathElem;
  type_name: string;
  kind: VarKind;
  summary: string;
  shape?: number[];
  size_bytes?: number;
  size_is_lower_bound?: boolean;
  /** The text for get_value_preview. The default is the summary. */
  preview?: string;
  children?: () => MockNode[];
  table?: MockTableSpec;
  /** A lazy query: its full result. `slow`: only the full query gives its row count. */
  lazy?: { table: MockTableSpec; slow: boolean };
}

const fmt = (n: number) => n.toLocaleString('en-US');

function tableNode(name: string, t: MockTableSpec): MockNode {
  const cols = columnInfos(t);
  return {
    name,
    elem: { name },
    type_name: 'DataFrame',
    kind: 'table',
    summary: `${fmt(t.nrows)} × ${cols.length} DataFrame`,
    shape: [t.nrows, cols.length],
    size_bytes: t.nrows * cols.length * 8,
    size_is_lower_bound: true,
    table: t,
    children: () => cols.map((c, j) => ({
      name: c.name,
      elem: { key: c.name },
      type_name: c.type_name,
      kind: 'array' as const,
      summary: `${c.type_name}[${fmt(t.nrows)}] ${[0, 1, 2].map((r) => cellText(t, r, j)).join(', ')}, …`.slice(0, 200),
      shape: [t.nrows],
    })),
  };
}

const leaf = (name: string, elem: PathElem, type_name: string, kind: VarKind, summary: string): MockNode => ({ name, elem, type_name, kind, summary });

/** The state that `run` changes. */
export class MockVars {
  generation = 0;
  execCount = 0;
  n = 42;
  big: MockNode;
  private readonly fixed: MockNode[];

  constructor(bigRows: number, bigCols: number) {
    this.big = tableNode('big', standardTable(bigRows, bigCols));
    const small = standardTable(1000, 3, 7);
    small.names = ['id', 'value', 'word'];
    small.kinds = ['id', 'f64', 'str_lo'];
    const vector: MockTableSpec = { nrows: 1_000_000, kinds: ['f64'], names: ['v'], seed: 11 };
    this.fixed = [
      this.big,
      tableNode('small', small),
      tableNode('sf', sfTable()),
      leaf('x', { name: 'x' }, 'float', 'scalar', '3.14159'),
      leaf('s', { name: 's' }, 'str', 'string', "'hello, VarPane'"),
      { ...leaf('flags', { name: 'flags' }, 'ndarray[bool]', 'array', 'bool[10] True, False, True, …'), shape: [10], size_bytes: 10 },
      {
        ...leaf('v', { name: 'v' }, 'ndarray[float64]', 'array', 'float64[1,000,000] 0.12, 0.88, …'),
        shape: [1_000_000], size_bytes: 8_000_000, table: vector,
      },
      {
        ...leaf('cfg', { name: 'cfg' }, 'dict', 'collection', "{'alpha': 1, 2: 'two', True: None, ('a', 1): [1, 2, 3]}"),
        shape: [4],
        children: () => [
          leaf("'alpha'", { key: 'alpha' }, 'int', 'scalar', '1'),
          leaf('2', { key: 2 }, 'str', 'string', "'two'"),
          leaf('True', { key: true }, 'NoneType', 'scalar', 'None'),
          {
            ...leaf("('a', 1)", { entry: 3 }, 'list', 'collection', '[1, 2, 3]'),
            shape: [3],
            children: () => [1, 2, 3].map((v, i) => leaf(`[${i}]`, { index: i }, 'int', 'scalar', String(v))),
          },
        ],
      },
      { ...leaf('lz', { name: 'lz' }, 'LazyFrame', 'lazy', 'LazyFrame (not evaluated)'), lazy: { table: standardTable(12_004_701, 8, 13), slow: false } },
      { ...leaf('lz_slow', { name: 'lz_slow' }, 'LazyFrame', 'lazy', 'LazyFrame (not evaluated)'), lazy: { table: standardTable(5_000_000, 4, 17), slow: true } },
      leaf('f', { name: 'f' }, 'function', 'function', 'f(x, y=2)'),
    ];
  }

  /** Simulates one completed user command: n changes, and a new tmp_ variable replaces the previous one. */
  mutate(): void {
    this.n++;
    this.execCount++;
    this.generation++;
  }

  roots(): MockNode[] {
    const out = [...this.fixed, leaf('n', { name: 'n' }, 'int', 'scalar', String(this.n))];
    if (this.generation > 0) out.push(leaf(`tmp_${this.generation}`, { name: `tmp_${this.generation}` }, 'int', 'scalar', String(this.generation)));
    return out;
  }

  /** Finds the node of a path, or undefined. */
  resolve(path: Path): MockNode | undefined {
    if (!Array.isArray(path) || path.length === 0) return undefined;
    const key = (e: unknown) => JSON.stringify(e);
    let node = this.roots().find((r) => key(r.elem) === key(path[0]));
    for (const e of path.slice(1)) {
      node = node?.children?.().find((c) => key(c.elem) === key(e));
    }
    return node;
  }
}

export function toVarInfo(node: MockNode, parent: Path): VarInfo {
  const v: VarInfo = {
    name: node.name,
    path: [...parent, node.elem],
    type_name: node.type_name,
    kind: node.kind,
    summary: node.summary,
    has_children: !!node.children,
    viewable: !!node.table,
  };
  if (node.lazy) v.previewable = true;
  if (node.shape) v.shape = node.shape;
  if (node.size_bytes !== undefined) v.size_bytes = node.size_bytes;
  if (node.size_is_lower_bound) v.size_is_lower_bound = true;
  return v;
}
