import type { TreeFacts } from './tree';

/** The facts of a run whose code was bundled before vitest loads it: native namespaces, named files, calls on calls placed early. */
export const NATIVE_FACTS: TreeFacts = {
  namespaces: 'native',
  named: true,
  callOnCallEarly: true,
};
