import {
  InjectionToken,
  inject,
} from '../../gamma/vendor/@angular/core/index.ts';

/** A token whose default factory loads a module lazily: a token boundary and a lazy one. */
export const LAZY_PAGE = new InjectionToken<unknown>('page', {
  factory: () => () => import('./card.ts'),
});

export function readPage() {
  return inject(LAZY_PAGE);
}
