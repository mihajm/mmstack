// Stands in for a published package: outside the extraction scope (excluded), named by its manifest.
export function sensitiveEqual<T>(
  base: (a: T, b: T) => boolean,
): (a: T, b: T) => boolean {
  return base;
}

export const shout = (s: string): string => s.toUpperCase();
