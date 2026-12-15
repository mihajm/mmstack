import type { Addon } from './addon';
import type { Guard, Tripped } from './decide';
import { CACHED_NOTE } from './decision';
import { fsParts } from './recording';
import { FAILED_WORDS } from './report';
import {
  SUITES_CHANGED,
  type Decision,
  type FileReason,
  type Reason,
  type Result,
  type SpecRecord,
  type WholeFile,
} from './record';

export { CACHED_NOTE } from './decision';
export { FAILED_WORDS, SUMMARY_WORDS, summaryLine } from './report';

/** `final`: final words, pinned character for character. `proposed`: words not final yet. */
export type Status = 'final' | 'proposed';

export type Row<A> = { status: Status; say: (a: A) => string };

type Rows<U extends { kind: string }> = {
  [K in U['kind']]: Row<Extract<U, { kind: K }>>;
};

/** What a line of `alibi why` can say about one test. */
export type TestSaid =
  | Exclude<Reason, { kind: 'whole file' }>
  | { kind: 'whole file'; test: string }
  | { kind: 'whole file, no test' }
  | { kind: 'shares, all removed'; with: string[] }
  | { kind: 'new' }
  | { kind: 'gone' }
  | { kind: 'cached' }
  | { kind: 'may also run' }
  | { kind: 'suites changed' }
  | NotReusable;

/** Why a test's last result cannot be reused, as far as its record tells. */
export type NotReusable =
  | { kind: 'not reusable: flaky' }
  | { kind: 'not reusable: lost'; where: string }
  | { kind: 'not reusable: unnamed' }
  | { kind: 'not reusable: unseen'; via: string }
  | { kind: 'not reusable: written'; path: string }
  | { kind: 'not reusable: threw'; error: string }
  | { kind: 'not reusable: failures off' }
  | { kind: 'not reusable: unconfirmed' };

/** What a line of `alibi why` can say about a file that runs as a whole. */
export type FileSaid =
  | Exclude<FileReason, { kind: 'environment' }>
  | {
      kind: 'environment';
      parts?: readonly string[];
      addons?: readonly Addon[];
    };

/** A named part of the environment key, as `envKey` names it. */
export type EnvPart =
  | { kind: 'alibi' }
  | { kind: 'format' }
  | { kind: 'vitest' }
  | { kind: 'vite' }
  | { kind: 'node' }
  | { kind: 'pipeline' }
  | { kind: 'tool' }
  | { kind: 'config'; key: string }
  | { kind: 'defines' }
  | { kind: 'pool' }
  | { kind: 'isolate' }
  | { kind: 'config file'; path: string }
  | { kind: 'config import'; path: string }
  | { kind: 'file'; path: string }
  | { kind: 'unreadable'; path: string }
  | { kind: 'extends'; path: string }
  | { kind: 'unreadable extends'; path: string }
  | { kind: 'global setup'; path: string }
  | { kind: 'extra'; path: string }
  | { kind: 'addon'; addon: string; name: string; said?: string }
  | {
      kind: 'addon file';
      addon: string;
      name: string;
      path: string;
      said?: string;
    }
  | { kind: 'other'; name: string };

/** Why the tool does nothing for a whole invocation. */
export type Aside =
  | { kind: 'update' }
  | { kind: 'changed' }
  | { kind: 'coverage' }
  | { kind: 'watch' }
  | { kind: 'typecheck'; project: string }
  | { kind: 'browser'; project: string }
  | { kind: 'internals'; name: string; for: string }
  | { kind: 'lines' }
  | { kind: 'ids' }
  | { kind: 'names' }
  | { kind: 'tags' }
  | { kind: 'vm'; project: string }
  | { kind: 'deprecation' }
  | { kind: 'optimizer'; project: string }
  | { kind: 'module runner'; project: string }
  | { kind: 'resolver' }
  | { kind: 'blind'; missed: readonly string[] }
  | {
      kind: 'claimed twice';
      project: string;
      addons: readonly [string, string];
    }
  | { kind: 'unseen edges'; project: string; addon: string; other: string }
  | { kind: 'built first' }
  | { kind: 'unmarked'; project: string; module: string };

/** A fact of a test or a file that is not a unit of code. */
export type UnitSaid =
  | { kind: 'code'; unit: string }
  | { kind: 'file read'; path: string }
  | { kind: 'twins' }
  | { kind: 'neighbors' }
  | { kind: 'position' }
  | { kind: 'sequence' };

export type OtherSaid =
  | { kind: 'line'; test: string; says: string }
  | { kind: 'aside'; why: string }
  | { kind: 'project aside'; project: string; why: string }
  | { kind: 'uncovered'; unit: string }
  | { kind: 'shared worker' }
  | { kind: 'flaky'; test: string }
  | { kind: 'shadow mismatch'; test: string }
  | { kind: 'shadow depends'; test: string }
  | { kind: 'verified'; runs: number }
  | { kind: 'cached failure' }
  | { kind: 'cached note' }
  | { kind: 'glob covers all'; key: string; glob: string }
  | { kind: 'said'; says: string }
  | { kind: 'coarse'; cases: readonly string[] }
  | { kind: 'unknown members'; members: readonly string[] }
  | { kind: 'not built'; setting: string }
  | {
      kind: 'tripped';
      file: string;
      guard: string;
      about: readonly string[];
      why?: string;
      reported: boolean;
    }
  | { kind: 'not held' }
  | { kind: 'no report' }
  | { kind: 'unknown event'; event: string }
  | { kind: 'unrecorded'; file: string; why: string }
  | { kind: 'unmarked'; project: string; module: string }
  | { kind: 'alarm' }
  | { kind: 'cache off' }
  | { kind: 'cleared'; dir: string }
  | { kind: 'no store'; dir: string }
  | { kind: 'no plugin' }
  | { kind: 'no config runs'; file: string }
  | { kind: 'addon failed'; addon: string; message: string }
  | { kind: 'why whole'; file: string }
  | { kind: 'why part'; file: string; run: number; cached: number }
  | { kind: 'why cached'; file: string; cached: number }
  | { kind: 'why undecided'; file: string }
  | { kind: 'why no part' }
  | { kind: 'why reason'; says: string }
  | { kind: 'plugin options'; project: string }
  | { kind: 'step ran'; phase: string; name: string }
  | { kind: 'step skipped'; phase: string; name: string }
  | { kind: 'step failed'; phase: string; name: string; message: string }
  | { kind: 'why no output' }
  | DoctorSaid;

/** What `alibi doctor` says; `a` and `b` are the two results compared. */
export type DoctorSaid =
  | { kind: 'doctor usage' }
  | { kind: 'doctor missing'; path: string }
  | { kind: 'doctor not spec'; path: string }
  | { kind: 'doctor no record'; file: string }
  | { kind: 'doctor errored'; file: string }
  | { kind: 'doctor two results'; test: string; a?: Result; b?: Result }
  | { kind: 'doctor two records'; test: string; kinds: readonly string[] }
  | { kind: 'doctor two same'; file: string }
  | { kind: 'doctor errored again'; file: string; run: string }
  | { kind: 'doctor alone'; tests: string; a?: Result; b?: Result }
  | { kind: 'doctor alone same'; file: string; parts: number }
  | {
      kind: 'doctor shuffled';
      test: string;
      seed: number;
      a?: Result;
      b?: Result;
    }
  | { kind: 'doctor shuffled same'; file: string; seed: number }
  | { kind: 'doctor seed again'; file: string; seed: number }
  | { kind: 'doctor reachable'; file: string; module: string }
  | { kind: 'doctor outside'; file: string; path: string }
  | { kind: 'doctor whole'; file: string; why: string }
  | {
      kind: 'doctor rebuilt';
      file: string;
      tests: number;
      flaky: number;
      pinned: boolean;
    }
  | { kind: 'doctor whole settings' }
  | { kind: 'doctor whole pinned' }
  | { kind: 'doctor whole shuffled' }
  | { kind: 'doctor whole opaque' }
  | { kind: 'doctor whole hooks overlap' }
  | { kind: 'doctor whole unplaced' }
  | { kind: 'doctor whole shared' }
  | { kind: 'doctor cleared'; test: string };

export type Words = {
  test: Rows<TestSaid>;
  file: Rows<FileSaid>;
  guard: { [G in Guard]: Row<Tripped> };
  environment: Rows<EnvPart>;
  aside: Rows<Aside>;
  unit: Rows<UnitSaid>;
  other: Rows<OtherSaid>;
};

const final = <A>(say: (a: A) => string): Row<A> => ({
  status: 'final',
  say,
});

const about = (t: Tripped) =>
  t.about.length > 0 ? `: ${t.about.join(', ')}` : '';

const shown = (r: Result | undefined) =>
  r === undefined
    ? 'no result'
    : r.state === 'pass'
      ? 'passed'
      : r.state === 'skip'
        ? 'skipped'
        : 'failed';

/** Every sentence the tool says about a reason, in one place. */
export const WORDS: Words = {
  test: {
    changed: final((r) => `changed: ${unitShown(r.unit)}`),
    new: final(() => 'new'),
    shares: final((r) => `shares state with "${r.with[0] ?? ''}", which runs`),
    'not reusable': final(
      () => 'last result cannot be reused (it threw, timed out, or is flaky)',
    ),
    marked: final(() => 'always runs (marked)'),
    'whole file': final(
      (r) => `whole file: "${r.test}" depends on other tests in this file`,
    ),
    'may also run': final(
      () => 'may also run: shares state with a test that runs',
    ),
    order: final(() => 'the order of the tests it shares state with changed'),
    'whole file, no test': final(
      () => 'whole file: the tests of this file depend on each other',
    ),
    'shares, all removed': final(
      (r) => `shares state with "${r.with[0] ?? ''}", which was removed`,
    ),
    shuffled: final(() => 'its suite runs its tests in a shuffled order'),
    gone: final(() => 'no longer in the file'),
    cached: final(() => CACHED_NOTE),
    'suites changed': final(() => 'the suites of the file changed'),
    'not reusable: flaky': final(
      () =>
        'last result cannot be reused: it is flaky (it gave another result on the same inputs)',
    ),
    'not reusable: lost': final(
      (r) =>
        `last result cannot be reused: its last run held code alibi could not place (${r.where})`,
    ),
    'not reusable: unnamed': final(
      () =>
        'last result cannot be reused: it ran a dynamic import whose specifier alibi cannot name',
    ),
    'not reusable: unseen': final(
      (r) =>
        `last result cannot be reused: it called ${r.via}, which alibi cannot see into on this node`,
    ),
    'not reusable: written': final(
      (r) =>
        `last result cannot be reused: it read ${r.path}, which its own run wrote`,
    ),
    'not reusable: threw': final(
      (r) => `last result cannot be reused: it threw (${r.error})`,
    ),
    'not reusable: failures off': final(
      () => 'last result cannot be reused: it failed, and cacheFailures is off',
    ),
    'not reusable: unconfirmed': final(
      () =>
        'last result cannot be reused: it failed, and a failure is reused only once a second run gave the same failure',
    ),
  },
  file: {
    statement: final((r) => `a top-level statement of ${r.module} changed`),
    'load order': final(() => 'load order changed'),
    marked: final(() => 'always runs (marked)'),
    changed: final((r) => `changed: ${unitShown(r.unit)}`),
    'no record': final(() => 'no record yet'),
    'not reusable': final(() => 'last run held code alibi could not place'),
    elsewhere: final(
      () =>
        "it ran in another environment than the project's, so alibi does not decide for it",
    ),
    environment: final((r) =>
      r.parts === undefined || r.parts.length === 0
        ? 'the environment changed'
        : `the environment changed: ${r.parts.map((n) => partShown(n, r.addons)).join(', ')}`,
    ),
    hooks: final(() => 'the place of a suite hook changed'),
    sequence: final(() => "the order of the file's tests changed"),
    'loads a spec': final((r) => `it loads another spec file, ${r.spec}`),
    unfollowed: final(
      () => 'it loads code through a mock or a glob alibi cannot follow',
    ),
  },
  guard: {
    error: final((t) => `an error outside a test${about(t)}`),
    lost: final((t) => `a recorded test was not collected${about(t)}`),
    grew: final(
      (t) => `the run reached code its record does not hold${about(t)}`,
    ),
    'lost dependency': final(
      (t) => `last run held code alibi could not place${about(t)}`,
    ),
    bare: final(() => 'a suite ran with no test in it'),
    'hook appeared': final((t) => `a hook started running${about(t)}`),
    'hook vanished': final((t) => `a hook stopped running${about(t)}`),
    'whole file': final(
      (t) => `a file that runs as a whole ran in part${about(t)}`,
    ),
    group: final(
      (t) => `some tests of a group ran and some did not${about(t)}`,
    ),
  },
  environment: {
    alibi: final(() => 'the alibi version'),
    format: final(() => 'the store format'),
    vitest: final(() => 'the vitest version'),
    vite: final(() => 'the vite version'),
    node: final(() => 'the node version'),
    pipeline: final(() => 'the transform pipeline'),
    tool: final(() => "the tool's own files"),
    config: final((p) => `the test setting ${p.key}`),
    defines: final(() => 'the defines'),
    pool: final(() => 'the pool'),
    isolate: final(() => 'isolate'),
    'config file': final((p) => `the config file ${p.path}`),
    'config import': final((p) => `${p.path}, which the config imports`),
    file: final((p) => p.path),
    unreadable: final((p) => `${p.path}, which cannot be read`),
    extends: final((p) => `${p.path}, which a tsconfig extends`),
    'unreadable extends': final(
      (p) => `${p.path}, which a tsconfig extends and which cannot be read`,
    ),
    'global setup': final((p) => `the global setup ${p.path}`),
    extra: final((p) => p.path),
    addon: final((p) => p.said ?? p.name),
    'addon file': final((p) => p.said ?? p.name),
    other: final((p) => p.name),
  },
  aside: {
    update: final(() => 'snapshots are updated'),
    changed: final(() => '--changed is not supported yet'),
    coverage: final(() => 'coverage is on'),
    watch: final(() => 'watch mode is not supported yet'),
    typecheck: final(() => 'it typechecks'),
    browser: final(() => 'it runs in a browser'),
    internals: final(
      (a) => `this vitest has no ${a.name}, which alibi needs to ${a.for}`,
    ),
    lines: final(() => 'tests are chosen by line'),
    ids: final(() => 'tests are chosen by id'),
    names: final(() => 'tests are chosen by full name'),
    tags: final(() => 'tests are chosen by tag'),
    vm: final(() => 'it runs in a vm pool'),
    deprecation: final(
      () =>
        'node runs with --pending-deprecation or --throw-deprecation, under which the way alibi sees disk reads warns',
    ),
    optimizer: final(() => 'it pre-bundles its dependencies'),
    'module runner': final(() => "it runs without vite's module runner"),
    resolver: final(
      () => 'this vitest does not show how it resolves an import',
    ),
    blind: final(
      (a) =>
        `alibi cannot see every disk read on this node (${a.missed.join('; ')})`,
    ),
    'claimed twice': final(
      (a) => `addons "${a.addons[0]}" and "${a.addons[1]}" are both tied to it`,
    ),
    'unseen edges': final(
      (a) =>
        `addon "${a.addon}" is tied to it and can't see files included by "${a.other}"`,
    ),
    'built first': final(
      () =>
        'its tests are built before vitest runs them, and no addon handles that',
    ),
    unmarked: final(
      (a) =>
        `a plugin replaces the code of ${a.module} after alibi has marked it, so alibi can't tell what its tests run`,
    ),
  },
  unit: {
    code: final((u) => u.unit),
    'file read': final((u) => u.path),
    twins: final(() => 'the order of the tests that share its name'),
    neighbors: final(() => 'the tests it runs beside'),
    position: final(() => 'its place among the suite hooks'),
    sequence: final(() => "the order of the file's tests"),
  },
  other: {
    uncovered: final(
      (o) => `you changed \`${unitShown(o.unit)}\`; no test executes it`,
    ),
    'shared worker': final(
      () =>
        'module state is shared between spec files, so nothing is cached; turn `isolate` on',
    ),
    'cached failure': final(() => FAILED_WORDS),
    line: final((o) => `"${o.test}": ${o.says}`),
    aside: final(
      (o) =>
        `alibi steps aside for this run (${o.why}): every test runs and nothing is kept.`,
    ),
    'project aside': final(
      (o) =>
        `alibi steps aside for ${o.project === '' ? 'this project' : `project "${o.project}"`} (${o.why}): its tests all run and nothing of it is kept.`,
    ),
    flaky: final(
      (o) => `"${o.test}" is flaky: it gave another result on the same inputs`,
    ),
    'shadow mismatch': final(
      (o) =>
        `"${o.test}" is flaky: reported from the cache, it gave another result when run again, so the run fails and its file runs as a whole next time`,
    ),
    'shadow depends': final(
      (o) =>
        `"${o.test}" gives another result when run without the rest of its file: the file runs as a whole from now on`,
    ),
    verified: final(
      (o) =>
        `every cached result was last verified at most ${o.runs} ${o.runs === 1 ? 'run' : 'runs'} ago`,
    ),
    'cached note': final(() => CACHED_NOTE),
    'glob covers all': final(
      (o) =>
        `alibi: the glob "${o.glob}" in "${o.key}" cannot be matched exactly, so it covers every file`,
    ),
    said: final((o) => `alibi: ${o.says}`),
    'not built': final((o) => `${o.setting} is not built yet and is ignored`),
    tripped: final(
      (o) =>
        `alibi: ${o.file} ran in part and a guard tripped (${o.guard}${o.about.length > 0 ? `: ${o.about.join(', ')}` : ''})` +
        (o.why === undefined
          ? '. '
          : `, and it could not run again in full: ${o.why}. `) +
        (o.reported
          ? 'It is reported as failed, none of its tests as run, '
          : 'What was reported for it may differ from a full run, so the run fails, ') +
        'and nothing is kept for the file: the next run runs it in full.',
    ),
    'not held': final(() => 'its report had already gone out'),
    'no report': final(() => 'that run reported no file with the same id'),
    'unknown event': final(
      (o) =>
        `alibi does not know the reporter event ${o.event}: it is passed on as it comes, also for a file that runs again in full.`,
    ),
    unrecorded: final((o) => `alibi: nothing is kept for ${o.file}: ${o.why}`),
    coarse: final(
      (o) =>
        `alibi sees ${o.cases.join(', ')} only as a call on this node: no result of a test that uses ${o.cases.length === 1 ? 'it' : 'them'} is kept.`,
    ),
    'unknown members': final(
      (o) =>
        `alibi does not know ${o.members.map((m) => `binding.${m}`).join(', ')} of this node: no result of a test that calls ${o.members.length === 1 ? 'it' : 'them'} is kept.`,
    ),
    unmarked: final(
      (o) =>
        `alibi: nothing is kept for project "${o.project}": a plugin replaces the code of ${o.module} after alibi has marked it`,
    ),
    alarm: final(
      () =>
        'alibi: a worker carried modules from one spec file to the next although isolate is on. Nothing of this run is kept, the run fails, and the next run runs every test with the cache off.',
    ),
    'cache off': final(
      () =>
        'alibi runs every test this time: the last run saw a worker carry modules from one spec file to the next. The cache is on again after a run that does not.',
    ),
    cleared: final((o) => `alibi: emptied the store at ${o.dir}`),
    'no store': final((o) => `alibi: there is no store at ${o.dir}`),
    'no plugin': final(
      () => 'alibi: no project of this vitest config uses the alibi plugin',
    ),
    'no config runs': final(
      (o) =>
        `alibi: no vitest config here runs ${o.file}. If a build tool runs its tests, add its addon to alibi.config.ts`,
    ),
    'addon failed': final(
      (o) => `alibi: addon "${o.addon}" failed: ${o.message}`,
    ),
    'why whole': final((o) => `${o.file}: every test runs`),
    'why part': final((o) => `${o.file}: ${o.run} to run, ${o.cached} cached`),
    'why cached': final((o) => `${o.file}: nothing to run, ${o.cached} cached`),
    'why undecided': final(
      (o) => `${o.file}: every test runs, alibi does not decide for it`,
    ),
    'why no part': final(
      () =>
        'this project runs a file in part only in the forks pool with isolate on and no bail',
    ),
    'why reason': final((o) => `  ${o.says}`),
    'plugin options': final(
      (o) => `the plugin options of project "${o.project}"`,
    ),
    'step ran': final((o) => `alibi: ${o.phase} "${o.name}" ran`),
    'step skipped': final(
      (o) =>
        `alibi: ${o.phase} "${o.name}" skipped: nothing structural changed since it last passed`,
    ),
    'step failed': final(
      (o) =>
        `alibi: ${o.phase} "${o.name}" failed, so the run fails: ${o.message}`,
    ),
    'why no output': final(
      () => 'its record holds no console output, and testOutput is on',
    ),
    'doctor usage': final(
      () =>
        'usage: alibi why [files...] | alibi doctor <spec file> [--seed <n>] | alibi clear',
    ),
    'doctor missing': final((o) => `alibi: ${o.path} does not exist`),
    'doctor not spec': final(
      (o) => `alibi: ${o.path} is not a spec file of a project that uses alibi`,
    ),
    'doctor no record': final(
      (o) => `alibi: the run of ${o.file} left no record`,
    ),
    'doctor errored': final(
      (o) =>
        `${o.file}: its run raised an error outside its tests, so it keeps no record and nothing more is examined`,
    ),
    'doctor two results': final(
      (o) =>
        `${o.test}: two full runs, two results (${shown(o.a)}, then ${shown(o.b)}): marked flaky`,
    ),
    'doctor two records': final(
      (o) => `${o.test}: two full runs, two recordings: ${o.kinds.join('; ')}`,
    ),
    'doctor two same': final(
      (o) =>
        `${o.file}: two full runs gave the same results and the same recordings`,
    ),
    'doctor errored again': final(
      (o) => `${o.file}: the ${o.run} raised an error outside its tests`,
    ),
    'doctor alone': final(
      (o) =>
        `${o.tests}: does not give its result when run alone with its group (${shown(o.a)} in the file, ${shown(o.b)} alone): the file is pinned to whole-file mode`,
    ),
    'doctor alone same': final(
      (o) =>
        `${o.file}: every test gave its full-run result alone with its group (${o.parts} runs)`,
    ),
    'doctor shuffled': final(
      (o) =>
        `${o.test}: another result in vitest's shuffled order, seed ${o.seed} (${shown(o.a)} in file order, ${shown(o.b)} shuffled)`,
    ),
    'doctor shuffled same': final(
      (o) =>
        `${o.file}: a run in vitest's shuffled order, seed ${o.seed}, gave the file-order results`,
    ),
    'doctor seed again': final(
      (o) =>
        `  to run that order again: alibi doctor ${o.file} --seed ${o.seed}`,
    ),
    'doctor reachable': final(
      (o) =>
        `${o.file}: ${o.module} could reach vitest's mocker in a way alibi does not follow`,
    ),
    'doctor outside': final(
      (o) =>
        `${o.file}: read ${o.path}, outside the workspace, which alibi does not watch`,
    ),
    'doctor whole': final((o) => `${o.file}: runs as a whole: ${o.why}`),
    'doctor rebuilt': final(
      (o) =>
        `${o.file}: record rebuilt, ${o.tests} tests` +
        (o.flaky > 0 ? `, ${o.flaky} flaky` : '') +
        (o.pinned ? ', pinned to whole-file mode' : ''),
    ),
    'doctor whole settings': final(() => 'the wholeFile setting matches it'),
    'doctor whole pinned': final(
      () => 'a test does not give its result alone with its group',
    ),
    'doctor whole shuffled': final(
      () => "a test gives another result in vitest's shuffled order",
    ),
    'doctor whole opaque': final(
      () =>
        'a suite no describe registration accounts for, or two suites with one name',
    ),
    'doctor whole hooks overlap': final(
      () =>
        'its hook phases overlapped, so what each touched is not told apart',
    ),
    'doctor whole unplaced': final(
      () => 'a suite hook ran where none of its tests could be placed',
    ),
    'doctor whole shared': final(
      () => 'its tests share state in a way alibi does not split into groups',
    ),
    'doctor cleared': final(
      (o) =>
        `"${o.test}" was marked flaky and gave one result in every run here: the mark is cleared`,
    ),
  },
};

const say = <S extends { kind: string }>(rows: Rows<S>, s: S): string =>
  (rows[s.kind as S['kind']] as Row<S>).say(s);

const NAMED_FACTS = new Set(['twins', 'neighbors', 'position', 'sequence']);

/** A fact key of a reason as a unit the words can name. */
export function unitOf(key: string): UnitSaid {
  if (NAMED_FACTS.has(key))
    return { kind: key as 'twins' | 'neighbors' | 'position' | 'sequence' };
  if (key.startsWith('fs:')) {
    const rest = key.slice(3);
    return { kind: 'file read', path: fsParts(rest)?.path ?? rest };
  }
  const at = key.search(/^[a-z]+:/) === 0 ? key.indexOf(':') : -1;
  return { kind: 'code', unit: at < 0 ? key : key.slice(at + 1) };
}

export const unitShown = (key: string) => say(WORDS.unit, unitOf(key));

const PATH_PARTS: readonly Exclude<
  Extract<EnvPart, { path: string }>['kind'],
  'addon file'
>[] = [
  'unreadable extends',
  'config file',
  'config import',
  'global setup',
  'unreadable',
  'extends',
  'extra',
  'file',
];

const PLAIN_PARTS = new Set<string>([
  'alibi',
  'format',
  'vitest',
  'vite',
  'node',
  'pipeline',
  'tool',
  'defines',
  'pool',
  'isolate',
]);

const ADDON_PART = /^addon ([a-z0-9-]+)(?:: .*| file (.*))?$/s;

/**
 * A part's name as `envKey` gives it, read back as data. A part of an add-on is worded by the add-on of that name
 * in `addons`, which is handed what follows `addon <name>` in the part's name.
 */
export function envPart(name: string, addons: readonly Addon[] = []): EnvPart {
  const a = ADDON_PART.exec(name);
  if (a !== null) {
    const addon = a[1]!;
    const said = addons
      .find((x) => x.name === addon)
      ?.part?.(name.slice(`addon ${addon}`.length));
    const base = { addon, name, ...(said === undefined ? {} : { said }) };
    return a[2] === undefined
      ? { kind: 'addon', ...base }
      : { kind: 'addon file', ...base, path: a[2] };
  }
  if (PLAIN_PARTS.has(name)) return { kind: name } as EnvPart;
  if (name.startsWith('config.'))
    return { kind: 'config', key: name.slice('config.'.length) };
  for (const kind of PATH_PARTS)
    if (name.startsWith(`${kind} `))
      return { kind, path: name.slice(kind.length + 1) };
  return { kind: 'other', name };
}

export const partShown = (name: string, addons?: readonly Addon[]) =>
  say(WORDS.environment, envPart(name, addons));

export const asideWords = (a: Aside) => say(WORDS.aside, a);

/** The line the run prints when it steps aside. */
export const asideLine = (a: Aside) =>
  WORDS.other.aside.say({ kind: 'aside', why: asideWords(a) });

export const guardWords = (t: Tripped) => WORDS.guard[t.guard].say(t);

/** A sentence of the `other` area. */
export const otherWords = (o: OtherSaid) => say(WORDS.other, o);

/** A file reason's sentence. */
export const fileWords = (r: FileSaid) => say(WORDS.file, r);

/** What one test's reasons say, together: the units of every change after one `changed:`. */
function sentence(
  reasons: readonly Reason[],
  gone: ReadonlySet<string>,
  detail?: NotReusable,
): string {
  const units = reasons.flatMap((r) => (r.kind === 'changed' ? [r.unit] : []));
  const out: string[] = [];
  if (units.length > 0) out.push(`changed: ${units.map(unitShown).join(', ')}`);
  for (const r of reasons) {
    if (r.kind === 'changed') continue;
    out.push(
      say(
        WORDS.test,
        r.kind === 'not reusable' && detail ? detail : said(r, gone),
      ),
    );
  }
  return out.join('; ');
}

function said(r: Reason, gone: ReadonlySet<string>): TestSaid {
  if (r.kind === 'whole file')
    return r.test === undefined
      ? { kind: 'whole file, no test' }
      : { kind: 'whole file', test: r.test };
  if (r.kind === 'shares') {
    const runs = r.with.filter((t) => !gone.has(t));
    return runs.length > 0
      ? { kind: 'shares', with: runs }
      : { kind: 'shares, all removed', with: r.with };
  }
  return r;
}

const line = (test: string, says: string) =>
  WORDS.other.line.say({ kind: 'line', test, says });

/**
 * The lines `alibi why` prints for a file decided test by test: one per
 * recorded test in `order` (the file's order), then one per registration no
 * recorded test came from, named by `freshName`.
 */
export function testLines(
  d: Decision,
  order: readonly string[],
  freshName: (cb: string) => string = (cb) => cb,
  cached = true,
  detail: (id: string) => NotReusable | undefined = () => undefined,
): string[] {
  const gone = new Set(d.gone);
  const ids = [...new Set([...order, ...Object.keys(d.reasons), ...d.gone])];
  const out = ids.flatMap((id) => {
    const reasons = Object.hasOwn(d.reasons, id) ? d.reasons[id] : undefined;
    if (gone.has(id)) return [line(id, say(WORDS.test, { kind: 'gone' }))];
    if (reasons !== undefined && reasons.length > 0)
      return [line(id, sentence(reasons, gone, detail(id)))];
    return cached ? [line(id, say(WORDS.test, { kind: 'cached' }))] : [];
  });
  for (const cb of d.fresh)
    out.push(
      cb === SUITES_CHANGED
        ? say(WORDS.test, { kind: 'suites changed' })
        : line(freshName(cb), say(WORDS.test, { kind: 'new' })),
    );
  return out;
}

const LOST = /^(?:lost:)?(.*?)(?:([:@])(\d+))?$/;

/**
 * Why a recorded test without a reusable result has none, from its record and its file's: flaky, code the
 * tool could not place, an import it could not name, a read of what its run wrote, an error that is no
 * assertion, a failure not confirmed or with `cacheFailures` off; `undefined` when the record does not tell.
 * `place` shows a lost marker's file and offset into its source as a place; an offset into built code is shown as it is.
 */
export function notReusable(
  rec: SpecRecord,
  id: string,
  place: (path: string, offset: number | undefined) => string = (path, at) =>
    at === undefined ? path : `${path} at offset ${at}`,
  failuresOff = false,
): NotReusable | undefined {
  const t = rec.tests[id];
  if (t === undefined) return undefined;
  if (rec.flaky.includes(id)) return { kind: 'not reusable: flaky' };
  const marker = [...rec.lost, ...rec.unplaced][0];
  if (marker !== undefined) {
    const m = LOST.exec(marker);
    const path = m?.[1] ?? marker;
    const at = m?.[3] === undefined ? undefined : Number(m[3]);
    return {
      kind: 'not reusable: lost',
      where:
        m?.[2] === '@'
          ? `${path}, at offset ${at} of its built code`
          : place(path, at),
    };
  }
  if (t.unnamed || rec.unnamed) return { kind: 'not reusable: unnamed' };
  const via = t.unseen?.[0] ?? rec.unseen?.[0];
  if (via !== undefined) return { kind: 'not reusable: unseen', via };
  const written = t.written?.[0] ?? rec.written?.[0];
  if (written !== undefined)
    return {
      kind: 'not reusable: written',
      path: fsParts(written)?.path ?? written,
    };
  const last = t.result ?? t.last;
  if (last?.state === 'fail') {
    const other = last.errors.find((e) => e.name !== 'AssertionError');
    if (other !== undefined || last.errors.length === 0)
      return { kind: 'not reusable: threw', error: other?.name ?? 'no error' };
    return {
      kind: failuresOff
        ? 'not reusable: failures off'
        : 'not reusable: unconfirmed',
    };
  }
  return undefined;
}

/** The lines for a file that runs as a whole: one per reason; `env` names the environment's changed parts. */
export function fileLines(
  w: WholeFile,
  env?: readonly string[],
  addons?: readonly Addon[],
): string[] {
  return w.file.map((r) =>
    say(
      WORDS.file,
      r.kind === 'environment' && env !== undefined
        ? {
            kind: 'environment',
            parts: env,
            ...(addons === undefined ? {} : { addons }),
          }
        : r,
    ),
  );
}

/** The lines `alibi why` prints for one spec file's answer. */
export function whyLines(
  answer: Decision | WholeFile,
  order: readonly string[],
  options: { freshName?: (cb: string) => string; env?: readonly string[] } = {},
): string[] {
  return 'file' in answer
    ? fileLines(answer, options.env)
    : testLines(answer, order, options.freshName);
}

/** Every row of the table with its status, for a listing. */
export function rows(): { area: keyof Words; kind: string; status: Status }[] {
  return (Object.keys(WORDS) as (keyof Words)[]).flatMap((area) =>
    Object.entries(WORDS[area] as Record<string, Row<never>>).map(
      ([kind, row]) => ({ area, kind, status: row.status }),
    ),
  );
}
