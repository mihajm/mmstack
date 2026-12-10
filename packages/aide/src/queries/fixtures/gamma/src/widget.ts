import { ROW_SCOPE } from './columns.ts';

export class Widget {
  readonly scope = 'widget';
}

const define = <T>(
  type: T,
  options: { readonly scopes: readonly string[] },
) => ({ type, options });

export default define(Widget, { scopes: [ROW_SCOPE] });
