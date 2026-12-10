import { stamp } from '../out/generated.ts';
import { makeCircle } from './shapes/circle.ts';
import { inscribed } from './shapes/square.ts';

export const report = (): string => `${inscribed(makeCircle(2))} ${stamp}`;
