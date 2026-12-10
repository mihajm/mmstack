import { LOADERS } from './loaders.ts';

export const openPage = () => LOADERS.page();

export function openCard() {
  return LOADERS['card']();
}
