import type { SpecDecision } from './decision';

/** A test as the runner knows it at collection; `line` and `column` are 0 when vitest reported no location. */
export type Seen = {
  path: string[];
  line: number;
  column: number;
  skipped: boolean;
};

export type Named = {
  /** The name the cache gives the test: the reported name, numbered among equals. */
  id: string;
  /** The registration the test is tied to by its location, when its location is a place of the decision. */
  cb?: string;
};

export type Why =
  | 'not tied'
  | 'not in the decision'
  | 'registration moved'
  | 'the main process runs it'
  | 'nothing to replay'
  | 'runs together with one that runs';

export type Picked = {
  names: Named[];
  /** Why each test that runs runs, by its index among the collected tests. */
  run: Map<number, Why>;
  /** What to report for each test that does not run, by its index. */
  replay: Map<number, Record<string, unknown>>;
};

export const placeKey = (line: number, column: number) => `${line}:${column}`;

/** The cache's names at collection: the recording's rule, which ties a test by its location alone. */
export function names(
  tests: readonly Seen[],
  places: Readonly<Record<string, string>>,
): Named[] {
  const seen = new Map<string, number>();
  return tests.map((t) => {
    const cb = t.line === 0 ? undefined : places[placeKey(t.line, t.column)];
    const name = t.path.join(' > ');
    const counted = `${cb !== undefined ? '#' : '~'}${name}`;
    const n = seen.get(counted) ?? 0;
    seen.set(counted, n + 1);
    const id =
      cb !== undefined ? (n === 0 ? name : `${name}#${n}`) : `${name}~${n}`;
    return cb === undefined ? { id } : { id, cb };
  });
}

/**
 * Which collected tests run and which are reported from the decision. `together` holds the sets the runner
 * runs interleaved, as indices among `tests`.
 */
export function pick(
  decision: SpecDecision,
  tests: readonly Seen[],
  together: readonly (readonly number[])[],
): Picked {
  const named = names(tests, decision.places);
  const why = (t: Seen, at: number): Why | undefined => {
    const { id, cb } = named[at]!;
    if (cb === undefined) return 'not tied';
    const have = Object.hasOwn(decision.tests, id)
      ? decision.tests[id]
      : undefined;
    if (have === undefined) return 'not in the decision';
    if (have.cb !== cb) return 'registration moved';
    if (have.run === true) return 'the main process runs it';
    if (!t.skipped && have.replay === undefined) return 'nothing to replay';
    return undefined;
  };
  const run = new Map<number, Why>();
  tests.forEach((t, at) => {
    const w = why(t, at);
    if (w !== undefined) run.set(at, w);
  });
  const picked = new Set(run.keys());
  for (const set of together)
    if (set.some((at) => picked.has(at)))
      for (const at of set)
        if (!run.has(at)) run.set(at, 'runs together with one that runs');
  const replay = new Map<number, Record<string, unknown>>();
  tests.forEach((t, at) => {
    if (run.has(at) || t.skipped) return;
    const node = decision.tests[named[at]!.id]?.replay;
    if (node !== undefined) replay.set(at, node);
  });
  return { names: named, run, replay };
}
