export interface Circle {
  readonly radius: number;
}

export const PI = 3.14;

export function makeCircle(radius: number): Circle {
  return { radius };
}

export function area(c: Circle): number {
  return PI * c.radius * c.radius;
}
