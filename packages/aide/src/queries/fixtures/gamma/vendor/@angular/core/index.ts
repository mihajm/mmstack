// Stands in for @angular/core: the token query recognizes inject() by the path of its declaration.
export class InjectionToken<_T> {
  readonly description: string;
  constructor(description: string, _options?: { readonly factory?: () => _T }) {
    this.description = description;
  }
  toString(): string {
    return `InjectionToken ${this.description}`;
  }
}

export function inject<T>(token: InjectionToken<T>): T {
  return token as unknown as T;
}
