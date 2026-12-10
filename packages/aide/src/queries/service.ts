// Ties the config, the store and the queries together: pick the projects a call is about, bring their
// facts up to date, answer, and say how fresh the answer is.
import type { ProjectConfig } from './config.ts';
import {
  findDeclaration,
  packageCandidates,
  reach,
  references,
  token,
} from './queries.ts';
import type { Named, ProjectFacts } from './queries.ts';
import type { Store } from './store.ts';

const str = { type: 'string' } as const;
const pick = (values: readonly string[]) => ({ type: 'string', enum: values });
const schema = (
  properties: Record<string, unknown>,
  required: readonly string[],
) => ({
  type: 'object',
  properties,
  required,
});
const projectArg = {
  type: 'string',
  description:
    'Limit the query to one project from the server config. Default: all projects.',
};
const docArg = (on: boolean) => ({
  type: 'boolean',
  description: `Return each declaration's leading doc comment (first paragraph, as written, capped at 300 characters). Default: ${on}.`,
});
const UNITS =
  ' Top-level code that is not a named declaration is a unit too: "default" for an `export default` expression (or an anonymous default function or class), and one "(top-level)" per file for other statements (calls, assignments, destructuring). A dynamic import() that hands the module on whole is a use of its default export.';

export const TOOLS = [
  {
    name: 'find_declaration',
    description:
      'Find top-level declarations (function, class, const, interface, type alias, enum, namespace) by exact name. Returns project, kind, whether exported, part, file and leading doc comment for each. When no project declares the name but packages outside the projects export a symbol of that name that is used here, returns { declarations: [], packages: [{ project, package, users }] }.',
    inputSchema: schema({ name: str, project: projectArg, doc: docArg(true) }, [
      'name',
    ]),
  },
  {
    name: 'references',
    description:
      'Direct references to or from a top-level declaration, resolved by the TypeScript checker. direction "users": declarations that mention it by name; "uses": declarations it mentions. mode "runtime": outside type positions; "type-only": only inside types; "any": both (default). A name declared more than once returns the candidates; pass "file" or "project" to pick one. With "package" (direction "users"): the declarations that use the export "name" of that package (outside the projects: a node_modules package, or an excluded library under the root, named by its package.json name or folder), through imports and re-exports inside the projects; a name no project declares lists the candidate packages.' +
      UNITS,
    inputSchema: schema(
      {
        name: str,
        file: str,
        project: projectArg,
        direction: pick(['users', 'uses']),
        mode: pick(['runtime', 'type-only', 'any']),
        package: {
          type: 'string',
          description:
            'A package that exports "name", e.g. "@mmstack/primitives".',
        },
        doc: docArg(false),
      },
      ['name'],
    ),
  },
  {
    name: 'reach',
    description:
      'Everything reachable from a top-level declaration through references at any depth, with the depth of each, the declaration it was reached through ("via", as file::name), and a count per part. direction "users": what depends on it; "uses": what it depends on. mode as in references (default "runtime"). By default the walk stops at an injection token (an InjectionToken that is injected or provided): the token is a row (stop "token") and is listed under "boundaries" with its direct fan in the walked direction and "beyond", the declarations past it that were not listed; "unlisted" is the exact total left out. A token boundary shows both sides: every provider entry ("providers", with declaration, file, kind value / class / factory / existing / default-factory, and multi) and every injector ("injectors"), each list capped at 20 with "providerCount" and "injectorCount"; and "arrivedThrough": the token\'s own declaration (users), a reference to it (uses), or a provider entry that provides the walked declaration under it. Walking users, a declaration provided under a token reaches the token through that entry. Which provider wins for an injector is decided at run time and is not claimed. "throughTokens": true walks on through tokens (and ignores provider entries). The walk also stops at a dynamic import() (a lazy loader, such as a map of () => import(x) entries): its users depend on what it loads by key, not on one module. Walking users, the declaration holding the import() is a row (stop "lazy") whose users are not walked; walking uses, what it imports dynamically is not walked, its static uses are. An import stepped into in place (import(x).then((m) => m.Y), (await import(x)).Y) is a lazy boundary too, landing on the named export Y; a declaration that also refers to that export statically is walked as usual. A lazy boundary lists "loads" (file, the unit it lands on, whole) and its direct "users", each capped at 20 with "loadCount" and "userCount", plus "fan", "beyond" and "arrivedThrough" (the import() the walk came through, or the reference that reached the holder); "throughLazy": true walks on through them, independently of "throughTokens", and a declaration that is both kinds of boundary is listed under both.' +
      UNITS,
    inputSchema: schema(
      {
        name: str,
        file: str,
        project: projectArg,
        direction: pick(['users', 'uses']),
        mode: pick(['runtime', 'type-only', 'any']),
        throughTokens: {
          type: 'boolean',
          description: 'Walk on through injection tokens. Default: false.',
        },
        throughLazy: {
          type: 'boolean',
          description:
            'Walk on through dynamic import() edges (lazy loaders), whole or stepped. Default: false.',
        },
        maxFan: {
          type: 'number',
          description:
            'Also stop at declarations whose direct fan (users for "users", uses for "uses", counted in the chosen mode) is above this, listing them under "boundaries" (stop "fan"). No default. Distribution on studio-builder, declarations with at least one edge (p50 / p90 / p95 / p99 / p99.5 / max): users any 1 / 5 / 9 / 25 / 39 / 485; users runtime 1 / 4 / 6 / 17 / 28 / 208; uses any 2 / 9 / 12 / 26 / 36 / 101; uses runtime 2 / 8 / 12 / 26 / 33 / 78.',
        },
        doc: docArg(false),
      },
      ['name'],
    ),
  },
  {
    name: 'refresh',
    description:
      'Bring the facts up to date now and say what that took. Without "full", re-reads only what changed since the last extraction (as every query does first); with "full": true, extracts every file again. Default: all projects.',
    inputSchema: schema({ project: projectArg, full: { type: 'boolean' } }, []),
  },
  {
    name: 'token',
    description:
      'For an Angular injection token (or injectable class) by name: where it is declared, every provider entry for it and every inject() call of it, each with the enclosing declaration, part and file.',
    inputSchema: schema({ name: str, project: projectArg }, ['name']),
  },
] as const;

type Args = Record<string, unknown>;
const text = (args: Args, key: string): string | undefined =>
  typeof args[key] === 'string' ? args[key] : undefined;

const DIRECTIONS = ['users', 'uses'] as const;
const MODES = ['runtime', 'type-only', 'any'] as const;
const oneOf = <T extends string>(
  values: readonly T[],
  value: string | undefined,
): T | undefined => values.find((v) => v === value);

const flag = (args: Args, key: string): boolean | undefined =>
  typeof args[key] === 'boolean' ? args[key] : undefined;

const named = (a: Args): Named => {
  const direction = oneOf(DIRECTIONS, text(a, 'direction'));
  const mode = oneOf(MODES, text(a, 'mode'));
  const file = text(a, 'file');
  const pkg = text(a, 'package');
  const doc = flag(a, 'doc');
  const throughTokens = flag(a, 'throughTokens');
  const throughLazy = flag(a, 'throughLazy');
  const maxFan = typeof a['maxFan'] === 'number' ? a['maxFan'] : undefined;
  return {
    name: text(a, 'name') ?? '',
    ...(file ? { file } : {}),
    ...(direction ? { direction } : {}),
    ...(mode ? { mode } : {}),
    ...(pkg ? { package: pkg } : {}),
    ...(doc === undefined ? {} : { doc }),
    ...(throughTokens === undefined ? {} : { throughTokens }),
    ...(throughLazy === undefined ? {} : { throughLazy }),
    ...(maxFan === undefined ? {} : { maxFan }),
  };
};

const find = (p: readonly ProjectFacts[], a: Args) => {
  const name = text(a, 'name') ?? '';
  const doc = flag(a, 'doc');
  const rows = findDeclaration(p, {
    name,
    ...(doc === undefined ? {} : { doc }),
  });
  const packages = rows.length ? [] : packageCandidates(p, name);
  return packages.length ? { declarations: rows, packages } : rows;
};

const QUERIES: Record<
  string,
  (projects: readonly ProjectFacts[], args: Args) => unknown
> = {
  find_declaration: find,
  references: (p, a) => references(p, named(a)),
  reach: (p, a) => reach(p, named(a)),
  token: (p, a) => token(p, { name: text(a, 'name') ?? '' }),
};

export interface Answer {
  readonly text: string;
  readonly isError: boolean;
}

export const makeService = (
  projects: () => readonly ProjectConfig[],
  store: Store,
) => {
  const call = (tool: string, args: Args): Answer => {
    const query = tool === 'refresh' ? () => 'refreshed' : QUERIES[tool];
    if (!query) return { text: `unknown tool ${tool}`, isError: true };
    if (
      tool !== 'refresh' &&
      (typeof args['name'] !== 'string' || !args['name'])
    ) {
      return {
        text: JSON.stringify({ error: '"name" is required' }),
        isError: true,
      };
    }
    const all = projects();
    const wanted = text(args, 'project');
    const chosen = wanted ? all.filter((p) => p.name === wanted) : all;
    if (!chosen.length) {
      const names = all.map((p) => p.name).join(', ');
      return {
        text: JSON.stringify({
          error: `no project ${wanted}; known: ${names}`,
        }),
        isError: true,
      };
    }
    const full = tool === 'refresh' && args['full'] === true;
    const fresh = chosen.map((config) => ({
      config,
      got: store.get(config, { full }),
    }));
    const result = query(
      fresh.map(({ config, got }) => ({
        project: config.name,
        facts: got.facts,
      })),
      args,
    );
    const facts = fresh.map(({ config, got }) => {
      const row: Record<string, unknown> = {
        project: config.name,
        root: config.root,
        extractedAt: got.facts.meta.extractedAt,
        refreshed: got.refreshed,
      };
      if (got.reason) row['reason'] = got.reason;
      // What the refresh did: full or incremental, how many files it read, how long it took.
      if (got.refreshed)
        Object.assign(row, { mode: got.mode, files: got.files, ms: got.ms });
      return row;
    });
    const isError = !!result && typeof result === 'object' && 'error' in result;
    return { text: JSON.stringify({ result, facts }), isError };
  };
  return { call };
};
