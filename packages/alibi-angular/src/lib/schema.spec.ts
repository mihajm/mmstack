import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { builderDefaults } from './executor';

const PACKAGE = resolve(import.meta.dirname, '../..');
const workspace = createRequire(join(PACKAGE, '../../package.json'));

type Schema = {
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: unknown;
};

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Schema;

/** A schema of a package the workspace installs, by its path in that package. */
const installed = (name: string, path: string) =>
  read(join(dirname(workspace.resolve(`${name}/package.json`)), path));

const angularSchema = () =>
  installed('@angular/build', 'src/builders/unit-test/schema.json');

describe('the schemas the package ships', () => {
  it('the builder’s schema names every option of the installed Angular unit-test builder, each as that builder’s own schema has it', () => {
    const own = read(join(PACKAGE, 'builder.schema.json'));
    const angular = angularSchema();
    expect(Object.keys(own.properties ?? {}).sort()).toEqual(
      Object.keys(angular.properties ?? {}).sort(),
    );
    expect(own.properties).toEqual(angular.properties);
    expect(own.required ?? []).toEqual(angular.required ?? []);
  });

  it('the executor’s schema names no option and takes any: nx hands every option on as written, and the step makes them with the installed nx executor’s own schema', () => {
    const own = read(join(PACKAGE, 'executor.schema.json'));
    expect([own.properties, own.additionalProperties]).toEqual([{}, true]);
  });
});

describe('the builder’s defaults', () => {
  const cases: Record<string, Record<string, unknown>> = {
    'no option': {},
    'some options': {
      tsConfig: 'projects/p/tsconfig.spec.json',
      include: ['src/a.spec.ts'],
      watch: false,
      coverageThresholds: { lines: 80 },
    },
    'options a default would fill, given': {
      runner: 'vitest',
      exclude: ['x'],
      browsers: ['chromium'],
      splitting: false,
    },
  };

  for (const [name, options] of Object.entries(cases))
    it(`are those the Angular CLI lays under the options, from the shipped schema: ${name}`, async () => {
      const { schema } = workspace('@angular-devkit/core') as {
        schema: {
          CoreSchemaRegistry: new () => {
            addPostTransform(t: unknown): void;
            compile(
              s: unknown,
            ): Promise<
              (d: unknown) => Promise<{ success: boolean; data: unknown }>
            >;
          };
          transforms: { addUndefinedDefaults: unknown };
        };
      };
      const registry = new schema.CoreSchemaRegistry();
      registry.addPostTransform(schema.transforms.addUndefinedDefaults);
      const validate = await registry.compile(
        read(join(PACKAGE, 'builder.schema.json')),
      );
      const cli = await validate(structuredClone(options));
      expect(cli.success).toBe(true);
      const given = structuredClone(options);
      expect(builderDefaults(given)).toStrictEqual(cli.data);
      expect(given).toEqual(options);
    });
});
