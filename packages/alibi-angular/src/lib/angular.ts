import type { Addon } from '@mmstack/alibi/addon';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { edges } from './angular.edges';
import {
  ANGULAR,
  builderPlatform,
  builtPart,
  type BuilderOptions,
} from './platform.built';

const DIR = dirname(fileURLToPath(import.meta.url));

/** The Angular unit-test builder's add-on. */
export function angular(options: BuilderOptions = {}): Addon {
  return {
    name: ANGULAR,
    tool: { dir: DIR, entries: ['angular', 'executor', 'ng'] },
    platform: builderPlatform(options),
    edges,
    part: builtPart,
  };
}
