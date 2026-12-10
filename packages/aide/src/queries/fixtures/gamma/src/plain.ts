import { sensitiveEqual } from './semantics.ts';

export const plain = sensitiveEqual<number>(Object.is);
