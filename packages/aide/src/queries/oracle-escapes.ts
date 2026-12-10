// Generated projects built around a module namespace that escapes into a value, for the oracle: the
// case the general generator (oracle-model.ts) almost never assembles by chance. Two modules a and b
// declare the same names; c imports both as namespaces and lets one out (`export const A = n1;`, or a
// function returning it); d/x reads properties through what c exports, directly or through the barrel;
// e reads them two files away. Edits mostly swap which namespace c lets out: a body edit that leaves
// c's shape as it was.
import fc from 'fast-check';
import {
  NAMES,
  op as anyOp,
  stmt as anyStmt,
  type Expr,
  type Model,
  type Op,
  type Stmt,
} from './oracle-model.ts';

const name = fc.constantFrom(...NAMES);
const ns = fc.constantFrom('n1' as const, 'n2' as const);
const decl: fc.Arbitrary<Stmt> = fc.record({
  k: fc.constantFrom('const' as const, 'fn' as const, 'class' as const),
  n: name,
  x: fc.constant({ e: 'lit' } as Expr),
  exp: fc.constant(true),
});
const through: fc.Arbitrary<Expr> = fc.oneof(
  fc.record({
    e: fc.constantFrom('prop' as const, 'callProp' as const),
    a: name,
    b: name,
  }),
  fc.record({ e: fc.constant('ref' as const), n: name }),
);

const reader: fc.Arbitrary<Stmt> = fc.oneof(
  fc.record({
    k: fc.constant('const' as const),
    n: name,
    x: through,
    exp: fc.constant(true),
  }),
  fc.record({
    k: fc.constant('type' as const),
    n: name,
    x: through,
    exp: fc.constant(true),
  }),
  fc.record({
    k: fc.constant('fn' as const),
    n: name,
    x: through,
    exp: fc.constant(true),
  }),
);

const letOut: fc.Arbitrary<Stmt> = fc.oneof(
  fc.record({
    k: fc.constantFrom('escape' as const, 'escapeFn' as const),
    n: name,
    ns,
  }),
  fc.record({
    k: fc.constant('const' as const),
    n: name,
    x: fc.record({ e: fc.constant('ns' as const), ns, n: name }),
    exp: fc.constant(true),
  }),
);

const importFrom = (file: 'c' | 'barrel' | 'd/x') =>
  fc.record({
    k: fc.constant('import' as const),
    n: name,
    as: fc.constant(null),
    from: fc.record({ file: fc.constant(file), relative: fc.boolean() }),
  });

/** Files in a fixed order, so op indexes 0..5 name a, b, c, barrel, d/x, e. */
export const escapeModel: fc.Arbitrary<Model> = fc
  .tuple(
    fc.array(decl, { minLength: 1, maxLength: 3 }),
    fc.array(decl, { minLength: 1, maxLength: 3 }),
    fc.array(letOut, { minLength: 1, maxLength: 3 }),
    fc.array(fc.oneof(importFrom('c'), importFrom('barrel')), {
      minLength: 1,
      maxLength: 3,
    }),
    fc.array(reader, { minLength: 1, maxLength: 4 }),
    fc.array(importFrom('d/x'), { minLength: 1, maxLength: 2 }),
    fc.array(reader, { minLength: 1, maxLength: 3 }),
  )
  .map(
    ([a, b, out, yImports, yReads, zImports, zReads]): Model =>
      new Map<Parameters<Model['get']>[0], readonly Stmt[]>([
        ['a', a],
        ['b', b],
        [
          'c',
          [
            { k: 'importNs', ns: 'n1', from: { file: 'a', relative: false } },
            { k: 'importNs', ns: 'n2', from: { file: 'b', relative: false } },
            ...out,
          ],
        ],
        [
          'barrel',
          [{ k: 'reexportAll', from: { file: 'c', relative: false } }],
        ],
        ['d/x', [...yImports, ...yReads]],
        ['e', [...zImports, ...zReads]],
      ]),
  );

export const escapeOp: fc.Arbitrary<Op> = fc.oneof(
  // Swap which namespace a statement of c lets out (indexes 2.. are c's own statements).
  {
    weight: 5,
    arbitrary: fc.record({
      op: fc.constant('rename' as const),
      f: fc.constant(2),
      i: fc.nat({ max: 5 }),
      n: name,
      as: fc.constant(true),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('set' as const),
      f: fc.constantFrom(0, 1),
      i: fc.nat({ max: 3 }),
      s: decl,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('set' as const),
      f: fc.constantFrom(4, 5),
      i: fc.nat({ max: 5 }),
      s: fc.oneof(reader, anyStmt),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('insert' as const),
      f: fc.constant(2),
      s: letOut,
    }),
  },
  { weight: 1, arbitrary: anyOp },
);
