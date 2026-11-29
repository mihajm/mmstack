import { stripVTControlCharacters } from 'node:util';
import { expect } from 'vitest';
import { edit, project } from './pins.shared-state.support';
import {
  changes,
  go,
  link,
  view,
  type Seen,
} from './pins.loads-and-reads.support';

/** With nothing changed, the kept answers serve: the pipeline is asked nothing. */
const keeps = async (seen: Promise<Seen[]>) =>
  expect((await seen).at(-1)!.tool.asked).toBe(0);

/** With nothing changed after a passing run, no test runs. */
const reused = async (seen: Promise<Seen[]>) =>
  expect(stripVTControlCharacters((await seen).at(-1)!.tool.out)).toMatch(
    /\b0 ran, \d+ cached/,
  );

const H = "import { describe, expect, it } from 'vitest';\n";

const two = (imports: string, check: string) =>
  `${H}${imports}\nit('r', async () => { ${check} });\nit('other', () => { expect(1).toBe(1); });\n`;

/** How many tests the tool ran at each edit, as its summary line says; `all ran` when it reused none. */
const ran = (expected: readonly string[]) => (seen: Seen[]) => {
  expect(
    seen
      .slice(1, -1)
      .map(
        (s) =>
          /\b(\d+ ran), \d+ cached/.exec(
            stripVTControlCharacters(s.tool.out),
          )?.[1] ?? 'all ran',
      ),
  ).toEqual(expected);
  return seen;
};

const VALUE = {
  'src/b.module.css': '@value primary: red;\n.b { color: primary; }\n',
  'src/a.module.css':
    "@value primary from './b.module.css';\n.a { color: primary; }\n",
  'src/a.spec.ts': two(
    "import s from './a.module.css';",
    "expect(JSON.stringify(s)).toContain('red');",
  ),
};

const COMPOSES = {
  'src/base.module.css': '.w { color: red; }\n.x { color: teal; }\n',
  'src/c.module.css': ".c { composes: x from './base.module.css'; }\n",
  'src/c.spec.ts': two(
    "import s from './c.module.css';",
    "expect(s.c.split(' ')).toHaveLength(2);",
  ),
};

const DEEP = {
  'src/f.module.css': '@value deep: navy;\n',
  'src/e.module.css': "@value deep from './f.module.css';\n@value mid: deep;\n",
  'src/d.module.css': "@value mid from './e.module.css';\n.d { color: mid; }\n",
  'src/d.spec.ts': two(
    "import s from './d.module.css';",
    "expect(s.mid).toBe('navy');",
  ),
};

const OWN = {
  'src/p.module.css': '.p { color: olive; }\n',
  'src/u.css': '.u { color: gold; }\n',
  'src/p.spec.ts': two(
    "import s from './p.module.css';",
    "expect(Object.keys(s)).toEqual(['p']);",
  ),
};

const cssOf = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).filter(([k]) => k.endsWith('.css')));

const OFF = {
  'src/o.spec.ts': two(
    "import a from './a.module.css';\nimport c from './c.module.css';\nimport d from './d.module.css';",
    "expect([a.a, c.c, d.mid].every((v) => typeof v === 'string')).toBe(true);",
  ),
};

describe(
  'where a link points decides what an import loads',
  { timeout: 300_000 },
  () => {
    it('a source file that is a link is pointed at another file', () =>
      keeps(
        changes(
          'link-source',
          {
            'impl/a.ts': 'export const v = 1;\n',
            'impl/b.ts': 'export const v = 2;\n',
            'src/a.spec.ts': two(
              "import { v } from './m';",
              'expect(v).toBe(1);',
            ),
          },
          [[link('src/m.ts', '../impl/b.ts')]],
          { before: [link('src/m.ts', '../impl/a.ts')] },
        ),
      ));

    it('a ?raw import of a link that is pointed at another file', () =>
      keeps(
        changes(
          'link-raw',
          {
            't1.txt': 'A',
            't2.txt': 'B',
            'src/a.spec.ts': two(
              "import s from '../lnk.txt?raw';",
              "expect(s).toBe('A');",
            ),
          },
          [[link('lnk.txt', 't1.txt')], [link('lnk.txt', 't2.txt')]],
        ),
      ));

    it('an import that fails is made to resolve by a new folder link, which is then pointed elsewhere', () =>
      keeps(
        changes(
          'link-folder',
          {
            'impl1/m.ts': 'export const v = 1;\n',
            'impl2/m.ts': 'export const v = 2;\n',
            'src/a.spec.ts': two(
              "import { v } from './lib/m';",
              'expect(v).toBe(1);',
            ),
          },
          [[link('src/lib', '../impl1')], [link('src/lib', '../impl2')]],
        ),
      ));
  },
);

describe(
  'an import that is not source reads other files when it is transformed',
  { timeout: 300_000 },
  () => {
    it('a css file inlined with ?inline imports one that imports another', () =>
      reused(
        changes(
          'css-inline',
          {
            'src/c.css': '.c { color: pink; }\n',
            'src/b.css': "@import './c.css';\n.b { color: red; }\n",
            'src/a.css': "@import './b.css';\n.a { color: green; }\n",
            'src/a.spec.ts': two(
              "import s from './a.css?inline';",
              "expect(s).toContain('red'); expect(s).toContain('pink');",
            ),
          },
          [
            [['src/b.css', 'red', 'blue']],
            [['src/b.css', 'blue', 'red']],
            [['src/c.css', 'pink', 'gray']],
            [['src/c.css', 'gray', 'pink']],
          ],
          { test: { css: true } },
        ),
      ));

    it('a css module takes a @value from another css module, which is edited', () =>
      reused(
        changes(
          'css-value',
          VALUE,
          [
            [['src/b.module.css', 'red', 'blue']],
            [['src/b.module.css', 'blue', 'red']],
          ],
          { test: { css: true } },
        ).then(ran(['all ran', 'all ran'])),
      ));

    it('a css module composes a class of another css module, which is edited', () =>
      reused(
        changes(
          'css-composes',
          COMPOSES,
          [
            [['src/base.module.css', '.x { color', '.x { composes: w; color']],
            [['src/base.module.css', '.x { composes: w; color', '.x { color']],
            [['src/base.module.css', 'teal', 'lime']],
          ],
          { test: { css: true } },
        ).then(ran(['all ran', 'all ran', '0 ran'])),
      ));

    it('a css module takes a @value from one that takes it from a third, two levels down', () =>
      reused(
        changes(
          'css-deep',
          DEEP,
          [
            [['src/f.module.css', 'navy', 'black']],
            [['src/f.module.css', 'black', 'navy']],
            [
              [
                'src/e.module.css',
                '@value mid',
                '@value other: 1;\n@value mid',
              ],
            ],
          ],
          { test: { css: true } },
        ).then(ran(['all ran', 'all ran', '0 ran'])),
      ));

    it('a css module that takes nothing from elsewhere: what the pipeline makes of it decides', () =>
      reused(
        changes(
          'css-own',
          OWN,
          [
            [['src/p.module.css', '.p ', '.q ']],
            [['src/p.module.css', '.q ', '.p ']],
            [['src/p.module.css', 'olive', 'navy']],
            [['src/u.css', 'gold', 'pink']],
          ],
          { test: { css: true } },
        ).then(ran(['all ran', 'all ran', '0 ran', '0 ran'])),
      ));

    it('css not processed: the files a css module would take from change nothing', () =>
      reused(
        changes(
          'css-off',
          { ...cssOf(VALUE), ...cssOf(COMPOSES), ...cssOf(DEEP), ...OFF },
          [
            [['src/b.module.css', 'red', 'blue']],
            [['src/base.module.css', '.x { color', '.x { composes: w; color']],
            [['src/f.module.css', 'navy', 'black']],
            [['src/a.module.css', '.a {', '.a2 {']],
          ],
        ).then(ran(['0 ran', '0 ran', '0 ran', 'all ran'])),
      ));

    it('a css module inlined with ?inline takes a @value from another css module', () =>
      reused(
        changes(
          'css-value-inline',
          {
            ...cssOf(VALUE),
            'src/i.spec.ts': two(
              "import s from './a.module.css?inline';",
              "expect(s).toContain('red');",
            ),
          },
          [
            [['src/b.module.css', 'red', 'blue']],
            [['src/b.module.css', 'blue', 'red']],
          ],
          { test: { css: true } },
        ).then(ran(['all ran', 'all ran'])),
      ));

    it("with vitest's module cache on, the file a css module takes from is edited: the run is a plain run's without the cache", async () => {
      const dir = project('css-fsc', VALUE);
      const test = {
        css: true,
        fsModuleCache: true,
        fsModuleCachePath: `${dir}.fsc`,
      };
      await go(dir, { test });
      edit(dir, ['src/b.module.css', 'red', 'blue']);
      const tool = await go(dir, { test });
      const plain = await go(dir, { plugin: false, test: { css: true } });
      expect(plain.tests['src/a.spec.ts > r']!.status).toBe('failed');
      expect(view(tool)).toEqual(view(plain));
    });

    /** Edits the file a css module takes from, there and back, with vitest's module cache on: each run as a plain run without it. */
    const cachedBack = async (name: string, files: Record<string, string>) => {
      const dir = project(name, files);
      const test = {
        css: true,
        fsModuleCache: true,
        fsModuleCachePath: `${dir}.fsc`,
      };
      await go(dir, { test });
      const states: string[] = [];
      for (const [from, to] of [
        ['red', 'blue'],
        ['blue', 'red'],
      ] as const) {
        edit(dir, ['src/b.module.css', from, to]);
        const tool = await go(dir, { test });
        const plain = await go(dir, { plugin: false, test: { css: true } });
        states.push(plain.tests['src/a.spec.ts > r']!.status);
        expect(view(tool), to).toEqual(view(plain));
      }
      expect(states).toEqual(['failed', 'passed']);
    };

    it("with vitest's module cache on, the file a css module takes from is edited and edited back: every run is a plain run's without the cache", () =>
      cachedBack('css-fsc-back', VALUE));

    it("with vitest's module cache on, a css module the tool cannot reach is not kept in that cache", () =>
      cachedBack('css-fsc-unreached', {
        ...cssOf(VALUE),
        'src/a.spec.ts': two(
          '',
          "const s = (await import(['./a', 'module', 'css'].join('.'))).default; expect(JSON.stringify(s)).toContain('red');",
        ),
      }));

    it('css processed only for the files it includes', () =>
      reused(
        changes(
          'css-include',
          {
            ...VALUE,
            'src/q.module.css': '.q { color: olive; }\n',
            'src/q.spec.ts': two(
              "import s from './q.module.css';",
              "expect(typeof s.q).toBe('string');",
            ),
          },
          [
            [['src/b.module.css', 'red', 'blue']],
            [['src/b.module.css', 'blue', 'red']],
            [['src/q.module.css', 'olive', 'navy']],
          ],
          { test: { css: { include: [/a\.module\.css/] } } },
        ).then(ran(['2 ran', '2 ran', '2 ran'])),
      ));
  },
);

const LOCK = `import { rmSync, writeFileSync } from 'node:fs';
const lock = import.meta.dirname + '.lock';
export default function ({ provide }: { provide: (k: string, v: number) => void }) {
  writeFileSync(lock, 'x', { flag: 'wx' });
  provide('n', 1);
  return () => rmSync(lock);
}
`;

describe(
  'no full run can stand in for a file that ran in part',
  { timeout: 300_000 },
  () => {
    it('a global setup that cannot run twice at once, and a guard that trips', async () => {
      const seen = await changes(
        'lock',
        {
          'gs.ts': LOCK,
          'src/w.spec.ts': `${H}import { inject } from 'vitest';\nlet count = 0;\nit('w', () => { count = 1; });\nit('r', () => { expect(count).toBe(1); expect(inject('n' as never)).toBe(1); });\nit('z', () => {});\n`,
        },
        [
          [
            [
              'src/w.spec.ts',
              "it('r'",
              "it('mid', () => { count = 0; });\nit('r'",
            ],
          ],
        ],
        {
          test: { globalSetup: ['./gs.ts'] },
          compare: (step) => step !== 'edit 1',
          guard: true,
        },
      );
      const { tool, plain } = seen[1]!;
      const words = expect.stringMatching(
        /^alibi: src\/w\.spec\.ts ran in part and a guard tripped \(group: w, r\), and it could not run again in full: EEXIST: .* It is reported as failed, none of its tests as run, and nothing is kept for the file: the next run runs it in full\.$/,
      );
      expect(plain.tests['src/w.spec.ts > r']!.status).toBe('failed');
      expect({
        code: tool.code,
        totals: tool.totals,
        tests: tool.tests,
      }).toEqual({
        code: 1,
        totals: {
          numTotalTests: 4,
          numPassedTests: 0,
          numFailedTests: 0,
          numPendingTests: 4,
          numTodoTests: 0,
          success: false,
        },
        tests: {
          'src/w.spec.ts (file)': { status: 'failed', messages: [words] },
          ...Object.fromEntries(
            ['w', 'mid', 'r', 'z'].map((t) => [
              `src/w.spec.ts > ${t}`,
              { status: 'skipped', messages: [] },
            ]),
          ),
        },
      });
      expect(tool.junit.filter((l) => !l.startsWith('    skipped'))).toEqual([
        'testsuites vitest tests tests=5 failures=1 errors=0 skipped=',
        'testsuite src/w.spec.ts tests=5 failures=1 errors=0 skipped=4',
        '  case src/w.spec.ts > w',
        '  case src/w.spec.ts > mid',
        '  case src/w.spec.ts > r',
        '  case src/w.spec.ts > z',
        '  case src/w.spec.ts > src/w.spec.ts',
        expect.stringMatching(
          /^    failure alibi: src\/w\.spec\.ts ran in part/,
        ),
      ]);
      expect(
        stripVTControlCharacters(tool.out)
          .split('\n')
          .filter((l) => l.startsWith('alibi: ')),
      ).toEqual([words]);
      expect(seen.at(-1)!.tool.out).not.toMatch(/guard tripped/);
    });
  },
);

describe(
  'the tool is installed outside the workspace',
  { timeout: 300_000 },
  () => {
    it("a project that runs in vite's client environment", () =>
      reused(
        changes(
          'client',
          {
            'src/m.ts': 'export const v = 1;\n',
            'src/a.spec.ts': two(
              "import { v } from './m';",
              'expect(v).toBe(1); expect(typeof document).toBe("object");',
            ),
          },
          [[['src/m.ts', '= 1', '= 2']], [['src/m.ts', '= 2', '= 1']]],
          { test: { environment: 'happy-dom' } },
        ).then((seen) => {
          expect(stripVTControlCharacters(seen[1]!.tool.out)).toMatch(
            /\b1 ran, 1 cached/,
          );
          return seen;
        }),
      ));
  },
);

const PASS = 'expect(1).toBe(1);';

const firstWrite = (
  name: string,
  s: string,
  imports: string,
  read: string,
  write: string,
) =>
  changes(
    name,
    {
      'src/s.ts': s,
      'src/c.spec.ts': `${H}${imports}\nit('w', () => { ${PASS} });\nit('r', () => { ${read} });\n`,
    },
    [[['src/c.spec.ts', PASS, write]]],
  );

describe(
  "a test starts writing a property through a namespace's member, a later test reads it",
  { timeout: 300_000 },
  () => {
    const S = 'export const box = { x: 0 };\nexport default box;\n';

    it('written and read through the namespace', () =>
      firstWrite(
        'ns-member',
        S,
        "import * as ns from './s';",
        'expect(ns.box.x).toBe(0);',
        'ns.box.x = 1;',
      ));

    it('written through the namespace, read through a named import', () =>
      firstWrite(
        'ns-member-named',
        S,
        "import * as ns from './s';\nimport { box } from './s';",
        'expect(box.x).toBe(0);',
        'ns.box.x = 1;',
      ));

    it("the namespace's default", () =>
      firstWrite(
        'ns-default',
        S,
        "import * as ns from './s';",
        'expect(ns.default.x).toBe(0);',
        'ns.default.x = 1;',
      ));

    it('a property deleted through the namespace, read through a named import', () =>
      firstWrite(
        'ns-delete',
        'export const box: { x?: number } = { x: 0 };\n',
        "import * as ns from './s';\nimport { box } from './s';",
        'expect(box.x).toBe(0);',
        'delete ns.box.x;',
      ));
  },
);
