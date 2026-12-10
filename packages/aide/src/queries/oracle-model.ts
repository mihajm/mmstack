// A small generated TypeScript project for the oracle test (oracle.spec.ts): files as lists of
// statements drawn from the shapes that make incremental refresh hard (imports, barrels, re-exports,
// namespace imports that escape into values, import types, tokens), and edits on them.
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import fc from 'fast-check';

export const NAMES = ['A', 'B', 'C'] as const;
export const FILES = [
  'a',
  'b',
  'c',
  'barrel',
  'd',
  'd/index',
  'd/x',
  'e',
] as const;
const NS = ['n1', 'n2'] as const;

type Name = (typeof NAMES)[number];
type File = (typeof FILES)[number];
type Ns = (typeof NS)[number];

/** A module specifier: through the `@/` path alias, or relative to the importing file. */
export interface Target {
  readonly file: File;
  readonly relative: boolean;
}

export type Expr =
  | { readonly e: 'lit' }
  | { readonly e: 'ref' | 'call'; readonly n: Name }
  | { readonly e: 'ns'; readonly ns: Ns; readonly n: Name }
  | { readonly e: 'prop' | 'callProp'; readonly a: Name; readonly b: Name };

export type Stmt =
  | {
      readonly k: 'const' | 'fn' | 'class';
      readonly n: Name;
      readonly x: Expr;
      readonly exp: boolean;
    }
  | {
      readonly k: 'iface' | 'type';
      readonly n: Name;
      readonly x: Expr;
      readonly exp: boolean;
    }
  | {
      readonly k: 'import';
      readonly n: Name;
      readonly as: Name | null;
      readonly from: Target;
    }
  | {
      readonly k: 'importNs' | 'exportNs';
      readonly ns: Ns;
      readonly from: Target;
    }
  | { readonly k: 'reexportAll'; readonly from: Target }
  | {
      readonly k: 'reexport';
      readonly n: Name;
      readonly as: Name | null;
      readonly from: Target;
    }
  | { readonly k: 'exportList'; readonly n: Name; readonly as: Name | null }
  | { readonly k: 'escape' | 'escapeFn'; readonly n: Name; readonly ns: Ns }
  | {
      readonly k: 'importType' | 'dynImport';
      readonly n: Name;
      readonly q: Name | null;
      readonly from: Target;
    }
  | { readonly k: 'token'; readonly n: Name }
  | { readonly k: 'inject' | 'provide'; readonly n: Name; readonly t: Name }
  | {
      readonly k: 'importTypeOnly' | 'importDefault';
      readonly n: Name;
      readonly from: Target;
    }
  | { readonly k: 'exportTypeList' | 'exportDefault'; readonly n: Name }
  | { readonly k: 'enum'; readonly n: Name; readonly exp: boolean }
  | {
      readonly k: 'namespace';
      readonly n: Name;
      readonly x: Expr;
      readonly exp: boolean;
    }
  | {
      readonly k: 'destructure';
      readonly n: Name;
      readonly a: Name | Ns;
      readonly b: Name;
    }
  /**
   * Lazy loads: stepped into in place (`then`, `await`), handed on whole (`whole`), or a load of the
   * file itself stepped into beside a static reference to the same name (`mixed`).
   */
  | {
      readonly k: 'lazy';
      readonly n: Name;
      readonly q: Name;
      readonly via: 'then' | 'await' | 'whole' | 'mixed';
      readonly from: Target;
    }
  /** A doc comment (it leads the next statement), top-level code that is not a declaration. */
  | { readonly k: 'doc'; readonly t: 'one' | 'two' }
  | { readonly k: 'loose' | 'defaultExpr' | 'defaultFn'; readonly x: Expr }
  /** Imports and re-exports from the package `@acme/kit` (exports A, B, C and a default). */
  | {
      readonly k: 'importPkg' | 'reexportPkg';
      readonly n: Name;
      readonly as: Name | null;
    }
  | { readonly k: 'importPkgNs'; readonly ns: Ns }
  /** Provider entries of every kind, and a token with a default factory. */
  | {
      readonly k: 'provideAs';
      readonly n: Name;
      readonly t: Name;
      readonly v: Name;
      readonly use: 'useValue' | 'useClass' | 'useFactory' | 'useExisting';
      readonly multi: boolean;
    }
  | { readonly k: 'tokenFactory'; readonly n: Name; readonly v: Name };

const name = fc.constantFrom(...NAMES);
const target = fc.record({
  file: fc.constantFrom(...FILES),
  relative: fc.boolean(),
});
const ns = fc.constantFrom(...NS);
const orNull = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: null });

const expr: fc.Arbitrary<Expr> = fc.oneof(
  fc.constant({ e: 'lit' as const }),
  fc.record({ e: fc.constantFrom('ref' as const, 'call' as const), n: name }),
  fc.record({ e: fc.constant('ns' as const), ns, n: name }),
  fc.record({
    e: fc.constantFrom('prop' as const, 'callProp' as const),
    a: name,
    b: name,
  }),
);

export const stmt: fc.Arbitrary<Stmt> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constantFrom('const' as const, 'fn' as const, 'class' as const),
      n: name,
      x: expr,
      exp: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constantFrom('iface' as const, 'type' as const),
      n: name,
      x: expr,
      exp: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant('import' as const),
      n: name,
      as: orNull(name),
      from: target,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constantFrom('importNs' as const, 'exportNs' as const),
      ns,
      from: target,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('reexportAll' as const),
      from: target,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('reexport' as const),
      n: name,
      as: orNull(name),
      from: target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('exportList' as const),
      n: name,
      as: orNull(name),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constantFrom('escape' as const, 'escapeFn' as const),
      n: name,
      ns,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constantFrom('importType' as const, 'dynImport' as const),
      n: name,
      q: orNull(name),
      from: target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ k: fc.constant('token' as const), n: name }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constantFrom('importTypeOnly' as const, 'importDefault' as const),
      n: name,
      from: target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constantFrom('exportTypeList' as const, 'exportDefault' as const),
      n: name,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('enum' as const),
      n: name,
      exp: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('namespace' as const),
      n: name,
      x: expr,
      exp: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('lazy' as const),
      n: name,
      q: name,
      via: fc.constantFrom(
        'then' as const,
        'await' as const,
        'whole' as const,
        'mixed' as const,
      ),
      from: target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('destructure' as const),
      n: name,
      a: fc.constantFrom<Name | Ns>(...NAMES, ...NS),
      b: name,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constantFrom('inject' as const, 'provide' as const),
      n: name,
      t: name,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('doc' as const),
      t: fc.constantFrom('one', 'two'),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constantFrom(
        'loose' as const,
        'defaultExpr' as const,
        'defaultFn' as const,
      ),
      x: expr,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constantFrom('importPkg' as const, 'reexportPkg' as const),
      n: name,
      as: orNull(name),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ k: fc.constant('importPkgNs' as const), ns }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('provideAs' as const),
      n: name,
      t: name,
      v: name,
      use: fc.constantFrom(
        'useValue' as const,
        'useClass' as const,
        'useFactory' as const,
        'useExisting' as const,
      ),
      multi: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('tokenFactory' as const),
      n: name,
      v: name,
    }),
  },
);

export type Op =
  | {
      readonly op: 'set';
      readonly f: number;
      readonly i: number;
      readonly s: Stmt;
    }
  | { readonly op: 'insert'; readonly f: number; readonly s: Stmt }
  | { readonly op: 'remove'; readonly f: number; readonly i: number }
  | {
      readonly op: 'addFile';
      readonly file: File;
      readonly stmts: readonly Stmt[];
    }
  | { readonly op: 'deleteFile'; readonly f: number }
  | { readonly op: 'touch'; readonly f: number }
  | {
      readonly op: 'move';
      readonly f: number;
      readonly i: number;
      readonly to: File;
    }
  /** Renames in place: a declaration, or one name of an import or re-export, keeping the statement. */
  | {
      readonly op: 'rename';
      readonly f: number;
      readonly i: number;
      readonly n: Name;
      readonly as: boolean;
    };

const index = fc.nat({ max: 50 });
export const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('rename' as const),
      f: index,
      i: index,
      n: name,
      as: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('set' as const),
      f: index,
      i: index,
      s: stmt,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('insert' as const),
      f: index,
      s: stmt,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('remove' as const),
      f: index,
      i: index,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('addFile' as const),
      file: fc.constantFrom(...FILES),
      stmts: fc.array(stmt, { maxLength: 4 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constantFrom('deleteFile' as const, 'touch' as const),
      f: index,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('move' as const),
      f: index,
      i: index,
      to: fc.constantFrom(...FILES),
    }),
  },
);

export type Model = ReadonlyMap<File, readonly Stmt[]>;

const all = (file: File): Stmt => ({
  k: 'reexportAll',
  from: { file, relative: false },
});

export const model: fc.Arbitrary<Model> = fc
  .array(
    fc.tuple(
      fc.constantFrom(...FILES),
      fc.array(stmt, { minLength: 1, maxLength: 6 }),
    ),
    {
      minLength: 2,
      maxLength: 6,
    },
  )
  .map((entries) => {
    // A spine of barrels in every project, so that chains of re-exports (and their conflicts) are common.
    const m = new Map(entries);
    if (!m.has('barrel')) m.set('barrel', [all('c'), all('d')]);
    if (!m.has('d/index')) m.set('d/index', [all('d/x'), all('e')]);
    return m;
  });

const pathOf = (file: File) => `src/${file}.ts`;

const specOf = (from: File, to: Target) => {
  const file = to.file === 'd/index' ? 'd' : to.file;
  if (!to.relative) return `@/${file}`;
  const rel = relative(dirname(pathOf(from)), `src/${file}`);
  return rel.startsWith('.') ? rel : `./${rel}`;
};

const exprText = (x: Expr): string => {
  switch (x.e) {
    case 'lit':
      return '1';
    case 'ref':
      return x.n;
    case 'call':
      return `${x.n}()`;
    case 'ns':
      return `${x.ns}.${x.n}`;
    case 'prop':
      return `${x.a}.${x.b}`;
    case 'callProp':
      return `${x.a}().${x.b}`;
  }
};

const typeText = (x: Expr): string =>
  x.e === 'lit'
    ? 'number'
    : x.e === 'ns'
      ? `${x.ns}.${x.n}`
      : x.e === 'ref'
        ? x.n
        : `typeof ${exprText(x)}`;

const ex = (on: boolean) => (on ? 'export ' : '');
const as = (n: Name | null) => (n ? ` as ${n}` : '');

export const render = (file: File, s: Stmt): string => {
  switch (s.k) {
    case 'const':
      return `${ex(s.exp)}const ${s.n} = ${exprText(s.x)};`;
    case 'fn':
      return `${ex(s.exp)}function ${s.n}() { return ${exprText(s.x)}; }`;
    case 'class':
      return `${ex(s.exp)}class ${s.n} { v = ${exprText(s.x)}; }`;
    case 'iface':
      return `${ex(s.exp)}interface ${s.n} { v: ${typeText(s.x)} }`;
    case 'type':
      return `${ex(s.exp)}type ${s.n} = ${typeText(s.x)};`;
    case 'import':
      return `import { ${s.n}${as(s.as)} } from '${specOf(file, s.from)}';`;
    case 'importNs':
      return `import * as ${s.ns} from '${specOf(file, s.from)}';`;
    case 'exportNs':
      return `export * as ${s.ns} from '${specOf(file, s.from)}';`;
    case 'reexportAll':
      return `export * from '${specOf(file, s.from)}';`;
    case 'reexport':
      return `export { ${s.n}${as(s.as)} } from '${specOf(file, s.from)}';`;
    case 'exportList':
      return `export { ${s.n}${as(s.as)} };`;
    case 'escape':
      return `export const ${s.n} = ${s.ns};`;
    case 'escapeFn':
      return `export function ${s.n}() { return ${s.ns}; }`;
    case 'importType':
      return `export type ${s.n} = typeof import('${specOf(file, s.from)}')${s.q ? `.${s.q}` : ''};`;
    case 'dynImport':
      return `export const ${s.n} = import('${specOf(file, s.from)}');`;
    case 'token':
      return `export const ${s.n} = new InjectionToken<string>('${s.n}');`;
    case 'inject':
      return `export function ${s.n}() { return inject(${s.t}); }`;
    case 'provide':
      return `export const ${s.n} = [{ provide: ${s.t}, useValue: 1 }];`;
    case 'importTypeOnly':
      return `import type { ${s.n} } from '${specOf(file, s.from)}';`;
    case 'importDefault':
      return `import ${s.n} from '${specOf(file, s.from)}';`;
    case 'exportTypeList':
      return `export type { ${s.n} };`;
    case 'exportDefault':
      return `export default ${s.n};`;
    case 'enum':
      return `${ex(s.exp)}enum ${s.n} { X }`;
    case 'namespace':
      return `${ex(s.exp)}namespace ${s.n} { export const v = ${exprText(s.x)}; }`;
    case 'lazy': {
      const load = `import('${specOf(file, s.from)}')`;
      if (s.via === 'then')
        return `export const ${s.n} = () => ${load}.then((m) => m.${s.q});`;
      // `mixed` loads the file itself, so the static name and the stepped one can be the same declaration.
      const self = `import('${specOf(file, { file, relative: true })}')`;
      if (s.via === 'mixed')
        return `export const ${s.n} = () => [${s.q}, ${self}.then((m) => m.${s.q})];`;
      if (s.via === 'await')
        return `export const ${s.n} = async () => (await ${load}).${s.q};`;
      return `export const ${s.n} = () => ${load}.then((m) => m);`;
    }
    case 'destructure':
      return `export const { ${s.b}: ${s.n} } = ${s.a};`;
    case 'doc':
      return `/** Doc ${s.t}.\n *\n * More. */`;
    case 'loose':
      return `void (${exprText(s.x)});`;
    case 'defaultExpr':
      return `export default [${exprText(s.x)}];`;
    case 'defaultFn':
      return `export default function () { return ${exprText(s.x)}; }`;
    case 'importPkg':
      return `import { ${s.n}${as(s.as)} } from '@acme/kit';`;
    case 'reexportPkg':
      return `export { ${s.n}${as(s.as)} } from '@acme/kit';`;
    case 'importPkgNs':
      return `import * as ${s.ns} from '@acme/kit';`;
    case 'provideAs': {
      const value = s.use === 'useFactory' ? `() => ${s.v}` : s.v;
      return `export const ${s.n} = [{ provide: ${s.t}, ${s.use}: ${value}${s.multi ? ', multi: true' : ''} }];`;
    }
    case 'tokenFactory':
      return `export const ${s.n} = new InjectionToken<unknown>('${s.n}', { factory: () => ${s.v} });`;
  }
};

const HEADER = "import { InjectionToken, inject } from '@angular/core';";

export const textOf = (file: File, stmts: readonly Stmt[]) =>
  [HEADER, ...stmts.map((s) => render(file, s)), ''].join('\n');

const declared = (s: Stmt): Name | undefined =>
  'n' in s &&
  [
    'const',
    'fn',
    'class',
    'iface',
    'type',
    'escape',
    'escapeFn',
    'importType',
    'dynImport',
    'token',
    'inject',
    'provide',
    'enum',
    'namespace',
    'lazy',
    'provideAs',
    'tokenFactory',
  ].includes(s.k)
    ? s.n
    : undefined;

/** Applies an edit; returns the new model. Indexes wrap around, so every op applies to something. */
export const apply = (m: Model, o: Op): Model => {
  const next = new Map(m);
  const files = [...m.keys()];
  const pick = (f: number) => files[f % Math.max(files.length, 1)];
  if (o.op === 'addFile') {
    next.set(o.file, o.stmts);
    return next;
  }
  const file = pick(o.f);
  if (!file) return next;
  const stmts = [...(m.get(file) ?? [])];
  if (o.op === 'deleteFile') next.delete(file);
  else if (o.op === 'touch') next.set(file, stmts);
  else if (o.op === 'insert') next.set(file, [...stmts, o.s]);
  else if (stmts.length) {
    const i = o.i % stmts.length;
    const s = stmts[i] as Stmt;
    if (o.op === 'set') stmts[i] = o.s;
    else if (o.op === 'rename') {
      if (o.as && 'ns' in s)
        stmts[i] = { ...s, ns: s.ns === 'n1' ? 'n2' : 'n1' } as Stmt;
      else if (o.as && 'as' in s)
        stmts[i] = { ...s, as: s.as ? null : o.n } as Stmt;
      else if ('n' in s) stmts[i] = { ...s, n: o.n } as Stmt;
    } else stmts.splice(i, 1);
    if (o.op === 'move') {
      // The declaration moves to another file and the old file re-exports it from there.
      const n = declared(s);
      if (n && o.to !== file) {
        stmts.splice(i, 0, {
          k: 'reexport',
          n,
          as: null,
          from: { file: o.to, relative: false },
        });
        next.set(o.to, [
          ...(next.get(o.to) ?? []),
          { ...s, exp: true } as Stmt,
        ]);
      } else stmts.splice(i, 0, s);
    }
    next.set(file, stmts);
  }
  return next;
};

export const TSCONFIG = JSON.stringify({
  compilerOptions: {
    lib: ['ES2024'],
    module: 'ESNext',
    moduleResolution: 'Bundler',
    noEmit: true,
    strict: true,
    target: 'ES2024',
    types: [],
    paths: {
      '@/*': ['./src/*'],
      '@angular/core': ['./vendor/@angular/core/index.ts'],
    },
  },
  include: ['src/**/*.ts'],
});

/** The file an op touches without changing it, if it is a touch. */
export const touched = (m: Model, o: Op): string | undefined => {
  if (o.op !== 'touch') return undefined;
  const files = [...m.keys()];
  return files[o.f % Math.max(files.length, 1)];
};

/**
 * Writes the model under `root`: files whose text changed (and `touch`, rewritten unchanged), and
 * removes files no longer in it.
 */
export const writeModel = (
  root: string,
  before: Model | undefined,
  after: Model,
  touch?: string,
) => {
  for (const [file, stmts] of after) {
    const text = textOf(file, stmts);
    const same =
      before?.has(file) && textOf(file, before.get(file) ?? []) === text;
    if (same && file !== touch) continue;
    mkdirSync(dirname(join(root, pathOf(file))), { recursive: true });
    writeFileSync(join(root, pathOf(file)), text);
  }
  for (const file of before?.keys() ?? []) {
    if (!after.has(file)) unlinkSync(join(root, pathOf(file)));
  }
};

/** The package the generated projects import, under node_modules (outside every project). */
export const writePackage = (root: string) => {
  const dir = join(root, 'node_modules', '@acme', 'kit');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    '{ "name": "@acme/kit", "types": "index.d.ts" }',
  );
  writeFileSync(
    join(dir, 'index.d.ts'),
    'export declare const A: 1;\nexport declare function B(): 2;\nexport declare class C { v: 3 }\ndeclare const d: 4;\nexport default d;\n',
  );
};

export const removeAll = (root: string) =>
  rmSync(root, { recursive: true, force: true });
