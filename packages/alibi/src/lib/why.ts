import { existsSync, readdirSync } from 'node:fs';
import { Writable } from 'node:stream';
import { dirname, resolve } from 'node:path';
import { createRunnableDevEnvironment, resolveConfig } from 'vite';
import { createVitest, type Vitest } from 'vitest/node';
import type { Addon } from './addon';
import { doctor, DOCTOR_WORDS } from './doctor';
import { Session } from './run';
import { loadSettings } from './settings';
import { Store, storeDir } from './store';
import { real, whyText, type Io } from './why.text';
import { otherWords } from './words';
import { settingsRoot } from './workspace';

export { whyText, type Io } from './why.text';

const STD: Io = {
  out: (line) => void process.stdout.write(`${line}\n`),
  err: (line) => void process.stderr.write(`${line}\n`),
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * `answer` given the add-ons the root settings file lists, while the file's runtime is open; none when it cannot
 * be loaded, which the run itself then says. The workspace is the one of the first file's folder, else of `cwd`.
 */
const withRootAddons = async (
  cwd: string,
  files: readonly string[],
  answer: (addons: readonly Addon[]) => Promise<number>,
): Promise<number> => {
  const from = files.length > 0 ? dirname(resolve(cwd, files[0]!)) : cwd;
  const loaded = await loadSettings(settingsRoot(from), {
    resolveConfig,
    createRunnableDevEnvironment,
  }).catch(() => undefined);
  try {
    return await answer(loaded?.settings?.addons ?? []);
  } finally {
    await loaded?.close?.();
  }
};

/** The first add-on's answer to a command, when one answers for the files. */
const fromAddons = (
  addons: readonly Addon[],
  command: 'why' | 'doctor',
  files: readonly string[],
  cwd: string,
  io: Io,
): Promise<number> | undefined => {
  for (const a of addons) {
    const got = a.platform?.cli?.(command, files, cwd, io);
    if (got !== undefined) return got;
  }
  return undefined;
};

/** A stream that hands each line written to it on. */
class Lines extends Writable {
  private rest = '';

  constructor(private readonly to: (line: string) => void) {
    super();
  }

  override _write(chunk: Buffer, _e: string, done: () => void) {
    const text = this.rest + chunk.toString();
    const lines = text.split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) this.to(line);
    done();
  }

  override _final(done: () => void) {
    if (this.rest !== '') this.to(this.rest);
    this.rest = '';
    done();
  }
}

/** `alibi <command>`: the exit code. */
export async function main(
  argv: readonly string[],
  cwd: string,
  io: Io = STD,
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'clear' && rest.length === 0) return clear(real(cwd), io);
  if (command === 'why') return why(rest, real(cwd), io);
  if (command === 'doctor')
    return withRootAddons(
      real(cwd),
      rest,
      (addons) =>
        fromAddons(addons, 'doctor', rest, real(cwd), io) ??
        doctor(rest, real(cwd), io),
    );
  io.err(DOCTOR_WORDS.usage);
  return 1;
}

/** Empties the store of the workspace at `cwd`, where a run started there keeps it. */
export function clear(cwd: string, io: Io = STD): number {
  const dir = storeDir(cwd);
  let names: string[] = [];
  try {
    names = existsSync(dir) ? readdirSync(dir) : [];
  } catch {
    names = [];
  }
  if (names.length === 0) {
    io.out(otherWords({ kind: 'no store', dir }));
    return 0;
  }
  new Store(dir).clear();
  io.out(otherWords({ kind: 'cleared', dir }));
  return 0;
}

/**
 * `alibi why [files…]`: what the next `vitest run` in `cwd` would run and why, from the run's own deciding
 * step, without running a test and without writing to the store. In a project an add-on answers for: what
 * the add-on says of the next run.
 */
export function why(
  files: readonly string[],
  cwd: string,
  io: Io = STD,
): Promise<number> {
  return withRootAddons(cwd, files, (addons) => whyOf(addons, files, cwd, io));
}

async function whyOf(
  addons: readonly Addon[],
  files: readonly string[],
  cwd: string,
  io: Io,
): Promise<number> {
  const answered = fromAddons(addons, 'why', files, cwd, io);
  if (answered !== undefined)
    try {
      return await answered;
    } catch (e) {
      io.err(message(e));
      return 1;
    }
  const sink = new Lines(io.out);
  let v: Vitest;
  try {
    v = await createVitest(
      'test',
      { root: cwd, watch: false, run: true, reporters: [] } as never,
      {},
      { stdout: sink, stderr: sink },
    );
  } catch (e) {
    io.err(message(e));
    return 1;
  }
  try {
    const run: string[] = [];
    for (const file of files)
      if ((await v.globTestSpecifications([file])).length > 0) run.push(file);
      else io.err(otherWords({ kind: 'no config runs', file }));
    const unrun = run.length < files.length;
    if (files.length > 0 && run.length === 0) return 1;
    const session = Session.existing(v);
    if (session === undefined) {
      io.err(otherWords({ kind: 'no plugin' }));
      return 1;
    }
    for (const p of v.projects)
      for (const f of p.config.globalSetup ?? []) await p.import(f);
    const got = await session.preview(await v.globTestSpecifications(run));
    const addonsOf = (project: string): readonly Addon[] => {
      const s = session.states.get(project);
      if (s === undefined) return [];
      return s.addon === undefined
        ? s.settings.addons
        : [s.addon, ...s.settings.addons];
    };
    for (const line of whyText(got, cwd, addonsOf)) io.out(line);
    return unrun ? 1 : 0;
  } catch (e) {
    io.err(message(e));
    return 1;
  } finally {
    await v.close();
    sink.end();
  }
}
