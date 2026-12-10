import type { Circle } from './circle.ts';
import { area } from './circle.ts';

export function inscribed(c: Circle): number {
  return (area(c) * 2) / Math.PI;
}
