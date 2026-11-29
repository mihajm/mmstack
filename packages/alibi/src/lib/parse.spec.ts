import { parse } from './parse';

describe('parse', () => {
  it('reads the language from the extension', () => {
    for (const path of ['a.ts', 'a.mts', 'a.cts', 'a.js', 'a.mjs', 'a.cjs'])
      expect(parse(path, 'const a = 1;')?.program.type).toBe('Program');
    expect(parse('a.tsx', 'const a = <div />;')).toBeDefined();
    expect(parse('a.jsx', 'const a = <div />;')).toBeDefined();
  });

  it('parses types only where the language has them', () => {
    expect(parse('a.ts', 'let a: number;')).toBeDefined();
    expect(parse('a.js', 'let a: number;')).toBeUndefined();
  });

  it('parses JSX only where the language has it', () => {
    expect(parse('a.ts', 'const a = <div />;')).toBeUndefined();
    expect(parse('a.js', 'const a = <div />;')).toBeUndefined();
  });

  it('throws on a declaration file and on any other extension', () => {
    for (const path of ['a.d.ts', 'a.d.mts', 'a.d.cts'])
      expect(() => parse(path, 'export {};')).toThrow(/declaration/);
    for (const path of ['a.json', 'a.css', 'a', 'a.ts.map', 'a.vue'])
      expect(() => parse(path, '')).toThrow(/not a script/);
  });

  it('returns undefined when the file does not parse', () => {
    expect(parse('a.ts', 'const = ;')).toBeUndefined();
    expect(parse('a.ts', 'function (')).toBeUndefined();
  });

  it('gives one tree shape for every language', () => {
    const fromJs = parse('a.js', 'f(a);');
    const fromTs = parse('a.ts', 'f(a);');
    expect(fromJs?.program.body).toEqual(fromTs?.program.body);
  });

  it('leaves a pair of parentheses that changes nothing out of the tree', () => {
    const statement = parse('a.ts', '((a));')?.program.body[0];
    expect(statement).toMatchObject({
      type: 'ExpressionStatement',
      expression: { type: 'Identifier', name: 'a' },
    });
  });

  it('keeps the path, the text and every comment in source order', () => {
    const text = '// one\nf(); /* two */\n';
    const parsed = parse('a.ts', text);
    expect(parsed?.path).toBe('a.ts');
    expect(parsed?.text).toBe(text);
    expect(parsed?.comments).toEqual([
      { type: 'Line', value: ' one', start: 0, end: 6 },
      { type: 'Block', value: ' two ', start: 12, end: 21 },
    ]);
  });

  it('hands on the parser’s record of static imports and exports', () => {
    const module = parse(
      'a.ts',
      "import { a } from './x';\nexport * from './y';\nexport const b = 1;",
    )?.module;
    expect(module?.staticImports.map((i) => i.moduleRequest.value)).toEqual([
      './x',
    ]);
    expect(
      module?.staticExports.flatMap((e) =>
        e.entries.map((x) => x.moduleRequest?.value ?? x.exportName.name),
      ),
    ).toEqual(['./y', 'b']);
  });
});
