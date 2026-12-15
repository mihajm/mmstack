import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Addon } from './addon';
import { SUITES_CHANGED } from './record';
import type { Preview, Previewed } from './run';
import {
  fileLines,
  notReusable,
  otherWords,
  testLines,
  unitShown,
} from './words';

/** Where a command's lines go. */
export type Io = { out(line: string): void; err(line: string): void };

export const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

export const reason = (says: string) =>
  otherWords({ kind: 'why reason', says });

/**
 * A place a record names by a path from some folder above the spec file and an offset into the file's text,
 * as `<path from cwd>:<line>`; as given when no such file is found.
 */
const placeFrom =
  (moduleId: string, cwd: string) =>
  (path: string, offset: number | undefined): string => {
    for (let dir = dirname(moduleId); ; dir = dirname(dir)) {
      const abs = join(dir, path);
      let text: string | undefined;
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        text = undefined;
      }
      if (text !== undefined) {
        const shown = relative(cwd, abs);
        return offset === undefined
          ? shown
          : `${shown}:${text.slice(0, offset).split('\n').length}`;
      }
      if (dirname(dir) === dir)
        return offset === undefined ? path : `${path} at offset ${offset}`;
    }
  };

/** What `alibi why` prints for one spec file; `addons` word the parts of theirs that changed. */
function fileText(
  f: Previewed,
  name: string,
  cwd: string,
  addons: readonly Addon[],
): string[] {
  if (f.shares)
    return [
      otherWords({ kind: 'why whole', file: name }),
      reason(otherWords({ kind: 'shared worker' })),
    ];
  if (f.skipped !== undefined)
    return [otherWords({ kind: 'why whole', file: name }), reason(f.skipped)];
  const plan = f.plan;
  if (plan === undefined)
    return [otherWords({ kind: 'why undecided', file: name })];
  const order = f.entry?.record.order ?? [];
  if (plan.run === 'cached')
    return [
      otherWords({
        kind: 'why cached',
        file: name,
        cached: Object.keys(f.entry?.record.tests ?? {}).length,
      }),
    ];
  const d = plan.why;
  if (f.noOutput)
    return [
      otherWords({ kind: 'why whole', file: name }),
      reason(otherWords({ kind: 'why no output' })),
    ];
  if ('file' in d)
    return [
      otherWords({ kind: 'why whole', file: name }),
      ...fileLines(d, f.env, addons).map(reason),
    ];
  const rec = f.entry?.record;
  const place = placeFrom(f.moduleId, cwd);
  const tests = testLines(d, order, unitShown, false, (id) =>
    rec === undefined
      ? undefined
      : notReusable(rec, id, place, f.failuresOff === true),
  ).map(reason);
  if (plan.run === 'full')
    return [
      otherWords({ kind: 'why whole', file: name }),
      reason(otherWords({ kind: 'why no part' })),
      ...tests,
    ];
  const gone = new Set(d.gone);
  const recorded = Object.keys(f.entry?.record.tests ?? {}).filter(
    (id) => !gone.has(id),
  );
  const run = recorded.filter((id) => Object.hasOwn(d.reasons, id)).length;
  const fresh = d.fresh.filter((cb) => cb !== SUITES_CHANGED).length;
  return [
    otherWords({
      kind: 'why part',
      file: name,
      run: run + fresh,
      cached: recorded.length - run,
    }),
    ...tests,
  ];
}

/** The lines of `alibi why` for what the deciding step answered, files in path order; `addonsOf` a project's addons. */
export function whyText(
  got: Preview,
  cwd: string,
  addonsOf: (project: string) => readonly Addon[] = () => [],
): string[] {
  const named = got.files.map((f) => ({
    f,
    name: `${f.project === '' ? '' : `|${f.project}| `}${relative(cwd, f.moduleId)}`,
  }));
  named.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return [
    ...named.flatMap(({ f, name }) =>
      got.aside === undefined
        ? fileText(f, name, cwd, addonsOf(f.project))
        : [otherWords({ kind: 'why whole', file: name })],
    ),
    ...(got.uncovered ?? []),
  ];
}
