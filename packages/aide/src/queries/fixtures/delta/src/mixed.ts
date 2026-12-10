import { Inner } from './inner.ts';

/** Refers to Inner both statically and through an import(): not a lazy edge. */
export const MIXED = [Inner, () => import('./inner.ts').then((m) => m.Inner)];
