import { lstatSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const scope = resolve(import.meta.dirname, '../../node_modules/@mmstack');

const isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

mkdirSync(scope, { recursive: true });
for (const name of ['alibi', 'alibi-angular']) {
  const at = join(scope, name);
  if (isLink(at)) unlinkSync(at);
  symlinkSync(`../../dist/packages/${name}`, at, 'dir');
}
