import type { Tripped } from './decide';
import { CACHED_NOTE as NOTE_AT_HOME } from './decision';
import { envKey, type EnvInput, type Hasher } from './envkey';
import {
  SUITES_CHANGED,
  type Decision,
  type Reason,
  type Result,
  type SpecRecord,
  type TestRecord,
} from './record';
import { SUMMARY_WORDS as SUMMARY_AT_HOME } from './report';
import {
  CACHED_NOTE,
  SUMMARY_WORDS,
  WORDS,
  asideLine,
  envPart,
  fileLines,
  guardWords,
  notReusable,
  otherWords,
  rows,
  summaryLine,
  testLines,
  unitOf,
  whyLines,
  type Words,
} from './words';

const PASS: Result = { state: 'pass', errors: [] };
const FAIL: Result = {
  state: 'fail',
  errors: [{ name: 'Error', message: 'x' }],
};

/** The tool's main sentences, each quoted in the text that introduces it. */
const MAIN_SENTENCES = {
  summary: '`47 ran, 109 cached (nothing they depend on changed)`',
  cachedFailure: 'A cached failure: `failed (cached)`.',
  wholeFile:
    'Whole-file: `whole file: "<test>" depends on other tests in this file`.',
  why: [
    '`why`, one line per test: `changed: relay.ts#createRelay/handle`; `new`; `shares state with "<test>", which',
    'runs`; `last result cannot be reused (it threw, timed out, or is flaky)`; `always runs (marked)`; for a file:',
    '`a top-level statement of relay.ts changed`, `load order changed`; before a run: `may also run: shares state',
    'with a test that runs`.',
  ].join('\n'),
  uncovered:
    'Uncovered change: "you changed `relay.ts#rewelcome`; no test executes it".',
  shared:
    'Shared worker: "module state is shared between spec files, so nothing is cached; turn `isolate` on".',
  marked: '`alibi why` says `always runs (marked)`',
};

const flat = (text: string) => text.replace(/\n/g, ' ');

const quoted = (text: string) =>
  [...flat(text).matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

const inMainSentences = (sentence: string) =>
  Object.values(MAIN_SENTENCES).some((t) => flat(t).includes(sentence));

const test = WORDS.test;
const file = WORDS.file;

const trip = (guard: Tripped['guard'], about: string[] = []): Tripped => ({
  guard,
  pin: false,
  keep: 'old',
  about,
});

/** Every row's sentence for one sample input, final and proposed alike. */
const SAID: Record<string, string> = {
  'test changed': test.changed.say({
    kind: 'changed',
    unit: 'fn:relay.ts#createRelay/handle',
  }),
  'test new': test.new.say({ kind: 'new' }),
  'test shares': test.shares.say({ kind: 'shares', with: ['<test>'] }),
  'test not reusable': test['not reusable'].say({ kind: 'not reusable' }),
  'test marked': test.marked.say({ kind: 'marked' }),
  'test whole file': test['whole file'].say({
    kind: 'whole file',
    test: '<test>',
  }),
  'test may also run': test['may also run'].say({ kind: 'may also run' }),
  'test order': test.order.say({ kind: 'order' }),
  'test whole file, no test': test['whole file, no test'].say({
    kind: 'whole file, no test',
  }),
  'test shares, all removed': test['shares, all removed'].say({
    kind: 'shares, all removed',
    with: ['b'],
  }),
  'test shuffled': test.shuffled.say({ kind: 'shuffled' }),
  'test gone': test.gone.say({ kind: 'gone' }),
  'test cached': test.cached.say({ kind: 'cached' }),
  'test suites changed': test['suites changed'].say({ kind: 'suites changed' }),
  'test not reusable: flaky': test['not reusable: flaky'].say({
    kind: 'not reusable: flaky',
  }),
  'test not reusable: lost': test['not reusable: lost'].say({
    kind: 'not reusable: lost',
    where: 'src/wait.ts:4',
  }),
  'test not reusable: unnamed': test['not reusable: unnamed'].say({
    kind: 'not reusable: unnamed',
  }),
  'test not reusable: unseen': test['not reusable: unseen'].say({
    kind: 'not reusable: unseen',
    via: 'ReadFileJob.run',
  }),
  'test not reusable: written': test['not reusable: written'].say({
    kind: 'not reusable: written',
    path: 'data.txt',
  }),
  'test not reusable: threw': test['not reusable: threw'].say({
    kind: 'not reusable: threw',
    error: 'TypeError',
  }),
  'test not reusable: failures off': test['not reusable: failures off'].say({
    kind: 'not reusable: failures off',
  }),
  'test not reusable: unconfirmed': test['not reusable: unconfirmed'].say({
    kind: 'not reusable: unconfirmed',
  }),
  'file statement': file.statement.say({
    kind: 'statement',
    module: 'relay.ts',
  }),
  'file load order': file['load order'].say({ kind: 'load order' }),
  'file marked': file.marked.say({ kind: 'marked' }),
  'file changed': file.changed.say({
    kind: 'changed',
    unit: 'fn:relay.ts#createRelay/handle',
  }),
  'file no record': file['no record'].say({ kind: 'no record' }),
  'file not reusable': file['not reusable'].say({ kind: 'not reusable' }),
  'file elsewhere': file.elsewhere.say({ kind: 'elsewhere' }),
  'file environment': file.environment.say({ kind: 'environment' }),
  'file hooks': file.hooks.say({ kind: 'hooks' }),
  'file sequence': file.sequence.say({ kind: 'sequence' }),
  'file loads a spec': file['loads a spec'].say({
    kind: 'loads a spec',
    spec: 'b.spec.ts',
  }),
  'guard error': guardWords(trip('error')),
  'guard lost': guardWords(trip('lost', ['a', 'b'])),
  'guard grew': guardWords(trip('grew', ['fns:x'])),
  'guard lost dependency': guardWords(trip('lost dependency', ['unnamed'])),
  'guard bare': guardWords(trip('bare', ['1'])),
  'guard hook appeared': guardWords(trip('hook appeared', ['s'])),
  'guard hook vanished': guardWords(trip('hook vanished', ['s'])),
  'guard whole file': guardWords(trip('whole file', ['c'])),
  'guard group': guardWords(trip('group', ['d'])),
  'environment alibi': WORDS.environment.alibi.say({ kind: 'alibi' }),
  'environment format': WORDS.environment.format.say({ kind: 'format' }),
  'environment vitest': WORDS.environment.vitest.say({ kind: 'vitest' }),
  'environment vite': WORDS.environment.vite.say({ kind: 'vite' }),
  'environment node': WORDS.environment.node.say({ kind: 'node' }),
  'environment pipeline': WORDS.environment.pipeline.say({ kind: 'pipeline' }),
  'environment config': WORDS.environment.config.say({
    kind: 'config',
    key: 'pool',
  }),
  'environment defines': WORDS.environment.defines.say({ kind: 'defines' }),
  'environment pool': WORDS.environment.pool.say({ kind: 'pool' }),
  'environment isolate': WORDS.environment.isolate.say({ kind: 'isolate' }),
  'environment config file': WORDS.environment['config file'].say({
    kind: 'config file',
    path: 'vite.config.ts',
  }),
  'environment config import': WORDS.environment['config import'].say({
    kind: 'config import',
    path: 'h.ts',
  }),
  'environment file': WORDS.environment.file.say({
    kind: 'file',
    path: 'tsconfig.json',
  }),
  'environment unreadable': WORDS.environment.unreadable.say({
    kind: 'unreadable',
    path: 'locked',
  }),
  'environment extends': WORDS.environment.extends.say({
    kind: 'extends',
    path: 'base.json',
  }),
  'environment unreadable extends': WORDS.environment['unreadable extends'].say(
    { kind: 'unreadable extends', path: 'base.json' },
  ),
  'environment global setup': WORDS.environment['global setup'].say({
    kind: 'global setup',
    path: 'setup.ts',
  }),
  'environment extra': WORDS.environment.extra.say({
    kind: 'extra',
    path: 'x.json',
  }),
  'environment addon': WORDS.environment.addon.say({
    kind: 'addon',
    addon: 'a',
    name: 'addon a: x',
  }),
  'environment addon file': WORDS.environment['addon file'].say({
    kind: 'addon file',
    addon: 'a',
    name: 'addon a file x.json',
    path: 'x.json',
  }),
  'environment tool': WORDS.environment.tool.say({ kind: 'tool' }),
  'environment other': WORDS.environment.other.say({
    kind: 'other',
    name: 'what',
  }),
  'aside update': WORDS.aside.update.say({ kind: 'update' }),
  'aside changed': WORDS.aside.changed.say({ kind: 'changed' }),
  'aside coverage': WORDS.aside.coverage.say({ kind: 'coverage' }),
  'aside watch': WORDS.aside.watch.say({ kind: 'watch' }),
  'aside typecheck': WORDS.aside.typecheck.say({
    kind: 'typecheck',
    project: 'p',
  }),
  'aside browser': WORDS.aside.browser.say({ kind: 'browser', project: 'p' }),
  'aside internals': WORDS.aside.internals.say({
    kind: 'internals',
    name: 'Vitest._reportFileTask',
    for: 'report a file it does not run',
  }),
  'aside lines': WORDS.aside.lines.say({ kind: 'lines' }),
  'aside ids': WORDS.aside.ids.say({ kind: 'ids' }),
  'aside names': WORDS.aside.names.say({ kind: 'names' }),
  'aside tags': WORDS.aside.tags.say({ kind: 'tags' }),
  'aside vm': WORDS.aside.vm.say({ kind: 'vm', project: 'p' }),
  'aside deprecation': WORDS.aside.deprecation.say({ kind: 'deprecation' }),
  'aside optimizer': WORDS.aside.optimizer.say({
    kind: 'optimizer',
    project: 'p',
  }),
  'aside module runner': WORDS.aside['module runner'].say({
    kind: 'module runner',
    project: 'p',
  }),
  'aside resolver': WORDS.aside.resolver.say({ kind: 'resolver' }),
  'aside claimed twice': WORDS.aside['claimed twice'].say({
    kind: 'claimed twice',
    project: 'p',
    addons: ['a', 'b'],
  }),
  'aside unseen edges': WORDS.aside['unseen edges'].say({
    kind: 'unseen edges',
    project: 'p',
    addon: 'a',
    other: 'b',
  }),
  'aside built first': WORDS.aside['built first'].say({ kind: 'built first' }),
  'aside blind': WORDS.aside.blind.say({
    kind: 'blind',
    missed: ['fs.readFileSync', 'fs.statSync'],
  }),
  'aside unmarked': WORDS.aside.unmarked.say({
    kind: 'unmarked',
    project: 'p',
    module: 'src/a.ts',
  }),
  'unit code': WORDS.unit.code.say({ kind: 'code', unit: 'relay.ts#x' }),
  'unit file read': WORDS.unit['file read'].say({
    kind: 'file read',
    path: 'data.json',
  }),
  'unit twins': WORDS.unit.twins.say({ kind: 'twins' }),
  'unit neighbors': WORDS.unit.neighbors.say({ kind: 'neighbors' }),
  'unit position': WORDS.unit.position.say({ kind: 'position' }),
  'unit sequence': WORDS.unit.sequence.say({ kind: 'sequence' }),
  'other uncovered': WORDS.other.uncovered.say({
    kind: 'uncovered',
    unit: 'fn:relay.ts#rewelcome',
  }),
  'other shared worker': WORDS.other['shared worker'].say({
    kind: 'shared worker',
  }),
  'other cached failure': WORDS.other['cached failure'].say({
    kind: 'cached failure',
  }),
  'other line': WORDS.other.line.say({
    kind: 'line',
    test: 'a > b',
    says: 'new',
  }),
  'other aside': WORDS.other.aside.say({
    kind: 'aside',
    why: 'coverage is on',
  }),
  'other project aside': otherWords({
    kind: 'project aside',
    project: 'p',
    why: 'it runs in a vm pool',
  }),
  'other flaky': WORDS.other.flaky.say({ kind: 'flaky', test: 'a' }),
  'other shadow mismatch': otherWords({ kind: 'shadow mismatch', test: 'a' }),
  'other verified': otherWords({ kind: 'verified', runs: 3 }),
  'other cached note': WORDS.other['cached note'].say({ kind: 'cached note' }),
  'other glob covers all': WORDS.other['glob covers all'].say({
    kind: 'glob covers all',
    key: 'alwaysRun',
    glob: '[ab].ts',
  }),
  'file unfollowed': file.unfollowed.say({ kind: 'unfollowed' }),
  'other said': otherWords({ kind: 'said', says: 'x' }),
  'other not built': otherWords({ kind: 'not built', setting: 'shadow' }),
  'other tripped': otherWords({
    kind: 'tripped',
    file: 'a.spec.ts',
    guard: 'group',
    about: ['d'],
    why: 'why',
    reported: true,
  }),
  'other not held': otherWords({ kind: 'not held' }),
  'other no report': otherWords({ kind: 'no report' }),
  'other unknown event': otherWords({ kind: 'unknown event', event: 'onX' }),
  'other coarse': otherWords({
    kind: 'coarse',
    cases: ['readFile callback', 'promises.readFile'],
  }),
  'other unknown members': otherWords({
    kind: 'unknown members',
    members: ['mkstemp'],
  }),
  'other unrecorded': otherWords({
    kind: 'unrecorded',
    file: 'a.spec.ts',
    why: 'why',
  }),
  'other unmarked': otherWords({
    kind: 'unmarked',
    project: 'p',
    module: 'src/a.ts',
  }),
  'other alarm': otherWords({ kind: 'alarm' }),
  'other cache off': otherWords({ kind: 'cache off' }),
  'other cleared': otherWords({
    kind: 'cleared',
    dir: '/w/node_modules/.cache/alibi',
  }),
  'other no store': otherWords({
    kind: 'no store',
    dir: '/w/node_modules/.cache/alibi',
  }),
  'other no plugin': otherWords({ kind: 'no plugin' }),
  'other no config runs': otherWords({
    kind: 'no config runs',
    file: 'packages/x/src/a.spec.ts',
  }),
  'other addon failed': otherWords({
    kind: 'addon failed',
    addon: 'boom',
    message: 'names broke',
  }),
  'other why whole': otherWords({ kind: 'why whole', file: 'a.spec.ts' }),
  'other why part': otherWords({
    kind: 'why part',
    file: 'a.spec.ts',
    run: 2,
    cached: 3,
  }),
  'other why cached': otherWords({
    kind: 'why cached',
    file: 'a.spec.ts',
    cached: 3,
  }),
  'other why undecided': otherWords({
    kind: 'why undecided',
    file: 'a.spec.ts',
  }),
  'other why no part': otherWords({ kind: 'why no part' }),
  'other why reason': otherWords({ kind: 'why reason', says: 'new' }),
  'other plugin options': otherWords({ kind: 'plugin options', project: 'p' }),
  'other step ran': otherWords({
    kind: 'step ran',
    phase: 'before',
    name: 'typecheck',
  }),
  'other step skipped': otherWords({
    kind: 'step skipped',
    phase: 'after',
    name: 'build',
  }),
  'other step failed': otherWords({
    kind: 'step failed',
    phase: 'before',
    name: 'typecheck',
    message: 'boom',
  }),
  'other why no output': otherWords({ kind: 'why no output' }),
  'other doctor usage': otherWords({ kind: 'doctor usage' }),
  'other doctor missing': otherWords({ kind: 'doctor missing', path: 'n.ts' }),
  'other doctor not spec': otherWords({
    kind: 'doctor not spec',
    path: 'lib.ts',
  }),
  'other doctor no record': otherWords({
    kind: 'doctor no record',
    file: 'a.spec.ts',
  }),
  'other doctor errored': otherWords({
    kind: 'doctor errored',
    file: 'a.spec.ts',
  }),
  'other doctor two results': otherWords({
    kind: 'doctor two results',
    test: 'a.spec.ts > f',
    a: PASS,
    b: FAIL,
  }),
  'other doctor two records': otherWords({
    kind: 'doctor two records',
    test: 'a.spec.ts > c',
    kinds: ['the functions it ran (lib.ts#one)', 'the files it read'],
  }),
  'other doctor two same': otherWords({
    kind: 'doctor two same',
    file: 'a.spec.ts',
  }),
  'other doctor errored again': otherWords({
    kind: 'doctor errored again',
    file: 'a.spec.ts',
    run: 'shuffled run',
  }),
  'other doctor alone': otherWords({
    kind: 'doctor alone',
    tests: 'a.spec.ts > r',
    a: PASS,
    b: FAIL,
  }),
  'other doctor alone same': otherWords({
    kind: 'doctor alone same',
    file: 'a.spec.ts',
    parts: 3,
  }),
  'other doctor shuffled': otherWords({
    kind: 'doctor shuffled',
    test: 'a.spec.ts > z',
    seed: 3,
    a: PASS,
    b: { state: 'skip', errors: [] },
  }),
  'other doctor shuffled same': otherWords({
    kind: 'doctor shuffled same',
    file: 'a.spec.ts',
    seed: 1,
  }),
  'other doctor seed again': otherWords({
    kind: 'doctor seed again',
    file: 'a.spec.ts',
    seed: 3,
  }),
  'other doctor reachable': otherWords({
    kind: 'doctor reachable',
    file: 'a.spec.ts',
    module: 'kit.ts',
  }),
  'other doctor outside': otherWords({
    kind: 'doctor outside',
    file: 'a.spec.ts',
    path: '/tmp/x.json',
  }),
  'other doctor whole': otherWords({
    kind: 'doctor whole',
    file: 'a.spec.ts',
    why: 'why',
  }),
  'other doctor rebuilt': otherWords({
    kind: 'doctor rebuilt',
    file: 'a.spec.ts',
    tests: 3,
    flaky: 1,
    pinned: true,
  }),
  'other doctor whole settings': otherWords({ kind: 'doctor whole settings' }),
  'other doctor whole pinned': otherWords({ kind: 'doctor whole pinned' }),
  'other doctor whole shuffled': otherWords({ kind: 'doctor whole shuffled' }),
  'other doctor whole opaque': otherWords({ kind: 'doctor whole opaque' }),
  'other doctor whole hooks overlap': otherWords({
    kind: 'doctor whole hooks overlap',
  }),
  'other doctor whole unplaced': otherWords({ kind: 'doctor whole unplaced' }),
  'other doctor whole shared': otherWords({ kind: 'doctor whole shared' }),
  'other doctor cleared': otherWords({
    kind: 'doctor cleared',
    test: 'a.spec.ts > f',
  }),
  'other shadow depends': otherWords({ kind: 'shadow depends', test: 'a' }),
};

const EXPECTED: Record<string, string> = {
  'test changed': 'changed: relay.ts#createRelay/handle',
  'test new': 'new',
  'test shares': 'shares state with "<test>", which runs',
  'test not reusable':
    'last result cannot be reused (it threw, timed out, or is flaky)',
  'test marked': 'always runs (marked)',
  'test whole file': 'whole file: "<test>" depends on other tests in this file',
  'test may also run': 'may also run: shares state with a test that runs',
  'test order': 'the order of the tests it shares state with changed',
  'test whole file, no test':
    'whole file: the tests of this file depend on each other',
  'test shares, all removed': 'shares state with "b", which was removed',
  'test shuffled': 'its suite runs its tests in a shuffled order',
  'test gone': 'no longer in the file',
  'test cached': 'cached (nothing it depends on changed)',
  'test suites changed': 'the suites of the file changed',
  'test not reusable: flaky':
    'last result cannot be reused: it is flaky (it gave another result on the same inputs)',
  'test not reusable: lost':
    'last result cannot be reused: its last run held code alibi could not place (src/wait.ts:4)',
  'test not reusable: unnamed':
    'last result cannot be reused: it ran a dynamic import whose specifier alibi cannot name',
  'test not reusable: unseen':
    'last result cannot be reused: it called ReadFileJob.run, which alibi cannot see into on this node',
  'test not reusable: written':
    'last result cannot be reused: it read data.txt, which its own run wrote',
  'test not reusable: threw':
    'last result cannot be reused: it threw (TypeError)',
  'test not reusable: failures off':
    'last result cannot be reused: it failed, and cacheFailures is off',
  'test not reusable: unconfirmed':
    'last result cannot be reused: it failed, and a failure is reused only once a second run gave the same failure',
  'file statement': 'a top-level statement of relay.ts changed',
  'file load order': 'load order changed',
  'file marked': 'always runs (marked)',
  'file changed': 'changed: relay.ts#createRelay/handle',
  'file no record': 'no record yet',
  'file not reusable': 'last run held code alibi could not place',
  'file elsewhere':
    "it ran in another environment than the project's, so alibi does not decide for it",
  'file environment': 'the environment changed',
  'file hooks': 'the place of a suite hook changed',
  'file sequence': "the order of the file's tests changed",
  'file loads a spec': 'it loads another spec file, b.spec.ts',
  'guard error': 'an error outside a test',
  'guard lost': 'a recorded test was not collected: a, b',
  'guard grew': 'the run reached code its record does not hold: fns:x',
  'guard lost dependency': 'last run held code alibi could not place: unnamed',
  'guard bare': 'a suite ran with no test in it',
  'guard hook appeared': 'a hook started running: s',
  'guard hook vanished': 'a hook stopped running: s',
  'guard whole file': 'a file that runs as a whole ran in part: c',
  'guard group': 'some tests of a group ran and some did not: d',
  'environment alibi': 'the alibi version',
  'environment format': 'the store format',
  'environment vitest': 'the vitest version',
  'environment vite': 'the vite version',
  'environment node': 'the node version',
  'environment pipeline': 'the transform pipeline',
  'environment tool': "the tool's own files",
  'environment config': 'the test setting pool',
  'environment defines': 'the defines',
  'environment pool': 'the pool',
  'environment isolate': 'isolate',
  'environment config file': 'the config file vite.config.ts',
  'environment config import': 'h.ts, which the config imports',
  'environment file': 'tsconfig.json',
  'environment unreadable': 'locked, which cannot be read',
  'environment extends': 'base.json, which a tsconfig extends',
  'environment unreadable extends':
    'base.json, which a tsconfig extends and which cannot be read',
  'environment global setup': 'the global setup setup.ts',
  'environment extra': 'x.json',
  'environment addon': 'addon a: x',
  'environment addon file': 'addon a file x.json',
  'environment other': 'what',
  'aside update': 'snapshots are updated',
  'aside changed': '--changed is not supported yet',
  'aside coverage': 'coverage is on',
  'aside watch': 'watch mode is not supported yet',
  'aside typecheck': 'it typechecks',
  'aside browser': 'it runs in a browser',
  'aside internals':
    'this vitest has no Vitest._reportFileTask, which alibi needs to report a file it does not run',
  'aside lines': 'tests are chosen by line',
  'aside ids': 'tests are chosen by id',
  'aside names': 'tests are chosen by full name',
  'aside tags': 'tests are chosen by tag',
  'aside vm': 'it runs in a vm pool',
  'aside deprecation':
    'node runs with --pending-deprecation or --throw-deprecation, under which the way alibi sees disk reads warns',
  'aside optimizer': 'it pre-bundles its dependencies',
  'aside module runner': `it runs without vite's module runner`,
  'aside resolver': 'this vitest does not show how it resolves an import',
  'aside claimed twice': 'addons "a" and "b" are both tied to it',
  'aside unseen edges': `addon "a" is tied to it and can't see files included by "b"`,
  'aside built first':
    'its tests are built before vitest runs them, and no addon handles that',
  'aside blind':
    'alibi cannot see every disk read on this node (fs.readFileSync; fs.statSync)',
  'aside unmarked':
    "a plugin replaces the code of src/a.ts after alibi has marked it, so alibi can't tell what its tests run",
  'unit code': 'relay.ts#x',
  'unit file read': 'data.json',
  'unit twins': 'the order of the tests that share its name',
  'unit neighbors': 'the tests it runs beside',
  'unit position': 'its place among the suite hooks',
  'unit sequence': "the order of the file's tests",
  'other uncovered': 'you changed `relay.ts#rewelcome`; no test executes it',
  'other shared worker':
    'module state is shared between spec files, so nothing is cached; turn `isolate` on',
  'other cached failure': 'failed (cached)',
  'other line': '"a > b": new',
  'other aside':
    'alibi steps aside for this run (coverage is on): every test runs and nothing is kept.',
  'other project aside':
    'alibi steps aside for project "p" (it runs in a vm pool): its tests all run and nothing of it is kept.',
  'other flaky': '"a" is flaky: it gave another result on the same inputs',
  'other shadow mismatch':
    '"a" is flaky: reported from the cache, it gave another result when run again, so the run fails and its file runs as a whole next time',
  'other verified': 'every cached result was last verified at most 3 runs ago',
  'other cached note': 'cached (nothing it depends on changed)',
  'other glob covers all':
    'alibi: the glob "[ab].ts" in "alwaysRun" cannot be matched exactly, so it covers every file',
  'file unfollowed':
    'it loads code through a mock or a glob alibi cannot follow',
  'other said': 'alibi: x',
  'other not built': 'shadow is not built yet and is ignored',
  'other tripped':
    'alibi: a.spec.ts ran in part and a guard tripped (group: d), and it could not run again in full: why. It is reported as failed, none of its tests as run, and nothing is kept for the file: the next run runs it in full.',
  'other not held': 'its report had already gone out',
  'other no report': 'that run reported no file with the same id',
  'other unknown event':
    'alibi does not know the reporter event onX: it is passed on as it comes, also for a file that runs again in full.',
  'other coarse':
    'alibi sees readFile callback, promises.readFile only as a call on this node: no result of a test that uses them is kept.',
  'other unknown members':
    'alibi does not know binding.mkstemp of this node: no result of a test that calls it is kept.',
  'other unrecorded': 'alibi: nothing is kept for a.spec.ts: why',
  'other unmarked':
    'alibi: nothing is kept for project "p": a plugin replaces the code of src/a.ts after alibi has marked it',
  'other alarm':
    'alibi: a worker carried modules from one spec file to the next although isolate is on. Nothing of this run is kept, the run fails, and the next run runs every test with the cache off.',
  'other cache off':
    'alibi runs every test this time: the last run saw a worker carry modules from one spec file to the next. The cache is on again after a run that does not.',
  'other cleared': 'alibi: emptied the store at /w/node_modules/.cache/alibi',
  'other no store': 'alibi: there is no store at /w/node_modules/.cache/alibi',
  'other no plugin':
    'alibi: no project of this vitest config uses the alibi plugin',
  'other no config runs':
    'alibi: no vitest config here runs packages/x/src/a.spec.ts. If a build tool runs its tests, add its addon to alibi.config.ts',
  'other addon failed': 'alibi: addon "boom" failed: names broke',
  'other why whole': 'a.spec.ts: every test runs',
  'other why part': 'a.spec.ts: 2 to run, 3 cached',
  'other why cached': 'a.spec.ts: nothing to run, 3 cached',
  'other why undecided':
    'a.spec.ts: every test runs, alibi does not decide for it',
  'other why no part':
    'this project runs a file in part only in the forks pool with isolate on and no bail',
  'other why reason': '  new',
  'other plugin options': 'the plugin options of project "p"',
  'other step ran': 'alibi: before "typecheck" ran',
  'other step skipped':
    'alibi: after "build" skipped: nothing structural changed since it last passed',
  'other step failed':
    'alibi: before "typecheck" failed, so the run fails: boom',
  'other why no output':
    'its record holds no console output, and testOutput is on',
  'other doctor usage':
    'usage: alibi why [files...] | alibi doctor <spec file> [--seed <n>] | alibi clear',
  'other doctor missing': 'alibi: n.ts does not exist',
  'other doctor not spec':
    'alibi: lib.ts is not a spec file of a project that uses alibi',
  'other doctor no record': 'alibi: the run of a.spec.ts left no record',
  'other doctor errored':
    'a.spec.ts: its run raised an error outside its tests, so it keeps no record and nothing more is examined',
  'other doctor two results':
    'a.spec.ts > f: two full runs, two results (passed, then failed): marked flaky',
  'other doctor two records':
    'a.spec.ts > c: two full runs, two recordings: the functions it ran (lib.ts#one); the files it read',
  'other doctor two same':
    'a.spec.ts: two full runs gave the same results and the same recordings',
  'other doctor errored again':
    'a.spec.ts: the shuffled run raised an error outside its tests',
  'other doctor alone':
    'a.spec.ts > r: does not give its result when run alone with its group (passed in the file, failed alone): the file is pinned to whole-file mode',
  'other doctor alone same':
    'a.spec.ts: every test gave its full-run result alone with its group (3 runs)',
  'other doctor shuffled':
    "a.spec.ts > z: another result in vitest's shuffled order, seed 3 (passed in file order, skipped shuffled)",
  'other doctor shuffled same':
    "a.spec.ts: a run in vitest's shuffled order, seed 1, gave the file-order results",
  'other doctor seed again':
    '  to run that order again: alibi doctor a.spec.ts --seed 3',
  'other doctor reachable':
    "a.spec.ts: kit.ts could reach vitest's mocker in a way alibi does not follow",
  'other doctor outside':
    'a.spec.ts: read /tmp/x.json, outside the workspace, which alibi does not watch',
  'other doctor whole': 'a.spec.ts: runs as a whole: why',
  'other doctor rebuilt':
    'a.spec.ts: record rebuilt, 3 tests, 1 flaky, pinned to whole-file mode',
  'other doctor whole settings': 'the wholeFile setting matches it',
  'other doctor whole pinned':
    'a test does not give its result alone with its group',
  'other doctor whole shuffled':
    "a test gives another result in vitest's shuffled order",
  'other doctor whole opaque':
    'a suite no describe registration accounts for, or two suites with one name',
  'other doctor whole hooks overlap':
    'its hook phases overlapped, so what each touched is not told apart',
  'other doctor whole unplaced':
    'a suite hook ran where none of its tests could be placed',
  'other doctor whole shared':
    'its tests share state in a way alibi does not split into groups',
  'other doctor cleared':
    '"a.spec.ts > f" was marked flaky and gave one result in every run here: the mark is cleared',
  'other shadow depends':
    '"a" gives another result when run without the rest of its file: the file runs as a whole from now on',
};

describe('the table', () => {
  it('has a sample for every row and no sample without a row', () => {
    expect(Object.keys(SAID).sort()).toEqual(
      rows()
        .map((r) => `${r.area} ${r.kind}`)
        .sort(),
    );
  });

  it.each(Object.keys(EXPECTED))('%s says what it should', (row) => {
    expect(SAID[row]).toBe(EXPECTED[row]);
  });

  it("holds every row's sentence character for character: none changes without a failing test", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(
      rows()
        .map((r) => `${r.area} ${r.kind}`)
        .sort(),
    );
    expect(SAID).toEqual(EXPECTED);
  });

  it('holds every row final but the ones listed as not yet worded', () => {
    expect(
      rows()
        .filter((r) => r.status !== 'final')
        .map((r) => `${r.area} ${r.kind}`),
    ).toEqual([]);
  });

  it('holds the rows of the main sentences to the quoted words', () => {
    const quotes = [
      'file changed',
      'file load order',
      'file marked',
      'file statement',
      'other cached failure',
      'other shared worker',
      'other uncovered',
      'test changed',
      'test marked',
      'test may also run',
      'test new',
      'test not reusable',
      'test shares',
      'test whole file',
      'unit code',
    ];
    for (const row of quotes) {
      expect(SAID[row], row).toBeDefined();
      if (row !== 'unit code')
        expect(inMainSentences(SAID[row]!), row).toBe(true);
    }
  });

  it('holds every quoted sentence of why, character for character', () => {
    const said = new Set(Object.values(SAID));
    for (const q of quoted(MAIN_SENTENCES.why).slice(1))
      expect(said).toContain(q);
    expect(said).toContain(quoted(MAIN_SENTENCES.wholeFile)[0]);
    expect(said).toContain(quoted(MAIN_SENTENCES.cachedFailure)[0]);
    expect(said).toContain(quoted(MAIN_SENTENCES.marked)[1]);
  });

  it('points at the summary words and the cached note where they live', () => {
    expect(SUMMARY_WORDS).toBe(SUMMARY_AT_HOME);
    expect(CACHED_NOTE).toBe(NOTE_AT_HOME);
    expect(`\`${summaryLine(47, 109)}\``).toBe(MAIN_SENTENCES.summary);
  });

  it('cannot leave a reason kind without a row', () => {
    const { shuffled, ...rest } = WORDS.test;
    expect(shuffled.status).toBe('final');
    // @ts-expect-error a reason kind with no row does not compile
    const incomplete: Words['test'] = rest;
    expect(Object.keys(incomplete)).not.toContain('shuffled');
  });
});

describe('unitOf', () => {
  it.each([
    [
      'fn:relay.ts#createRelay/handle',
      { kind: 'code', unit: 'relay.ts#createRelay/handle' },
    ],
    ['decl:a.ts#x', { kind: 'code', unit: 'a.ts#x' }],
    ['statements:a.ts', { kind: 'code', unit: 'a.ts' }],
    ['fs:content:data/x.json', { kind: 'file read', path: 'data/x.json' }],
    ['fs:subtree:d', { kind: 'file read', path: 'd' }],
    ['fs:odd', { kind: 'file read', path: 'odd' }],
    ['twins', { kind: 'twins' }],
    ['neighbors', { kind: 'neighbors' }],
    ['position', { kind: 'position' }],
    ['sequence', { kind: 'sequence' }],
    ['plain', { kind: 'code', unit: 'plain' }],
  ])('%s', (key, unit) => {
    expect(unitOf(key)).toEqual(unit);
  });
});

describe('envPart', () => {
  const input: EnvInput = {
    alibi: '1',
    format: 1,
    vitest: '5.1.0',
    vite: '8',
    node: '26',
    pipeline: 'p',
    config: { pool: 'forks', sequence: { seed: 1 } },
    defines: '',
    pool: 'forks',
    isolate: true,
    configFile: '/ws/vite.config.ts',
    configImports: ['/ws/h.ts'],
    globalSetup: ['/ws/setup.ts'],
    extra: ['/ws/x.json'],
  };
  const files: Hasher = {
    hash: () => 'h',
    links: (path) => (path === '/ws/tsconfig.json' ? ['./base.json'] : []),
    cache: () => ({}),
    reads: () => 0,
  };
  const key = envKey(
    input,
    { root: '/ws', files: ['tsconfig.json'], unreadable: ['locked'] },
    files,
  );

  it('reads every part envKey names as a known kind', () => {
    const kinds = key.parts.map(([name]) => envPart(name).kind);
    expect(kinds).not.toContain('other');
    expect(new Set(kinds)).toEqual(
      new Set([
        'alibi',
        'format',
        'vitest',
        'vite',
        'node',
        'pipeline',
        'config',
        'defines',
        'pool',
        'isolate',
        'config file',
        'config import',
        'file',
        'unreadable',
        'extends',
        'global setup',
        'extra',
      ]),
    );
  });

  it('reads the names with paths and keys back', () => {
    expect(envPart('config.pool')).toEqual({ kind: 'config', key: 'pool' });
    expect(envPart('config file vite.config.ts')).toEqual({
      kind: 'config file',
      path: 'vite.config.ts',
    });
    expect(envPart('unreadable extends base.json')).toEqual({
      kind: 'unreadable extends',
      path: 'base.json',
    });
    expect(envPart('unreadable locked')).toEqual({
      kind: 'unreadable',
      path: 'locked',
    });
    expect(envPart('what')).toEqual({ kind: 'other', name: 'what' });
  });
});

const decision = (d: Partial<Decision>): Decision => ({
  reasons: {},
  gone: [],
  fresh: [],
  stale: [],
  ...d,
});

describe('testLines', () => {
  it('gives one line per test in the file order, then the new registrations', () => {
    const d = decision({
      reasons: {
        b: [
          { kind: 'changed', unit: 'fn:relay.ts#a' },
          { kind: 'changed', unit: 'decl:relay.ts#b' },
        ],
        c: [{ kind: 'shares', with: ['gone', 'b'] }],
        d: [{ kind: 'marked' }],
      },
      gone: ['gone'],
      fresh: ['a.spec.ts:40', SUITES_CHANGED],
    });
    expect(
      testLines(d, ['a', 'b', 'gone', 'c', 'd'], (cb) => `test at ${cb}`),
    ).toEqual([
      '"a": cached (nothing it depends on changed)',
      '"b": changed: relay.ts#a, relay.ts#b',
      '"gone": no longer in the file',
      '"c": shares state with "b", which runs',
      '"d": always runs (marked)',
      '"test at a.spec.ts:40": new',
      'the suites of the file changed',
    ]);
    expect(testLines(d, ['a', 'b', 'gone'], undefined, false)).toEqual([
      '"b": changed: relay.ts#a, relay.ts#b',
      '"gone": no longer in the file',
      '"c": shares state with "b", which runs',
      '"d": always runs (marked)',
      '"a.spec.ts:40": new',
      'the suites of the file changed',
    ]);
  });

  it('says so when every test it shares state with was removed', () => {
    const d = decision({
      reasons: { a: [{ kind: 'shares', with: ['x'] }] },
      gone: ['x'],
    });
    expect(testLines(d, ['a', 'x'])).toEqual([
      '"a": shares state with "x", which was removed',
      '"x": no longer in the file',
    ]);
  });

  it('joins different reasons of one test, and names a whole file by its test when it has one', () => {
    const reasons: Reason[] = [
      { kind: 'changed', unit: 'twins' },
      { kind: 'not reusable' },
    ];
    const d = decision({
      reasons: {
        a: reasons,
        b: [{ kind: 'whole file', test: 'a' }],
        c: [{ kind: 'whole file' }],
        d: [{ kind: 'order' }],
        e: [{ kind: 'shuffled' }],
      },
    });
    expect(testLines(d, ['a', 'b', 'c', 'd', 'e'])).toEqual([
      '"a": changed: the order of the tests that share its name; last result cannot be reused (it threw, timed out, or is flaky)',
      '"b": whole file: "a" depends on other tests in this file',
      '"c": whole file: the tests of this file depend on each other',
      '"d": the order of the tests it shares state with changed',
      '"e": its suite runs its tests in a shuffled order',
    ]);
  });

  it('names a fresh registration by its callback when no name is given', () => {
    expect(testLines(decision({ fresh: ['a.spec.ts:3'] }), [])).toEqual([
      '"a.spec.ts:3": new',
    ]);
  });
});

describe('notReusable', () => {
  const t = (o: Partial<TestRecord> = {}): TestRecord => ({
    skipped: false,
    concurrent: false,
    name: 'a',
    suite: [],
    fns: [],
    expands: [],
    fs: [],
    unnamed: false,
    access: {},
    reflects: false,
    facts: {},
    last: PASS,
    ...o,
  });
  const rec = (o: Partial<SpecRecord>, test = t()) =>
    ({
      flaky: [],
      lost: [],
      unplaced: [],
      unnamed: false,
      tests: { a: test },
      ...o,
    }) as SpecRecord;
  const fail = (name: string): Result => ({
    state: 'fail',
    errors: [{ name, message: 'x' }],
  });

  it('tells each reason its record holds, in that order, and nothing when it holds none', () => {
    expect(
      notReusable(rec({ flaky: ['a'], lost: ['lost:x.ts:3'] }), 'a'),
    ).toEqual({
      kind: 'not reusable: flaky',
    });
    expect(notReusable(rec({ lost: ['lost:src/x.ts:12'] }), 'a')).toEqual({
      kind: 'not reusable: lost',
      where: 'src/x.ts at offset 12',
    });
    expect(
      notReusable(rec({ lost: ['lost:x.js@7'] }), 'a', (p, at) => `${p}#${at}`),
    ).toEqual({
      kind: 'not reusable: lost',
      where: 'x.js, at offset 7 of its built code',
    });
    expect(
      notReusable(rec({ lost: ['lost:x.ts:7'] }), 'a', (p, at) => `${p}#${at}`),
    ).toEqual({ kind: 'not reusable: lost', where: 'x.ts#7' });
    expect(notReusable(rec({ unplaced: ['lost:y.ts'] }), 'a')).toEqual({
      kind: 'not reusable: lost',
      where: 'y.ts',
    });
    expect(notReusable(rec({}, t({ unnamed: true })), 'a')).toEqual({
      kind: 'not reusable: unnamed',
    });
    expect(
      notReusable(rec({}, t({ written: ['content:d.txt'] })), 'a'),
    ).toEqual({
      kind: 'not reusable: written',
      path: 'd.txt',
    });
    expect(notReusable(rec({}, t({ last: fail('TypeError') })), 'a')).toEqual({
      kind: 'not reusable: threw',
      error: 'TypeError',
    });
    expect(
      notReusable(rec({}, t({ last: { state: 'fail', errors: [] } })), 'a'),
    ).toEqual({ kind: 'not reusable: threw', error: 'no error' });
    expect(
      notReusable(rec({}, t({ last: fail('AssertionError') })), 'a'),
    ).toEqual({
      kind: 'not reusable: unconfirmed',
    });
    expect(
      notReusable(
        rec({}, t({ last: fail('AssertionError') })),
        'a',
        undefined,
        true,
      ),
    ).toEqual({ kind: 'not reusable: failures off' });
    expect(notReusable(rec({}), 'a')).toBeUndefined();
    expect(notReusable(rec({}), 'b')).toBeUndefined();
  });

  it('puts its words in place of the row sentence for that test only', () => {
    const d = decision({
      reasons: { a: [{ kind: 'not reusable' }], b: [{ kind: 'not reusable' }] },
    });
    expect(
      testLines(d, ['a', 'b'], undefined, true, (id) =>
        id === 'a' ? { kind: 'not reusable: flaky' } : undefined,
      ),
    ).toEqual([
      '"a": last result cannot be reused: it is flaky (it gave another result on the same inputs)',
      '"b": last result cannot be reused (it threw, timed out, or is flaky)',
    ]);
  });
});

describe('fileLines and whyLines', () => {
  it('gives one line per file reason, with the environment parts when known', () => {
    const w = {
      file: [
        { kind: 'statement' as const, module: 'relay.ts' },
        { kind: 'load order' as const },
        { kind: 'environment' as const },
      ],
    };
    expect(
      fileLines(w, ['vitest', 'config.pool', 'file tsconfig.json']),
    ).toEqual([
      'a top-level statement of relay.ts changed',
      'load order changed',
      'the environment changed: the vitest version, the test setting pool, tsconfig.json',
    ]);
    expect(fileLines(w)).toEqual([
      'a top-level statement of relay.ts changed',
      'load order changed',
      'the environment changed',
    ]);
  });

  it('takes either answer', () => {
    expect(whyLines({ file: [{ kind: 'marked' }] }, [])).toEqual([
      'always runs (marked)',
    ]);
    expect(
      whyLines(decision({ reasons: { a: [{ kind: 'marked' }] } }), ['a']),
    ).toEqual(['"a": always runs (marked)']);
  });

  it('words the line of a run that steps aside', () => {
    expect(asideLine({ kind: 'coverage' })).toBe(
      'alibi steps aside for this run (coverage is on): every test runs and nothing is kept.',
    );
    expect(
      otherWords({ kind: 'project aside', project: '', why: 'it typechecks' }),
    ).toBe(
      'alibi steps aside for this project (it typechecks): its tests all run and nothing of it is kept.',
    );
  });
});
