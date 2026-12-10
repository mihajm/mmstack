import { InjectionToken, inject } from '../vendor/@angular/core/index.ts';
import { ColumnsEditor } from './columns-editor.ts';

export const BUILT_IN = [ColumnsEditor];

/**
 * The table of editors,
 * by kind.
 *
 * Everything here is provided at the root.
 * @see BUILT_IN
 */
export const REGISTRY = new InjectionToken<readonly unknown[]>('registry', {
  factory: () => BUILT_IN,
});

export function Field(): readonly unknown[] {
  return inject(REGISTRY);
}
