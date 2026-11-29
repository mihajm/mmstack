import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Step from './executor';
import type { Door, Options, Result, Runner } from './executor';

/** What the step takes of the Angular CLI's builder context. */
type BuilderContext = {
  workspaceRoot: string;
  target?: { project: string; target: string; configuration?: string };
  logger: { error(message: string): void };
  getProjectMetadata(project: string): Promise<Record<string, unknown>>;
};

type Builder = (
  options: Options,
  context: BuilderContext,
) => AsyncIterable<Result>;

type Executor = typeof Step;

const own = createRequire(import.meta.url);
const angularBuild = own.resolve('@angular/build');
const { createBuilder } = createRequire(
  own.resolve('@angular/build/package.json'),
)('@angular-devkit/architect') as {
  createBuilder(run: Builder): unknown;
};

const text = (e: unknown) =>
  typeof e === 'object' && e !== null && 'message' in e
    ? String((e as { message: unknown }).message)
    : String(e);

/** How the step runs the builder under the Angular CLI: the options as the CLI made them, and the Angular builder itself. */
function ngRunner(context: BuilderContext): Runner {
  return {
    root: context.workspaceRoot,
    options: (given) => structuredClone(given),
    async *run(options) {
      const { executeUnitTestBuilder } = (await import(
        pathToFileURL(angularBuild).href
      )) as { executeUnitTestBuilder: Builder };
      yield* executeUnitTestBuilder(options, context);
    },
    sayError: (e) => context.logger.error(text(e)),
  };
}

/** The step's door under the Angular CLI; none when the CLI names no project. */
async function ngDoor(
  context: BuilderContext,
  runner: Runner,
  defaults: (options: Options) => Options,
): Promise<Door | undefined> {
  const t = context.target;
  if (t === undefined) return undefined;
  const meta = await context.getProjectMetadata(t.project);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    ...runner,
    layout: 'angular',
    project: t.project,
    folder: str(meta['root']),
    sourceRoot: str(meta['sourceRoot']),
    target: t.target,
    configuration: t.configuration,
    defaults: async (options) => defaults(options),
  };
}

/** The step's own module: loaded through vite when this file runs from source, whose imports carry no extension. */
async function executor(
  root: string,
): Promise<{ step: Executor; close(): Promise<void> }> {
  if (!import.meta.url.endsWith('.ts'))
    return { step: await import('./executor'), close: async () => {} };
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: false,
    root,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const step = (await server.ssrLoadModule(
    join(dirname(fileURLToPath(import.meta.url)), 'executor.ts'),
  )) as Executor;
  return { step, close: () => server.close() };
}

/** `@mmstack/alibi-angular:unit-test` under the Angular CLI: the step, then the report or the Angular builder. */
async function* unitTest(
  options: Options,
  context: BuilderContext,
): AsyncGenerator<Result> {
  const loaded = await executor(context.workspaceRoot);
  const unnote = loaded.step.noteReads();
  try {
    const runner = ngRunner(context);
    const door = await ngDoor(context, runner, loaded.step.builderDefaults);
    yield* loaded.step.stepThrough(options, runner, door);
  } finally {
    unnote();
    await loaded.close();
  }
}

export default createBuilder(unitTest);
