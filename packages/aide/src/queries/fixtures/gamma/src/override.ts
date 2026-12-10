import { REGISTRY } from './registry.ts';

export class CustomEditors {
  readonly kind = 'custom';
}

export const OVERRIDE = [{ provide: REGISTRY, useClass: CustomEditors }];
