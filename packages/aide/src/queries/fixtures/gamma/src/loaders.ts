export const LOADERS = {
  widget: () => import('./widget.ts'),
  stepped: () => import('./columns.ts').then((m) => m.ROW_SCOPE),
};
