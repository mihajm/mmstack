import { parse } from './parse';
import { scope, type Resolution } from './scope';
import {
  ALL,
  excerpt,
  identifiers,
  lineOf,
  put,
  read,
  rel,
  sampled,
  scratch,
  sourceFiles,
  tsReferences,
  type TsRef,
} from './oracle.support';

const HAND_TS = `import def, { named as renamed, type OnlyType } from 'mod';
import * as ns from 'ns-mod';
import eq = require('eq-mod');
const x = 1;
let y = 2;
var z = 3;
function f(a = x, { b = y } = {}, [c = z] = []) { var x = 'body'; let y = 'body'; return [a, b, c, x, y]; }
const fe = function named(p = named, q = x) { var x; return [p, q, named]; };
const ar = (a = () => x) => { var x; return a; };
{ var inBlock = x; let blockLet = 1; function blockFn() { return blockLet; } blockFn(); }
if (x) { var inIf = 1; } else { var inElse = 2; }
for (var i = 0; i < 1; i++) { var inFor = i; }
for (const k in ns) { var inForIn = k; }
for (const v of [x]) { var inForOf = v; }
while (y < 0) { var inWhile = 1; }
do { var inDo = 1; } while (y < 0);
try { var inTry = 1; } catch (err) { var inCatch = err; } finally { var inFinally = 1; }
try { y++; } catch { var inCatch2 = 1; }
switch (x) { case 1: var inCase = 1; default: var inDefault = 2; }
lab: { var inLabel = 1; break lab; }
class S { static { var sv = x; void sv; } static f = y; m() { return z; } }
const useVars = [inBlock, inIf, inElse, i, inFor, inForIn, inForOf, inWhile, inDo, inTry, inCatch, inFinally, inCatch2, inCase, inDefault, inLabel];
function dec(..._a: unknown[]) { return (..._b: unknown[]) => undefined; }
class Kept {}
@dec(x) class D { @dec(y) field = z; @dec(D) m(@dec(x) x: number) { return x; } static s = D; constructor(p: Kept) { void p; } }
@dec class K { @dec m(q: Kept): Kept { return q; } }
const CE = class Inner { m() { return Inner; } static self = Inner; };
enum E { A = x, B = A, C = E.A }
namespace N { export const n = x; const inner = n; void inner; }
namespace T { export type A = 1; }
interface M { a: number } const M = { a: x };
declare const amb: number; const useAmb = amb;
declare function df(): void; const useDf = df;
function over(a: number): number; function over(a: unknown) { return a; }
export { x as exported, renamed, def, eq };
export default y;
const short = { x, y, renamed };
let w; ({ w } = { w: x }); [w] = [y]; w = z; w++;
function hoisted() { return later; } const later = 1;
type TT = typeof x;
const asType = x as unknown as OnlyType;
label2: for (;;) { break label2; }
const n2 = 0; namespace N2 { export const n2 = 1; export const r = n2; }
function merged() { return 1; } namespace merged { export const extra = x; } const useMerged = merged;
const sh = 1; try { y++; } catch (sh) { void sh; }
for (const sh2 of [sh, n2, useMerged]) { void sh2; }
function blockShadow() { { function x() {} void x; } return x; }
{ enum BE { A } void BE; }
const outerName = 1; const ce2 = class outerName { m() { return outerName; } };
declare class DC {} class FromDeclared extends DC {}
function param(x: number, ...rest: number[]) { return [x, rest, y]; }
const arrowShadow = (y: number) => y + z;
export { ce2, FromDeclared, param, arrowShadow, blockShadow, N2 };
const useD = [def, ns, eq, fe, ar, CE, E, N, M, useAmb, useDf, over, short, asType, hoisted, S, D, K, f, useVars];
`;

const HAND_TSX = `/** @jsx h */
const h = (tag: unknown) => tag;
const Comp = () => null;
const lower = { item: 'x' };
export const a = <div />;
export const b = <Comp />;
export const c = <lower.item />;
export const d = <><Comp prop={h} /></>;
`;

const show = (r: Resolution | undefined): string => {
  if (r === undefined) return 'none';
  if (r === 'local') return 'local';
  if (r.k === 'global') return `global ${r.name}`;
  if (r.k === 'import') return `import ${r.local} ${r.from} ${r.imported}`;
  return `top ${r.name} ${r.kind}`;
};

const agrees = (ref: TsRef, ours: Resolution | undefined): boolean => {
  const w = ref.want;
  if (ours === undefined || ours === 'local') return false;
  if (w.k === 'global') return ours.k === 'global';
  if (w.k === 'top') return ours.k === 'top' && ours.name === ref.name;
  if (w.k === 'import')
    return (
      ours.k === 'import' &&
      ours.local === ref.name &&
      ours.from === w.from &&
      ours.imported === w.imported
    );
  return true;
};

type Tally = {
  files: number;
  unparsed: string[];
  checked: number;
  skipped: Record<string, number>;
  missed: string[];
  noNode: string[];
  other: Record<string, { n: number; example: string }>;
  typeAgree: number;
};

function oracle(files: { path: string; text: string }[]): Tally {
  const tally: Tally = {
    files: files.length,
    unparsed: [],
    checked: 0,
    skipped: {},
    missed: [],
    noNode: [],
    other: {},
    typeAgree: 0,
  };
  const count = (cause: string, example: string): void => {
    const slot = (tally.other[cause] ??= { n: 0, example });
    slot.n++;
  };
  const refs = tsReferences(files);
  for (const { path, text } of files) {
    const parsed = parse(path, text);
    if (parsed === undefined) {
      tally.unparsed.push(rel(path));
      continue;
    }
    const s = scope(parsed);
    const byStart = new Map<number, ReturnType<typeof identifiers>>();
    for (const id of identifiers(parsed.program)) {
      const list = byStart.get(id.start) ?? [];
      list.push(id);
      byStart.set(id.start, list);
    }
    const ours = (start: number, name: string): Resolution | undefined => {
      const found = (byStart.get(start) ?? []).filter((i) => i.name === name);
      const answers = found.map((i) => s.resolve(i.node));
      return (
        answers.find((a) => a !== undefined && a !== 'local') ?? answers[0]
      );
    };
    const where = (start: number): string =>
      `${rel(path)}:${lineOf(text, start)}: ${excerpt(text, start)}`;
    const seen = new Set<number>();
    for (const ref of refs.get(path) ?? []) {
      seen.add(ref.start);
      const answer = ours(ref.start, ref.name);
      if (!ref.module) continue;
      if (ref.where === 'type') {
        if (answer === undefined) tally.typeAgree++;
        else
          count(
            `TS type position, ours ${answer === 'local' ? 'local' : answer.k}`,
            `${ref.name} @ ${where(ref.start)}`,
          );
        continue;
      }
      if (ref.want.k === 'skip') {
        tally.skipped[ref.want.why] = (tally.skipped[ref.want.why] ?? 0) + 1;
        continue;
      }
      tally.checked++;
      if (!byStart.get(ref.start)?.some((i) => i.name === ref.name)) {
        tally.noNode.push(`${ref.name} @ ${where(ref.start)}`);
        continue;
      }
      if (!agrees(ref, answer))
        tally.missed.push(
          `${ref.name}: TypeScript ${JSON.stringify(ref.want)}, ours ${show(answer)} @ ${where(ref.start)}`,
        );
    }
    const tsAt = new Map((refs.get(path) ?? []).map((r) => [r.start, r]));
    for (const [start, list] of byStart) {
      const id = list[0];
      if (id === undefined) continue;
      const answer = ours(start, id.name);
      if (answer === undefined || answer === 'local' || answer.k === 'global')
        continue;
      const ref = tsAt.get(start);
      if (ref?.module === true && ref.where === 'value') continue;
      if (ref?.module === true) continue;
      const ts = ref === undefined ? 'TS no symbol' : 'TS local';
      count(
        `${ts}, ours ${answer.k}, at ${id.at}`,
        `${id.name} @ ${where(start)}`,
      );
    }
    void seen;
  }
  return tally;
}

const report = (name: string, t: Tally): void => {
  put(scratch('scope', `${name}.json`), JSON.stringify(t, null, 2));
};

describe('scope against TypeScript: every module-level reference TypeScript sees', () => {
  it('by hand: every scoping construct, in a .ts and a .tsx file', () => {
    const t = oracle([
      { path: scratch('hand', 'scoping.ts'), text: HAND_TS },
      { path: scratch('hand', 'scoping.tsx'), text: HAND_TSX },
    ]);
    report('hand', t);
    expect(t.unparsed).toEqual([]);
    expect(t.noNode).toEqual([]);
    expect(t.missed).toEqual([]);
    expect(t.checked).toBeGreaterThan(60);
  }, 60_000);

  it(
    `the repository's .ts and .tsx files under packages/ (${ALL ? 'all' : 'every 25th'})`,
    () => {
      const files = sampled(sourceFiles()).map((path) => ({
        path,
        text: read(path),
      }));
      const t = oracle(files);
      report(ALL ? 'repo-all' : 'repo-sample', t);
      expect(t.noNode).toEqual([]);
      expect(t.missed).toEqual([]);
      expect(t.checked).toBeGreaterThan(ALL ? 20_000 : 300);
    },
    ALL ? 900_000 : 60_000,
  );
});
