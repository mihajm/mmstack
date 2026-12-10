/** A table of imports stepped into in place: a lazy boundary, landing on the named exports. */
export const STEPPED = {
  inner: () => import('./inner.ts').then((m) => m.Inner),
  list: async () => (await import('./list.ts')).List,
};

export const useStepped = () => STEPPED.inner();
