/** What vitest's snapshot state counted for one test in its last try. */
export type Counts = {
  added: number;
  matched: number;
  unmatched: number;
  updated: number;
};

/** What a file's snapshot state said of keys no test checked. */
export type Unchecked = { unchecked: number; uncheckedKeys: string[] };

/**
 * One file's snapshot result as a worker sends it to the main process. A worker reads a test's counts in
 * `runner.ts`: a module the worker loads is not instrumented only when the plugin names it.
 */
export type FileResult = Unchecked & {
  filepath: string;
  added: number;
  fileDeleted: boolean;
  matched: number;
  unmatched: number;
  updated: number;
};

const KINDS = ['added', 'matched', 'unmatched', 'updated'] as const;

export function isCounts(v: unknown): v is Counts {
  return (
    typeof v === 'object' &&
    v !== null &&
    KINDS.every((k) => typeof (v as Record<string, unknown>)[k] === 'number')
  );
}

/** What a run now gives for counts a run before it gave: what was written then matches now. */
export function asNow(c: Counts): Counts {
  return {
    added: 0,
    matched: c.added + c.matched + c.updated,
    unmatched: c.unmatched,
    updated: 0,
  };
}

/** A file not run, as a plain run's result for it reads from what its tests counted when they ran. */
export function fileResult(
  filepath: string,
  tests: readonly Counts[],
  unchecked: Unchecked | undefined,
): FileResult {
  const out: FileResult = {
    filepath,
    added: 0,
    fileDeleted: false,
    matched: 0,
    unmatched: 0,
    updated: 0,
    unchecked: unchecked?.unchecked ?? 0,
    uncheckedKeys: [...(unchecked?.uncheckedKeys ?? [])],
  };
  for (const t of tests.map(asNow)) {
    out.matched += t.matched;
    out.unmatched += t.unmatched;
  }
  return out;
}

type Node = { type?: unknown; result?: unknown; tasks?: unknown[] } & Record<
  string,
  unknown
>;

/**
 * A file the run reports from the store, as a plain run's snapshot result for it: what each test reported again
 * counted when it ran, and the keys no test checked then. A test a name filter left out has no result and counts
 * nothing.
 */
export function storedResult(
  file: Node,
  filepath: string,
  field: string,
  uncheckedField: string,
): FileResult {
  const tests: Counts[] = [];
  const walk = (n: Node) => {
    for (const t of (n.tasks ?? []) as Node[]) {
      if (t.type === 'suite') walk(t);
      else if (t.result !== undefined && isCounts(t[field]))
        tests.push(t[field]);
    }
  };
  walk(file);
  const u = file[uncheckedField] as Unchecked | undefined;
  return fileResult(filepath, tests, u);
}

type Manager = { add?: (r: FileResult) => void };

/**
 * The snapshot summary of an instance, as a plain run would sum it: a file whose report waits for a verdict adds
 * its result once the verdict is in (its own, or that of the full run that replaced it), and a file reported
 * from the store adds what its tests counted when they ran.
 */
export class Totals {
  private add: ((r: FileResult) => void) | undefined;
  /** Every file result this instance's workers sent in this run, by file. */
  readonly files = new Map<string, FileResult>();
  private readonly held = new Map<
    string,
    { settled: boolean; replaced: boolean; own?: FileResult }
  >();

  constructor(private readonly vitest: { snapshot?: unknown }) {}

  install() {
    this.held.clear();
    this.files.clear();
    if (this.add !== undefined) return;
    const m = this.vitest.snapshot as Manager | undefined;
    if (typeof m?.add !== 'function') return;
    const add = m.add.bind(m);
    this.add = add;
    m.add = (r) => {
      this.files.set(r.filepath, r);
      const h = this.held.get(r.filepath);
      if (h === undefined || (h.settled && !h.replaced)) add(r);
      else if (!h.settled) h.own = r;
    };
  }

  hold(file: string) {
    if (this.add !== undefined)
      this.held.set(file, { settled: false, replaced: false });
  }

  /** The verdict on a held file: its own result goes out, or, `replaced`, the full run's `by`. Once. */
  settle(file: string, replaced: boolean, by?: FileResult) {
    const h = this.held.get(file);
    if (h === undefined || h.settled) return;
    h.settled = true;
    h.replaced = replaced;
    const out = replaced ? by : h.own;
    if (out !== undefined) this.add?.(out);
  }

  /** A file reported from the store, from its rebuilt tree. */
  injected(
    file: Node,
    filepath: string,
    field: string,
    uncheckedField: string,
  ) {
    this.add?.(storedResult(file, filepath, field, uncheckedField));
  }
}
