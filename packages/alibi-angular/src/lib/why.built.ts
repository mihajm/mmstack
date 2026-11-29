import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { searchForWorkspaceRoot } from 'vite';
import { angularFile, layoutOf, readText, type Layout } from './builder';
import { before, builderDefaults, decide, withDefaults } from './executor';
import { ownExecutor, targetOf } from './placed';
import {
  realPath as real,
  reason,
  whyText,
  type Addon,
  type Io,
} from '@mmstack/alibi/addon';
import { builtAside, builtWords } from './words.built';

/** A project whose test target runs the Angular builder: its `project.json` or its entry in `angular.json`, and the target. */
type BuilderProject = {
  layout: Layout;
  workspace: string;
  folder: string;
  name: string;
  sourceRoot: string | undefined;
  target: string;
  /** Whether that target runs the step before the build; a target on the builder itself does not. */
  step: boolean;
};

/** The target a project's targets give `alibi why`: the step's own, else `test`, else the first that runs the builder. */
function chosen(
  targets: Record<string, unknown>,
  field: 'executor' | 'builder',
  workspace: string,
  runs: (name: string) => boolean,
): { target: string; step: boolean } | undefined {
  const names = Object.keys(targets).sort().filter(runs);
  const own = names.filter((n) =>
    ownExecutor(
      (targets[n] as Record<string, unknown> | undefined)?.[field],
      workspace,
    ),
  );
  const target = own[0] ?? (names.includes('test') ? 'test' : names[0]);
  return target === undefined
    ? undefined
    : { target, step: own.includes(target) };
}

/**
 * The project of `angular.json` in the nearest folder above `from` that holds one, when no `nx.json` is beside
 * it: the one whose root holds `from`, the longest root first; its name is its key there.
 */
function angularProject(from: string): BuilderProject | undefined {
  let workspace: string | undefined;
  for (let dir = from; workspace === undefined; dir = dirname(dir)) {
    if (angularFile(dir) !== undefined) workspace = dir;
    else if (dirname(dir) === dir) return undefined;
  }
  workspace = real(workspace);
  if (layoutOf(workspace) !== 'angular') return undefined;
  const ws = JSON.parse(readFileSync(angularFile(workspace)!, 'utf8')) as {
    projects?: Record<
      string,
      { root?: unknown; sourceRoot?: unknown } & Record<string, unknown>
    >;
  };
  const at = relative(workspace, real(from)).split('\\').join('/');
  const holds = (root: string) =>
    root === '' || at === root || at.startsWith(`${root.replace(/\/$/, '')}/`);
  const [name, entry] =
    Object.entries(ws.projects ?? {})
      .filter(([, e]) => typeof e.root === 'string' && holds(e.root))
      .sort(
        ([, a], [, b]) => String(b.root).length - String(a.root).length,
      )[0] ?? [];
  if (name === undefined || entry === undefined) return undefined;
  const folder = join(workspace, String(entry.root));
  const targets = (entry['targets'] ?? entry['architect'] ?? {}) as Record<
    string,
    unknown
  >;
  const got = chosen(targets, 'builder', workspace, (n) =>
    Boolean(
      targetOf(workspace, folder, {
        target: n,
        project: name,
        layout: 'angular',
      }),
    ),
  );
  return got === undefined
    ? undefined
    : {
        layout: 'angular',
        workspace,
        folder,
        name,
        sourceRoot:
          typeof entry.sourceRoot === 'string' ? entry.sourceRoot : undefined,
        ...got,
      };
}

/**
 * The project of the nearest `project.json` above the first file given, else above `cwd`, when one of its
 * targets runs the Angular builder or the step before it; in a workspace of the Angular CLI with no `nx.json`,
 * its project in `angular.json`; none otherwise.
 */
export function builderProject(
  files: readonly string[],
  cwd: string,
): BuilderProject | undefined {
  const from = files.length > 0 ? dirname(resolve(cwd, files[0]!)) : cwd;
  const workspace = real(searchForWorkspaceRoot(from));
  if (readText(join(workspace, 'nx.json')) === undefined) {
    const ng = angularProject(from);
    if (ng !== undefined) return ng;
  }
  for (let dir = from; ; dir = dirname(dir)) {
    const r = relative(workspace, dir);
    if (r.startsWith('..')) return undefined;
    let text: string | undefined;
    try {
      text = readFileSync(join(dir, 'project.json'), 'utf8');
    } catch {
      text = undefined;
    }
    if (text !== undefined) {
      const p = JSON.parse(text) as {
        name?: string;
        sourceRoot?: string;
        targets?: Record<string, unknown>;
      };
      const got = chosen(p.targets ?? {}, 'executor', workspace, (n) =>
        Boolean(targetOf(workspace, dir, { target: n })),
      );
      if (got === undefined) return undefined;
      return {
        layout: 'nx',
        workspace,
        folder: dir,
        name: p.name ?? relative(workspace, dir),
        sourceRoot: p.sourceRoot,
        ...got,
      };
    }
    if (r === '') return undefined;
  }
}

/** What the step would decide for the project's target under nx, from its files with the Angular executor's defaults. */
function nxBefore(p: BuilderProject) {
  const target = targetOf(p.workspace, p.folder, { target: p.target });
  const options = withDefaults(target?.options ?? {}, p.workspace);
  return before(
    options,
    {
      root: p.workspace,
      projectName: p.name,
      targetName: p.target,
      projectsConfigurations: {
        projects: {
          [p.name]: {
            root: relative(p.workspace, p.folder),
            ...(p.sourceRoot === undefined ? {} : { sourceRoot: p.sourceRoot }),
          },
        },
      },
    },
    true,
  );
}

/** What the step would decide for the project's target under the Angular CLI, from `angular.json` with the defaults the CLI lays under it. */
function angularBefore(p: BuilderProject) {
  const asked = {
    target: p.target,
    project: p.name,
    layout: 'angular' as const,
  };
  const target = targetOf(p.workspace, p.folder, asked);
  return decide(
    builderDefaults(target?.options ?? {}),
    {
      root: p.workspace,
      layout: 'angular',
      project: p.name,
      folder: relative(p.workspace, p.folder),
      sourceRoot: p.sourceRoot,
      target: p.target,
      configuration: undefined,
      defaults: async (o) => builderDefaults(o),
    },
    true,
  );
}

/** `alibi why` for a project under the builder: the step before the build, without building; `addons` word the key parts. */
export async function whyBuilt(
  p: BuilderProject,
  files: readonly string[],
  cwd: string,
  io: Io,
  addons: readonly Addon[],
): Promise<number> {
  const got = await (p.layout === 'angular' ? angularBefore(p) : nxBefore(p));
  const wanted = new Set(files.map((f) => real(resolve(cwd, f))));
  const keep = (moduleId: string) =>
    wanted.size === 0 || wanted.has(real(moduleId));
  // A target on the builder itself: the run it starts has no step before it, and says so.
  if (!p.step) {
    const specs = (
      got.kind === 'report'
        ? got.files.map((f) => f.moduleId)
        : (got.specs ?? got.files?.map((f) => f.moduleId) ?? [])
    ).filter(keep);
    const why = builtAside({ kind: 'direct', project: p.name });
    for (const line of whyText(
      {
        aside: why,
        files: specs.map((moduleId) => ({
          project: p.name,
          moduleId,
          plan: undefined,
          entry: undefined,
          shares: false,
        })),
      },
      cwd,
    ))
      io.out(line);
    io.out(reason(why));
    return 0;
  }
  if (got.kind === 'report' || got.files !== undefined) {
    const decided = got.files!.filter((f) => keep(f.moduleId));
    for (const line of whyText({ files: decided }, cwd, () => addons))
      io.out(line);
    if (got.untrusted !== undefined)
      io.out(
        builtWords({
          kind: 'why untrusted',
          file: relative(cwd, got.untrusted.file),
          package:
            got.untrusted.package === undefined
              ? undefined
              : relative(cwd, got.untrusted.package),
        }),
      );
    if (got.cycle !== undefined) {
      const shown = (key: string) => relative(cwd, join(real(p.folder), key));
      io.out(
        builtWords({
          kind: 'why cycle',
          files: got.cycle.files.map(shown),
          file: shown(got.cycle.hazard.file),
          line: got.cycle.hazard.line,
          reads: got.cycle.hazard.reads,
          from:
            got.cycle.hazard.from === undefined
              ? undefined
              : shown(got.cycle.hazard.from),
        }),
      );
    }
    io.out(builtWords({ kind: 'why no environment' }));
    return 0;
  }
  const specs = (got.specs ?? []).filter(keep);
  const why = got.reason ?? got.line;
  for (const line of whyText(
    {
      aside: why ?? '',
      files: specs.map((moduleId) => ({
        project: p.name,
        moduleId,
        plan: undefined,
        entry: undefined,
        shares: false,
      })),
    },
    cwd,
  ))
    io.out(line);
  if (why !== undefined) io.out(reason(why));
  io.out(builtWords({ kind: 'why no environment' }));
  return 0;
}
