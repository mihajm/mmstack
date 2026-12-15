import { join } from 'node:path';
import {
  envChanges,
  parse,
  places,
  realPath as real,
  type Building,
  type Built,
  type Finished,
  type Inside,
  type Marking,
  type Opening,
  type Parsed,
  type Platform,
  type ProjectPlatform,
  type Tree,
} from '@mmstack/alibi/addon';
import { PIPELINE, layoutOf, specsOf, underBuilder } from './builder';
import {
  BUILT_FACTS,
  builtFacts,
  instrumentKept,
  instrumentedBefore,
  keeper,
  noteInstrumented,
  type Keeper,
  type Originals,
} from './bundled';
import {
  HANDOVER,
  entryClosure,
  handed,
  handover,
  noteEntry,
  placeOf,
  placedInput,
  placedTree,
  setupClosure,
  unreached,
  type Handoff,
  type Handover,
  type Placed,
} from './placed';
import { builderProject, whyBuilt } from './why.built';
import { builtAside, builtWords } from './words.built';

const ORIGINALS = new WeakMap<ProjectPlatform, Originals>();

/** The name of the add-on this platform is the platform of. */
export const ANGULAR = 'angular';

const BUILT_PARTS: Readonly<Record<string, string>> = {
  ': versions': 'builder versions',
  ': build': 'builder build',
  ': layout': 'the layout of the build: the spec files and what each reaches',
  ': trusted':
    'whether every file the spec files reach is in a package that declares "sideEffects": false',
};

/** The words for this add-on's key parts, by what follows `addon angular` in the part's name. */
export function builtPart(rest: string): string | undefined {
  if (rest.startsWith(' file '))
    return `${rest.slice(' file '.length)}, which the builder's options come from`;
  if (rest.startsWith(': option '))
    return `builder.${rest.slice(': option '.length)}`;
  return Object.hasOwn(BUILT_PARTS, rest) ? BUILT_PARTS[rest] : undefined;
}

/** The options of the builder's add-on, as `angular(options)` takes them. */
export type BuilderOptions = {
  /** Keeps the tool's own marked output of built code in the store, to read back unparsed. Default true. */
  transformCache?: boolean;
};

/** The Angular unit-test builder: it builds the spec files before vitest runs them. */
export const builderPlatform = (options: BuilderOptions = {}): Platform => ({
  claims: (project) => underBuilder(project.vite.config.plugins),
  ownProcess: true,
  firstInstanceOwns: true,
  open(at) {
    const name = at.project.name;
    const h = handed(name);
    if (h === undefined) return builtAside({ kind: 'direct', project: name });
    const specs = [
      ...(h.specs ??
        specsOf(at.project.config.include, at.project.config.root)),
    ];
    const layout = h.layout ?? layoutOf(at.workspace);
    const got = placeOf(at.workspace, specs, {
      project: name,
      layout,
      ...(h.target === undefined ? {} : { target: h.target }),
      ...(h.configuration === undefined
        ? {}
        : { configuration: h.configuration }),
      ...(h.folder === undefined ? {} : { folder: h.folder }),
      handed: h.options,
    });
    if (typeof got !== 'string')
      return opened(at, got, options.transformCache ?? true);
    return builtAside({
      kind: layout === 'angular' ? 'unplaced angular' : 'unplaced',
      project: name,
      missing: got,
    });
  },
  cli(command, files, cwd, io) {
    const placed = builderProject(files, cwd);
    if (placed === undefined) return undefined;
    if (command === 'doctor') {
      io.err(builtWords({ kind: 'doctor builder', project: placed.name }));
      return Promise.resolve(1);
    }
    return whyBuilt(placed, files, cwd, io, [
      { name: ANGULAR, part: builtPart },
    ]);
  },
});

/** Marks the code the builder serves by the original places its map gives, while the tree's originals are known. */
export function builtMarks(o: {
  root: string;
  outputs: string;
  originals(): Originals | undefined;
  /** Where marked output is kept to be read back unparsed; none: nothing is read or kept. */
  keeper: Keeper | undefined;
}): NonNullable<ProjectPlatform['marks']> {
  return (code: string, id: string, i: Marking) => {
    const originals = o.originals();
    if (originals === undefined) return undefined;
    if (instrumentedBefore(id, code)) return null;
    const map = i.map();
    if (map) noteEntry(id, code, map);
    const out =
      map &&
      instrumentKept(
        code,
        id,
        map,
        o.root,
        originals,
        i.stamp(),
        o.keeper,
        o.outputs,
      );
    if (out === undefined) return null;
    noteInstrumented(id, out);
    return { code: out.code, map: out.map };
  };
}

function opened(
  at: Opening,
  placed: Placed,
  transformCache: boolean,
): ProjectPlatform {
  const name = at.project.name;
  const root = real(placed.folder);
  let tree: Tree | undefined;
  let pre: Inside | undefined;
  let keyedInside: Inside | undefined;
  const kept = transformCache ? keeper(at.folder) : undefined;

  /** What the transform of built code asks of the tree: the original files' texts, units and bindings. */
  const originals = (texts: ReadonlyMap<string, string>): Originals => {
    const t = () => tree!;
    const parsed = new Map<string, Parsed | undefined>();
    const parsedOf = (path: string) => {
      if (!parsed.has(path))
        parsed.set(path, parse(path, texts.get(path) ?? ''));
      return parsed.get(path);
    };
    return {
      text: (path) => {
        const s = t().p.files.get(path);
        return s === undefined || s === 'does not parse'
          ? undefined
          : texts.get(path);
      },
      fn: (key) => {
        const cut = key.lastIndexOf(':');
        return (
          t().fnAt(key.slice(0, cut), Number(key.slice(cut + 1))) !==
            undefined || t().suiteBody.has(key)
        );
      },
      shell: (path, offset) => {
        const p = parsedOf(path);
        return p && t().classAt(path, offset, places(p));
      },
      watchedKey: (path, name) => t().watchedKey(path, name),
      spec: (path) => t().p.specs.includes(path),
      template: (path) =>
        [...(t().p.named?.values() ?? [])].some((r) => r.path === path),
    };
  };

  /** What the step before the build needs of this run to decide the next one without it. */
  const handoverOf = (h: Handoff, i: Finished): Handover | undefined => {
    const s = i.settings;
    if (
      pre === undefined ||
      keyedInside === undefined ||
      h.outside === undefined ||
      h.parts === undefined
    )
      return undefined;
    const vite = at.project.vite.config;
    const dir =
      vite.envDir === false ? undefined : String(vite.envDir ?? vite.root);
    const mode = String(vite.mode);
    return {
      outside: h.outside,
      parts: h.parts,
      envFiles: (dir === undefined
        ? []
        : ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]
      ).map((f) => [join(dir!, f), i.hashes.hash(join(dir!, f))]),
      env: i.env,
      pre,
      inside: keyedInside,
      triggers: [...(at.project.config.forceRerunTriggers ?? [])],
      version: at.version,
      globals: at.project.config.globals,
      settings: {
        cacheFailures: s.cacheFailures,
        testOutput: s.testOutput,
        wholeFile: [...s.wholeFile],
        alwaysRun: [...s.alwaysRun],
        shadow: s.shadow !== 'off',
        steps: Object.keys(s.before).length + Object.keys(s.after).length,
      },
      settingsFile: i.settingsFile ?? null,
      shares: i.shares,
      part: i.part,
    };
  };

  const self: ProjectPlatform = {
    root: placed.folder,
    pipeline: PIPELINE,
    facts: BUILT_FACTS,
    keysTransforms: false,
    reportsOutside: false,
    borrow(owner) {
      const o = ORIGINALS.get(owner);
      if (o !== undefined) ORIGINALS.set(self, o);
    },
    async build(i: Building): Promise<Built | undefined> {
      const got = await placedTree({
        name,
        root,
        placed,
        how: { globals: at.project.config.globals, edges: i.edges },
        version: at.version,
        summaries: i.summaries(),
        ctx: i.ctx,
        store: at.store,
        env: () => {
          if (i.ctx === undefined) return '';
          pre = i.inside();
          return i.key();
        },
        base: (src) => i.pipeline(src),
        measure: (parts) => i.measure(parts),
      });
      if (!got.resolver) return { tree: got.tree, resolver: false };
      tree = got.tree;
      ORIGINALS.set(self, originals(got.texts));
      return {
        tree: got.tree,
        resolver: true,
        hashes: got.hashes,
        ...(got.resolved === undefined ? {} : { resolved: got.resolved }),
        ms: got.ms,
      };
    },
    marks: builtMarks({
      root,
      outputs: at.project.config.root,
      originals: () => ORIGINALS.get(self),
      keeper: kept,
    }),
    key: (t) => placedInput(placed, root, t),
    keyed(env, inside) {
      keyedInside = inside;
      const h = handed(name);
      if (h?.expected === undefined || h.expected === env.key) return undefined;
      const was = handover(at.folder, name)?.env;
      return builtWords({
        kind: 'inside moved',
        project: name,
        parts: was === undefined ? [] : envChanges(was, env),
        addons: [{ name: ANGULAR, part: builtPart }],
      });
    },
    absent: () => handed(name)?.unbuilt,
    owed(moduleIds) {
      const h = handed(name);
      if (h !== undefined) h.owed = moduleIds;
    },
    opaque: (moduleId) =>
      [
        ...(entryClosure(moduleId, at.project.config.root) ?? []),
        ...setupClosure(
          at.project.config.setupFiles ?? [],
          at.project.config.root,
        ),
      ].some((id) => (builtFacts(id)?.unmarked.length ?? 0) > 0),
    refuses(key, moduleId, t) {
      const source = unreached(
        t,
        root,
        key,
        moduleId,
        at.project.config.setupFiles ?? [],
        at.project.config.root,
      );
      if (source === undefined) return builtWords({ kind: 'bundle not seen' });
      return source === null
        ? undefined
        : builtWords({ kind: 'not reached', source });
    },
    finished(i) {
      const h = handed(name);
      const made = h && handoverOf(h, i);
      if (made) at.folder.write(HANDOVER(name), JSON.stringify(made));
    },
  };
  return self;
}
