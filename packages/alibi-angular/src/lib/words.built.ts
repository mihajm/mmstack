import {
  partShown,
  type Addon,
  type Row,
  type Status,
} from '@mmstack/alibi/addon';

type Rows<U extends { kind: string }> = {
  [K in U['kind']]: Row<Extract<U, { kind: K }>>;
};

/** Why the tool does nothing for a whole invocation, under the builder. */
export type BuiltAside =
  | {
      kind: 'unplaced';
      project: string;
      missing: 'project' | 'target' | 'tsconfig';
    }
  | {
      kind: 'unplaced angular';
      project: string;
      missing: 'project' | 'target' | 'tsconfig';
    }
  | { kind: 'direct'; project: string };

/** What the builder's code says: the step before the build, its bundles, its `alibi why`. */
export type BuiltSaid =
  | { kind: 'not reached'; source: string }
  | { kind: 'bundle not seen' }
  | { kind: 'why no environment' }
  | {
      kind: 'inside moved';
      project: string;
      parts: readonly string[];
      addons?: readonly Addon[];
    }
  | {
      kind: 'step unplaced';
      project: string;
      missing: 'project' | 'target' | 'tsconfig';
    }
  | {
      kind: 'step unplaced angular';
      project: string;
      missing: 'project' | 'target' | 'tsconfig';
    }
  | { kind: 'step unknown' }
  | { kind: 'step moved' }
  | {
      kind: 'step environment';
      parts: readonly string[];
      addons?: readonly Addon[];
    }
  | { kind: 'step unresolved' }
  | { kind: 'step settings' }
  | { kind: 'step builds'; why: string }
  | { kind: 'step owed'; files: number }
  | { kind: 'step unreported'; files: number }
  | { kind: 'why untrusted'; file: string; package: string | undefined }
  | {
      kind: 'why cycle';
      files: readonly string[];
      file: string;
      line: number;
      reads: string | undefined;
      from: string | undefined;
    }
  | { kind: 'doctor builder'; project: string };

export type BuiltWords = {
  aside: Rows<BuiltAside>;
  other: Rows<BuiltSaid>;
};

const final = <A>(say: (a: A) => string): Row<A> => ({
  status: 'final',
  say,
});

/** Every sentence only the builder's code says, in one place. */
export const BUILT_WORDS: BuiltWords = {
  aside: {
    unplaced: final(
      (a) =>
        `project "${a.project}" runs under the Angular builder, and ${
          a.missing === 'project'
            ? 'no project.json or package.json holds all its spec files'
            : a.missing === 'target'
              ? 'no one target of its project.json runs the builder'
              : 'the tsconfig it is built with cannot be read'
        }`,
    ),
    'unplaced angular': final(
      (a) =>
        `project "${a.project}" runs under the Angular builder, and ${
          a.missing === 'project'
            ? 'angular.json names no such project'
            : a.missing === 'target'
              ? 'no one target of it in angular.json runs the builder'
              : 'the tsconfig it is built with cannot be read'
        }`,
    ),
    direct: final(
      (a) =>
        `project "${a.project}" runs under the Angular builder started directly, not through @mmstack/alibi-angular:unit-test, so alibi can't see the options it was given`,
    ),
  },
  other: {
    'not reached': final(
      (o) =>
        `its bundle holds ${o.source}, which alibi did not find it importing, so its record may miss a change`,
    ),
    'bundle not seen': final(
      () =>
        'alibi did not see its bundle, so it cannot tell what the bundle holds',
    ),
    'why no environment': final(
      () =>
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
    ),
    'inside moved': final(
      (o) =>
        `alibi: the environment of project "${o.project}" moved where the step before the build cannot see it${
          o.parts.length === 0
            ? ''
            : ` (${o.parts.map((n) => partShown(n, o.addons)).join(', ')})`
        }: nothing stored is used in this run`,
    ),
    'step unplaced': final(
      (o) =>
        `alibi: the step before the build cannot place project "${o.project}" (${
          o.missing === 'project'
            ? 'no project.json or package.json holds all its spec files'
            : o.missing === 'target'
              ? 'no one target of its project.json runs the builder'
              : 'the tsconfig it is built with cannot be read'
        }), so the build runs and the run decides`,
    ),
    'step unplaced angular': final(
      (o) =>
        `alibi: the step before the build cannot place project "${o.project}" (${
          o.missing === 'project'
            ? 'angular.json names no such project'
            : o.missing === 'target'
              ? 'no one target of it in angular.json runs the builder'
              : 'the tsconfig it is built with cannot be read'
        }), so the build runs and the run decides`,
    ),
    'step unknown': final(
      () =>
        'no run this step started was kept for the project yet, so nothing is decided before the build',
    ),
    'step moved': final(
      () =>
        'what the step before the build sees moved since the last run it started (an option, the environment, a version or a file), so the build runs',
    ),
    'step environment': final(
      (o) =>
        `the environment moved since the last run the step before the build started (${o.parts.map((n) => partShown(n, o.addons)).join(', ')}), so every test runs`,
    ),
    'step unresolved': final(
      () =>
        'some import of its files has no kept answer of how it resolves (a package it did not import before, or one the kept answers no longer cover), and only the build can answer it, so the build runs and the run decides',
    ),
    'step settings': final(
      () =>
        'the alibi settings file changed since the last run, so the build runs',
    ),
    'step builds': final((o) => `alibi: the build runs: ${o.why}`),
    'step owed': final(
      (o) =>
        `alibi: the run could not report ${o.files === 1 ? 'a spec file' : `${o.files} spec files`} kept out of the build from the store, so the build runs again with every spec file`,
    ),
    'step unreported': final(
      (o) =>
        `alibi: couldn't report ${o.files === 1 ? 'a spec file' : `${o.files} spec files`} from the store, so the build runs`,
    ),
    'why untrusted': final(
      (o) =>
        `the build holds every spec file and a change to its layout runs every test: ${o.file} is ${
          o.package === undefined
            ? 'under no package.json'
            : `in the package of ${o.package}, which does not declare "sideEffects": false`
        }`,
    ),
    'why cycle': final(
      (o) =>
        `the build holds every spec file and a change to its layout runs every test: the import cycle of ${o.files.join(', ')} is entered in an order that follows the files built, and ${o.file}:${o.line} ${
          o.reads === undefined
            ? 'runs code whose reach alibi cannot tell'
            : `reads ${o.reads} from ${o.from} while its module loads`
        }`,
    ),
    'doctor builder': final(
      (o) =>
        `alibi doctor runs spec files in vitest, which project "${o.project}" only has inside its build; it cannot examine them`,
    ),
  },
};

const say = <S extends { kind: string }>(rows: Rows<S>, s: S): string =>
  (rows[s.kind as S['kind']] as Row<S>).say(s);

/** A step-aside reason of the builder's. */
export const builtAside = (a: BuiltAside) => say(BUILT_WORDS.aside, a);

/** A sentence of the builder's `other` area. */
export const builtWords = (o: BuiltSaid) => say(BUILT_WORDS.other, o);

/** Every row of the builder's table with its status, for a listing. */
export function builtRows(): {
  area: keyof BuiltWords;
  kind: string;
  status: Status;
}[] {
  return (Object.keys(BUILT_WORDS) as (keyof BuiltWords)[]).flatMap((area) =>
    Object.entries(BUILT_WORDS[area] as Record<string, Row<never>>).map(
      ([kind, row]) => ({ area, kind, status: row.status }),
    ),
  );
}
