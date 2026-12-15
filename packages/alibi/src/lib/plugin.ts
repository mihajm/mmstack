import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchForWorkspaceRoot, type Plugin } from 'vite';
import type {} from 'vitest/config';
import type { TestProject } from 'vitest/node';
import type { Addon, SourceMap } from './addon';
import type { Loaded } from './settings';
import { toolNamed } from './envkey';
import { instrument } from './instrument';
import { parse } from './parse';
import { FORMAT, ROOT } from './recorder';
import { parseSettings, type Settings } from './settings';
import {
  addonCall,
  keyOf,
  Session,
  WORDS,
  type Arrival,
  type ProjectState,
  type Resolver,
} from './run';
import type { Tree } from './tree';

export {
  keyOf,
  projectTree,
  relativeOnly,
  type Arrival,
  type Resolver,
} from './run';

export const VERSION = '0.0.0';

/** The project's settings, over the root `alibi.config.ts`. */
export type Options = Settings & {
  /** Internal, not a setting: the tool's own tests resolve imports by hand; without it the run's own resolution is asked. */
  resolve?: Resolver;
  /** Internal, not a setting: the tool's own tests of the recorder record without deciding. */
  internalRecordOnly?: boolean;
};

const INTERNAL = ['resolve', 'internalRecordOnly'];

export type { Settings } from './settings';

export type AlibiPlugin = Plugin & {
  arrivals: Arrival[];
  /** The project's tree, built before the first transform. */
  tree(): Tree | undefined;
};

const here = fileURLToPath(import.meta.url);
const DIR = resolve(here, '..');
const RUNNER = resolve(here, '..', `runner${extname(here)}`);
/** A module of the tool's own folder, whichever: what the worker loads of the tool is never recorded. */
const own = (id: string) => id.startsWith(`${DIR}/`);
const SOURCE = /\.[cm]?[jt]sx?$/;

let stamp: string | undefined;

/** The hash of the tool's own modules: what marks built code changes with them, whatever the version says. */
function toolStamp(): string {
  if (stamp === undefined) {
    const h = createHash('sha256');
    for (const name of readdirSync(DIR).sort())
      if (SOURCE.test(name) && !/\.(spec|support)\./.test(name))
        h.update(`${name}\0`).update(readFileSync(join(DIR, name)));
    stamp = h.digest('hex');
  }
  return stamp;
}

const addonStamps = new Map<string, string>();

/** The hash of an add-on's own files, each by content, or its package's `name@version` when installed. */
export function addonStamp(tool: NonNullable<Addon['tool']>): string {
  const id = [tool.dir, ...tool.entries].join('\0');
  let got = addonStamps.get(id);
  if (got === undefined) {
    const files = toolNamed(tool.dir, tool.entries);
    if (typeof files === 'string') got = files;
    else {
      const h = createHash('sha256');
      for (const [name, f] of files)
        h.update(`${name}\0`).update(readFileSync(f));
      got = h.digest('hex');
    }
    addonStamps.set(id, got);
  }
  return got;
}
const DECLARATION = /\.d\.[cm]?ts$/;
export function refusal(project: string, runner: string): string {
  return (
    `alibi cannot record project "${project}": it already sets a test runner (${runner}). ` +
    'alibi replaces the runner to open and close each test\'s window; remove "runner" from this project to record it.'
  );
}

type Environment = { name: string };

/** The environment vitest imports modules with in its own process (global setup): no recorder runs there. */
const MAIN = '__vitest__';

/** The plugin option's add-ons, when the options are valid and list them; else the root file's list counts. */
function ownAddons(options: Options): readonly Addon[] | undefined {
  try {
    return parseSettings(options, 'plugin options', INTERNAL).addons;
  } catch {
    return undefined;
  }
}

/** The root file's add-ons; a root that cannot be loaded lists none here, and `settle` says its error. */
const rootAddons = async (root: Promise<Loaded>) =>
  (await root.catch(() => undefined))?.settings?.addons ?? [];

export function alibi(options: Options = {}, version = VERSION): AlibiPlugin {
  const resolver = options.resolve;
  const arrivals: Arrival[] = [];
  const states: ProjectState[] = [];

  /** The projects a module of this server or environment belongs to. */
  const sharing = (p: TestProject) =>
    states.filter((s) => s.recorded && s.project.vite === p.vite);
  const ofEnvironment = (env: Environment | undefined, id: string) =>
    states.filter((s) =>
      !s.recorded
        ? false
        : env !== undefined
          ? s.project.vite.environments[env.name] === env
          : id.startsWith(`${s.root}/`),
    );
  const isSpec = (group: ProjectState[], id: string, code: string) =>
    group.some((s) => s.project.matchesTestGlob(id, () => code));

  /**
   * What a file's transform depends on beyond its own text: its marks, and for a CSS module what the
   * pipeline made of it, which holds what it takes from other files; `false` where that is not known.
   */
  const depends = (
    group: ProjectState[],
    id: string,
    code: string,
  ): string | false => {
    const first = group[0];
    if (first === undefined) return JSON.stringify(['alibi', version]);
    if (!first.platform.keysTransforms) return false;
    const key = keyOf(first.root, id);
    const css = group.map((g) => g.cssKey(key));
    if (css.includes(false)) return false;
    const t = first.tree();
    const s = t.p.files.get(key);
    const names =
      s === undefined || s === 'does not parse'
        ? []
        : [...s.tops, ...s.imports.map((i) => i.local)];
    const answers = [...new Set(names)]
      .sort()
      .map((n) => [n, t.watchedKey(key, n) ?? null]);
    const reads = group.some((g) => g.unknownReads.has(key))
      ? 'not known'
      : (t.p.reads?.get(key) ?? []).map((f) => [
          f,
          t.p.resolve.get(`${key}\n${f}`) ?? null,
        ]);
    return JSON.stringify([
      'alibi',
      version,
      FORMAT,
      isSpec(group, id, code),
      answers,
      group.map((g) => g.watchedHash()),
      reads,
      ...(css[0] === undefined ? [] : [css]),
    ]);
  };

  return {
    name: 'alibi',
    enforce: 'pre',
    arrivals,
    tree: () => states[0]?.tree(),
    config(user) {
      const allow = user.server?.fs?.allow;
      return {
        server: {
          fs: {
            allow:
              allow === undefined
                ? [searchForWorkspaceRoot(resolve(user.root ?? '.')), DIR]
                : [DIR],
          },
        },
      };
    },
    async configureVitest({ project: p, vitest, defineCacheKeyGenerator }) {
      const rootFile = Session.rootOf(vitest);
      const addons = ownAddons(options) ?? (await rootAddons(rootFile));
      const byName = (a: Addon, b: Addon) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      const claiming = addons
        .filter((a) => addonCall(a.name, () => a.platform?.claims(p)) === true)
        .sort(byName);
      const answering = claiming.length === 1 ? claiming[0] : undefined;
      // An answering platform may decide before the run, and it sees only its own add-on's files.
      const unseen = addons
        .filter((a) => a !== answering && a.edges !== undefined)
        .sort(byName)[0];
      const unanswered =
        claiming.length > 1
          ? WORDS.claimedTwice(p.name, [claiming[0]!.name, claiming[1]!.name])
          : answering !== undefined && unseen !== undefined
            ? WORDS.unseenEdges(p.name, answering.name, unseen.name)
            : undefined;
      const claimed = unanswered === undefined ? claiming[0] : undefined;
      if (
        claimed?.platform?.firstInstanceOwns === true &&
        Session.existing(vitest)?.states.get(p.name)?.project === p
      )
        return;
      const session = Session.of(
        vitest,
        options.internalRecordOnly === true ? 'record' : 'decide',
        claimed?.platform?.ownProcess === true ? p.name : undefined,
      );
      const state = session.add(
        p,
        arrivals,
        resolver,
        version,
        claimed,
        unanswered,
      );
      states.push(state);
      await session.settle(state, options, INTERNAL);
      if (!state.recorded) return;
      const config = p.config;
      if (config.runner !== undefined && config.runner !== RUNNER)
        throw new Error(refusal(p.name, config.runner));
      config.runner = RUNNER;
      config.includeTaskLocation = true;
      defineCacheKeyGenerator(({ id, sourceCode }) =>
        depends(sharing(p), id, sourceCode),
      );
      await state.build();
      await session.context();
      const root = session.readsRoot();
      if (root !== undefined && state.skipped === undefined)
        p.provide(ROOT as never, root as never);
    },
    transform(code, id) {
      if (id.includes('?') || id.startsWith('\0')) return;
      if (id.includes('/node_modules/') || own(id)) return;
      if (!SOURCE.test(id) || DECLARATION.test(id)) return;
      const env = (this as { environment?: Environment }).environment;
      if (env?.name === MAIN) return;
      const group = ofEnvironment(env, id);
      if (group.some((s) => s.probing)) return;
      const first = group[0];
      const marks = first?.platform.marks;
      if (first !== undefined && marks !== undefined) {
        const out = marks(code, id, {
          map: () =>
            (
              this as { getCombinedSourcemap?: () => SourceMap }
            ).getCombinedSourcemap?.(),
          stamp: () => {
            const tool = first.addon?.tool;
            return [
              version,
              toolStamp(),
              ...(tool === undefined ? [] : [addonStamp(tool)]),
            ].join('\n');
          },
        });
        if (out === null) return;
        if (out !== undefined) return { code: out.code, map: out.map as never };
      }
      const parsed = first && parse(id, code);
      if (first === undefined || parsed === undefined) return;
      const key = keyOf(first.root, id);
      const t = first.tree();
      const summary = t.p.files.get(key);
      if (
        summary !== undefined &&
        summary !== 'does not parse' &&
        summary.coarse
      )
        return;
      const out = instrument(parsed, key, (name) => t.watchedKey(key, name), {
        spec: isSpec(group, id, code),
      });
      if (out === undefined) return;
      return { code: out.code, map: out.map as never };
    },
  };
}
