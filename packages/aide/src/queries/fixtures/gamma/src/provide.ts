import { REGISTRY } from './registry.ts';

export const EXTRA_EDITORS = ['extra'];

export function provideEditors(): unknown[] {
  return [{ provide: REGISTRY, useValue: EXTRA_EDITORS, multi: true }];
}
