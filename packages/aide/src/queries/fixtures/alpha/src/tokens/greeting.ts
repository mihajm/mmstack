import { InjectionToken, inject } from '../../vendor/@angular/core/index.ts';

export const GREETING = new InjectionToken<string>('greeting');

export const GREETING_PROVIDERS = [{ provide: GREETING, useValue: 'hello' }];

export function greet(): string {
  return inject(GREETING);
}
