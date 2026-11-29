import { createHash } from 'node:crypto';
import {
  compilerReadTypes,
  FUNCTIONS,
  holders,
  isNode,
  leftOut as normalLeftOut,
  listed as normalListed,
  POSITIONS,
  readAsText,
  standIn as normalStandIn,
  unmarkedDefault,
  type Fields,
  type Holder,
  type Node,
} from './normal';
import type { Comment, Parsed } from './parse';

export type Keep = { bodies: boolean };

export type Mark = { text: string; start: number; end: number };

export type Writer = {
  canon(node: object, keep: Keep, top?: boolean): unknown;
  written(node: object, keep: Keep, top?: boolean): string;
  marks: Mark[];
};

type Mode = {
  raw: boolean;
  blankDefaults: boolean;
  /** Inside a default that cannot be marked: every function is written whole. */
  whole: boolean;
  /** The function whose parameters are written may be read as text. */
  asText: boolean;
};

const ORDINARY: Mode = {
  raw: false,
  blankDefaults: false,
  whole: false,
  asText: false,
};
const RAW: Mode = { ...ORDINARY, raw: true };
const WHOLE: Mode = { ...ORDINARY, whole: true };

const KEPT_COMMENT_MARKERS = [
  '@__PURE__',
  '#__PURE__',
  '@__NO_SIDE_EFFECTS__',
  '#__NO_SIDE_EFFECTS__',
  '@vitest-environment',
  '@jest-environment',
  '@module-tag',
  '@jsx',
  'alibi-always-run',
];

export function hash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const numberText = (value: number) =>
  Object.is(value, -0) ? '-0' : String(value);

function kindOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) return typeof value;
  return Object.getPrototypeOf(value)?.constructor?.name ?? 'object';
}

function isPlain(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const leftOut = (node: Fields, key: string, mode: Mode) =>
  mode.raw ? POSITIONS.has(key) : normalLeftOut(node, key);

const listed = (node: Fields, key: string, items: unknown[], mode: Mode) =>
  mode.raw ? items : normalListed(node, key, items);

const isKept = (comment: Comment) =>
  KEPT_COMMENT_MARKERS.some((marker) => comment.value.includes(marker));

const json = (text: string) => JSON.stringify(text);

const keyTexts = new Map<string, string>();

const keyText = (key: string): string => {
  let text = keyTexts.get(key);
  if (text === undefined) {
    text = `${json(key)}:`;
    keyTexts.set(key, text);
  }
  return text;
};

/** An object's JSON text with its keys in sorted order, from each key and its value's JSON text. */
function object(fields: Array<[string, string]>): string {
  for (let i = 1; i < fields.length; i++) {
    const field = fields[i] as [string, string];
    let j = i - 1;
    for (; j >= 0 && (fields[j] as [string, string])[0] > field[0]; j--)
      fields[j + 1] = fields[j] as [string, string];
    fields[j + 1] = field;
  }
  let out = '{';
  for (let i = 0; i < fields.length; i++) {
    const [key, value] = fields[i] as [string, string];
    out += `${i === 0 ? '' : ','}${keyText(key)}${value}`;
  }
  return `${out}}`;
}

const array = (items: string[]) => `[${items.join(',')}]`;

export function writer(parsed: Parsed): Writer {
  const keptComments = parsed.comments.filter(isKept);
  const marks: Mark[] = keptComments.map(({ value, start, end }) => ({
    text: value.trim(),
    start,
    end,
  }));
  const compilerRead = compilerReadTypes(parsed.program);
  let tops: ReadonlySet<unknown> | undefined;
  let held: WeakMap<object, Holder> | undefined;
  const programHolder: Holder = {
    parent: parsed.program as unknown as Node,
    key: 'body',
  };
  /** Where a function written as the root stands; below the root the writing knows it. */
  const rootHolder = (fn: Node): Holder | undefined => {
    tops ??= new Set(parsed.program.body);
    if (tops.has(fn)) return programHolder;
    held ??= holders(parsed.program);
    return held.get(fn);
  };

  function written(root: object, keep: Keep, top = true): string {
    const placed = new Set<Comment>();

    const span = (node: Node): [number, number] | undefined => {
      if (node === (parsed.program as object)) return [0, parsed.text.length];
      const { start, end } = node;
      return typeof start === 'number' && typeof end === 'number'
        ? [start, end]
        : undefined;
    };

    const within = (comment: Comment, node: unknown) => {
      if (!isNode(node)) return false;
      const range = span(node);
      return (
        range !== undefined &&
        comment.start >= range[0] &&
        comment.end <= range[1]
      );
    };

    const dropWithin = (node: unknown) => {
      for (const comment of keptComments)
        if (!placed.has(comment) && within(comment, node)) placed.add(comment);
    };

    const startOf = (value: unknown): number | undefined => {
      if (!isNode(value)) return undefined;
      const start = value['start'];
      return typeof start === 'number' ? start : undefined;
    };

    const dropBetween = (from: number | undefined, to: number | undefined) => {
      if (from === undefined || to === undefined) return;
      for (const comment of keptComments)
        if (comment.start >= from && comment.end <= to) placed.add(comment);
    };

    const standIn = (value: unknown, mode: Mode): unknown =>
      mode.raw ? value : normalStandIn(value);

    const endOf = (value: unknown): number | undefined => {
      if (!isNode(value)) return undefined;
      const end = value['end'];
      return typeof end === 'number' ? end : undefined;
    };

    const place = (
      node: Node,
      out: Array<[string, string]>,
      childEnds: number[],
    ) => {
      if (keptComments.length === 0) return;
      const notes: string[] = [];
      for (const comment of keptComments) {
        if (placed.has(comment) || !within(comment, node)) continue;
        placed.add(comment);
        const before = childEnds.filter((end) => end <= comment.start).length;
        notes.push(array([JSON.stringify(before), json(comment.value.trim())]));
      }
      if (notes.length > 0) out.push(['//', array(notes)]);
    };

    const write = (
      value: unknown,
      atTop: boolean,
      mode: Mode,
      holder?: Holder,
    ): string => {
      if (value === null) return 'null';
      switch (typeof value) {
        case 'string':
          return json(value);
        case 'boolean':
          return value ? 'true' : 'false';
        case 'number':
          return `{"n":${json(numberText(value))}}`;
        case 'bigint':
          return `{"b":${json(value.toString())}}`;
        case 'object':
          break;
        default:
          throw new Error(`the tree holds a value of kind ${kindOf(value)}`);
      }
      if (Array.isArray(value))
        return array(value.map((x) => write(x, false, mode)));
      if (!isPlain(value))
        throw new Error(`the tree holds a value of kind ${kindOf(value)}`);
      const node = standIn(value, mode);
      if (node !== value) return write(node, atTop, mode, holder);
      if (
        isNode(node) &&
        !mode.raw &&
        !mode.whole &&
        !keep.bodies &&
        !atTop &&
        FUNCTIONS.has(node.type)
      )
        return shape(node, holder);
      return fields(node as Fields, mode);
    };

    const writeField = (
      node: Fields,
      key: string,
      value: unknown,
      mode: Mode,
      childEnds: number[],
    ): string => {
      const holder: Holder = { parent: node as Node, key };
      if (Array.isArray(value)) {
        const items = listed(node, key, value, mode);
        for (const item of items) {
          const end = endOf(standIn(item, mode));
          if (end !== undefined) childEnds.push(end);
        }
        return array(items.map((item) => write(item, false, mode, holder)));
      }
      const end = endOf(standIn(value, mode));
      if (end !== undefined) childEnds.push(end);
      return write(value, false, mode, holder);
    };

    const fields = (node: Fields, mode: Mode): string => {
      const out: Array<[string, string]> = [];
      const childEnds: number[] = [];
      const reads = mode.raw ? undefined : compilerRead.get(node);
      for (const key of Object.keys(node)) {
        const value = node[key];
        const compilerReads = reads?.has(key) === true;
        if (value === undefined) continue;
        if (!compilerReads && leftOut(node, key, mode)) continue;
        if (
          mode.blankDefaults &&
          key === 'right' &&
          node['type'] === 'AssignmentPattern'
        ) {
          if (unmarkedDefault(node as Node, mode.asText)) {
            out.push([key, writeField(node, key, value, WHOLE, childEnds)]);
            continue;
          }
          dropWithin(value);
          dropBetween(endOf(node['left']), startOf(value));
          const end = endOf(value);
          if (end !== undefined) childEnds.push(end);
          out.push([key, '{"def":true}']);
          continue;
        }
        out.push([
          key,
          writeField(node, key, value, compilerReads ? RAW : mode, childEnds),
        ]);
      }
      if (isNode(node)) place(node, out, childEnds);
      return object(out);
    };

    const shape = (fn: Node, holder: Holder | undefined): string => {
      dropWithin(fn['body']);
      dropWithin(fn['returnType']);
      const childEnds: number[] = [];
      const paramMode: Mode = {
        ...ORDINARY,
        blankDefaults: true,
        asText: readAsText(fn, holder ?? rootHolder(fn)),
      };
      const out: Array<[string, string]> = [
        ['type', json(fn.type)],
        ['blank', 'true'],
        ['async', write(fn['async'], false, ORDINARY)],
        ['generator', write(fn['generator'], false, ORDINARY)],
        ['id', writeField(fn, 'id', fn['id'], ORDINARY, childEnds)],
        [
          'params',
          writeField(fn, 'params', fn['params'], paramMode, childEnds),
        ],
      ];
      if (compilerRead.get(fn)?.has('returnType'))
        out.push(['returnType', write(fn['returnType'], false, RAW)]);
      dropWithin(fn);
      return object(out);
    };

    return write(root, top, ORDINARY);
  }

  return {
    canon: (node, keep, top = true) => JSON.parse(written(node, keep, top)),
    written,
    marks,
  };
}
