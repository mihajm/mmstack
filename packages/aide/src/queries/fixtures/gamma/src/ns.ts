import * as kit from '../vendor/kit/index.ts';

export function viaNamespace(): unknown {
  return kit.sensitiveEqual;
}

export const loud = (v: { readonly shout: string }): string => v.shout;
