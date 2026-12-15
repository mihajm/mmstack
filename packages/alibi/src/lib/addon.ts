/** The surface add-ons are written against; not yet stable. */
import type { TestProject } from 'vitest/node';
import type { EnvInput, EnvKey, Hasher } from './envkey';
import type { Parsed } from './parse';
import type { Kept, Pipeline } from './resolve';
import type { Context, Summaries } from './run';
import type { Resolved } from './settings';
import type { Store } from './store';
import type { FileSummary } from './summary';
import type { Tree, TreeFacts } from './tree';
import type { Io } from './why';

export {
  SOURCE_FACTS,
  tree,
  type Hazard,
  type Layout,
  type LayoutFile,
  type Project,
  type Target,
  type Tree,
  type TreeFacts,
} from './tree';
export { child, items, places, specifiers, type FileSummary } from './summary';
export { parse, type Parsed } from './parse';
export {
  RELATIVE,
  resolveAll,
  type Answer,
  type Kept,
  type Pipeline,
} from './resolve';
export {
  TOOL_DIR,
  contextOf,
  globsOf,
  keyOf,
  listed,
  listing,
  namedFiles,
  planFile,
  real as realPath,
  relativeOnly,
  stored,
  summarized,
  unstored,
  type Context,
  type FilePlanIn,
  type Globs,
  type Previewed,
  type Summaries,
  type Summarizing,
} from './run';
export { disk, type Disk } from './disk';
export {
  CORE_ENTRIES,
  addonKey,
  envChanges,
  envKey,
  extendsOf,
  hasher,
  plain,
  readJsonc,
  toolPart,
  type EnvInput,
  type EnvKey,
  type Hasher,
} from './envkey';
export { VERSION } from './plugin';
export { FORMAT, Store, fresh, serialize, storeDir, type Entry } from './store';
export { cachedSummary, dropLogs, injectTree, rebuildTree } from './report';
export { reason, whyText } from './why.text';
export type { Io } from './why';
export type { Plan } from './decide';
export { settingsFiles, type Resolved } from './settings';
export { settingsRoot } from './workspace';
export {
  hitCall,
  instrumentCounted,
  specifierOf,
  type Names,
} from './instrument';
export { insertions } from './sourcemap';
export { declaredBy, scope, type Scope } from './scope';
export { FUNCTIONS, POSITIONS, isNode, standIn, type Node } from './normal';
export { partShown, type Row, type Status } from './words';

/** A source map as a pipeline holds it. */
export type SourceMap = {
  sources: readonly (string | null)[];
  sourcesContent?: readonly (string | null)[];
  mappings: string;
  sourceRoot?: string;
};

/** What a project lists under `addons`. A plain object; the function that makes it takes the add-on's options. */
export type Addon = {
  /** Lower-case letters, digits and `-`. Unique in a project's list: it names the add-on's key parts and store folder. */
  name: string;
  /** The folder of the add-on's own modules as loaded, and the modules it is loaded through (no extension). */
  tool?: { dir: string; entries: readonly string[] };
  platform?: Platform;
  edges?: Edges;
  /** The add-on's words for its own key parts, for the line that says what of the environment changed. */
  part?(name: string): string | undefined;
};

/** How a run that is not "vitest loads the project's source from disk" is put together. */
export type Platform = {
  /** Whether this platform answers for the project. Asked first, from what vitest holds; reads no file. */
  claims(project: TestProject): boolean;
  /** Each project of this platform runs in a process of its own and they share one store: its workspace-wide files are kept per project. */
  ownProcess: boolean;
  /** vitest configures a project of this platform twice with one plugin list: the first instance of the tool owns it, the second does nothing. */
  firstInstanceOwns: boolean;
  /** Opens the platform for one project of one invocation. A string: why it cannot, a full sentence; the tool steps aside with it. */
  open(at: Opening): ProjectPlatform | string;
  /**
   * `alibi why` and `alibi doctor`, before any vitest instance exists. Not `async`: it answers `undefined` at
   * once when the files are not a project of this platform, else the promise of the exit code.
   */
  cli?(
    command: 'why' | 'doctor',
    files: readonly string[],
    cwd: string,
    io: Io,
  ): Promise<number> | undefined;
};

export type Opening = {
  project: TestProject;
  /** The workspace root, a real path. */
  workspace: string;
  /** The tool's version, as the plugin was given it. */
  version: string;
  /** Goes with the builder's code. */
  store: Store;
  /** This add-on's own folder of the store. */
  folder: Folder;
};

export type ProjectPlatform = {
  /** The project's root: every key of the tree is a path from it. The core makes it a real path. */
  root: string;
  /** The value of the key part `pipeline`. */
  pipeline: string;
  /** What the tree, the recording and the decision must know of how this platform loads modules. */
  facts: TreeFacts;
  /** vitest's own transform cache may key this project's files by the tool's answers. */
  keysTransforms: boolean;
  /** A change in a file outside the root is this project's to report as "no test covers it". */
  reportsOutside: boolean;

  /** A second instance takes what the owner instance's platform of the same project built. */
  borrow?(owner: ProjectPlatform): void;
  /** Builds the project's tree. `undefined`: it built nothing, and the tree is made the first time it is asked for. */
  build(i: Building): Promise<Built | undefined>;
  /**
   * Marks code this platform serves in place of source. `undefined`: it has nothing to key the code by now,
   * and the tool marks the code as source. `null`: the code is left as it is.
   */
  marks?(
    code: string,
    id: string,
    i: Marking,
  ): { code: string; map: object } | null | undefined;

  /** This platform's parts of the environment key. */
  key?(tree: Tree | undefined): KeyBlock;
  /**
   * Told the project's key once it is made, and what of it the run itself knew. A string: nothing stored of
   * the project is used in this invocation, and the string is said once.
   */
  keyed?(env: EnvKey, inside: Inside): string | undefined;

  /** The spec files of the project vitest was not handed: the run reports each from the store when it can. */
  absent?(): readonly string[] | undefined;
  /** Told which of `absent` the run could not report from the store. */
  owed?(moduleIds: string[]): void;

  /** Some code the file loaded could not be marked for the bindings it reads and writes: its recording is opaque. */
  opaque?(moduleId: string): boolean;
  /** Why no entry of this file may be kept, a full sentence part (it follows "<file>: "); `undefined`: it may. */
  refuses?(key: string, moduleId: string, tree: Tree): string | undefined;
  /** After the project's key and answers are written, at the end of a run that kept things. */
  finished?(i: Finished): void;
};

/** The part of the key's input the run itself knows, as JSON keeps it. */
export type Inside = Omit<EnvInput, 'addons'>;

export type Building = {
  /** The invocation's shared walk and hashes; none while the tool stands aside or only records. */
  ctx: Context | undefined;
  /** Asked each time it is needed: it answers none once the tool stands aside. */
  summaries(): Summaries | undefined;
  /** The key the kept answers are valid under, made before the tree; `''` without `ctx`. */
  key(): string;
  /** What that key was made of inside the run. */
  inside(): Inside;
  /** How vitest's own pipeline resolves a package; none when the run cannot say. */
  pipeline(
    summaryOf: (path: string) => FileSummary | undefined,
  ): Pipeline | undefined;
  measure(parts: Record<string, number>): void;
  /** The edges hook of each add-on the project lists, in order of the add-on's name: the build summarizes with them and fills the named files through `namedFiles`. */
  edges: readonly Edges[];
};

export type Built = {
  tree: Tree;
  /** `false`: no pipeline answers packages, only relative imports were followed, and the tool steps aside. */
  resolver: boolean;
  /** The hash each file's summary is kept by, by the file's key. */
  hashes?: Map<string, string>;
  resolved?: { kept: Kept; listing: string };
  ms?: number;
};

export type Marking = {
  /** The combined source map of the code, as the pipeline has it. */
  map(): SourceMap | undefined;
  /** The tool's version and the hash of its own modules: marked code kept under another is not read back. Asked only when needed: it reads the tool's files once. */
  stamp(): string;
};

export type Finished = {
  env: EnvKey;
  hashes: Hasher;
  settings: Resolved;
  /** The name of the root settings file the run loaded, as `settingsFiles` gives it; none when there was none. */
  settingsFile: string | undefined;
  shares: boolean;
  part: boolean;
};

/** Files a module depends on that neither its imports nor a plugin's reads show. */
export type Edges = {
  /** Changes when what `names` reads changes: it is part of the hash a file's summary is kept by. */
  id: string;
  /** From the parse alone: the names as written, each once, in file order; `unreadable` when one cannot be read from the text. `undefined`: the module names none. */
  names(parsed: Parsed): { names: string[]; unreadable: boolean } | undefined;
  /** One named file, from disk now. `from`: the naming file's key. `undefined` is never answered: a file that is not there has `hash: 'absent'`. */
  file(root: string, from: string, name: string): NamedFile;
};

/** `opaque`: the file pulls in others the hook does not follow; a module that names it runs whole. */
export type NamedFile = { path: string; hash: string; opaque: boolean };

/** Texts by id, under `<store>/addons/<name>/`, per project when the platform has `ownProcess`. Same format rule as the store. */
export type Folder = {
  read(id: string): string | undefined;
  write(id: string, text: string): void;
  all(): [id: string, text: string][];
  remove(id: string): void;
  /** Removes every file of the folder that does not read as one of its texts. */
  sweep(): void;
};

export type KeyBlock = {
  /** Named parts, hashed by the add-on, in the order given. */
  parts: [name: string, hash: string][];
  /** Files that are parts: by `hash` when given, else by what the file says about loading code (`loading`), else by its bytes. */
  files: { path: string; hash?: string; loading?: boolean }[];
  /** Fields of vitest's config that only choose spec files on this platform: they are no part of the key. */
  drops: string[];
};
