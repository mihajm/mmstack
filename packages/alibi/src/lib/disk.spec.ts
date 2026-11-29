import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ABSENT, NOT_A_FOLDER, NOT_A_LINK, disk, factsOf } from './disk';

const fresh = () => realpathSync(mkdtempSync(join(tmpdir(), 'alibi-disk-')));
const now = (root: string, key: string) => disk(root).fact(key);

describe('a read key against the disk', () => {
  it('content: the bytes, and what an absent file and a folder are', () => {
    const root = fresh();
    writeFileSync(join(root, 'a.txt'), 'one');
    const was = now(root, 'content:a.txt');
    expect(was).toBe(createHash('sha256').update('one').digest('hex'));
    writeFileSync(join(root, 'a.txt'), 'one');
    expect(now(root, 'content:a.txt')).toBe(was);
    writeFileSync(join(root, 'a.txt'), 'two');
    expect(now(root, 'content:a.txt')).not.toBe(was);
    expect(now(root, 'content:none.txt')).toBe(ABSENT);
    mkdirSync(join(root, 'd'));
    expect(now(root, 'content:d')).toBe('not a file');
  });

  it('content: a file holding the word for absent is not absent, nor is an empty one', () => {
    const root = fresh();
    writeFileSync(join(root, 'word.txt'), ABSENT);
    writeFileSync(join(root, 'empty.txt'), '');
    expect(now(root, 'content:word.txt')).not.toBe(ABSENT);
    expect(now(root, 'content:empty.txt')).not.toBe(ABSENT);
    expect(now(root, 'content:word.txt')).not.toBe(
      now(root, 'content:empty.txt'),
    );
  });

  it('listing: the sorted names, moved by a file added, not by a nested one', () => {
    const root = fresh();
    mkdirSync(join(root, 'd', 'inner'), { recursive: true });
    writeFileSync(join(root, 'd', 'b.txt'), 'b');
    const was = now(root, 'listing:d');
    writeFileSync(join(root, 'd', 'inner', 'deep.txt'), 'x');
    writeFileSync(join(root, 'd', 'b.txt'), 'changed');
    expect(now(root, 'listing:d')).toBe(was);
    writeFileSync(join(root, 'd', 'a.txt'), 'a');
    const added = now(root, 'listing:d');
    expect(added).not.toBe(was);
    unlinkSync(join(root, 'd', 'a.txt'));
    expect(now(root, 'listing:d')).toBe(was);
  });

  it('listing: an absent folder, an empty one and a file are three facts', () => {
    const root = fresh();
    mkdirSync(join(root, 'empty'));
    writeFileSync(join(root, 'f'), '');
    const facts = ['listing:none', 'listing:empty', 'listing:f'].map((k) =>
      now(root, k),
    );
    expect(facts[0]).toBe(ABSENT);
    expect(facts[2]).toBe(NOT_A_FOLDER);
    expect(new Set(facts).size).toBe(3);
  });

  it('subtree: moved by a file added anywhere under it; contents: also by a nested file changed', () => {
    const root = fresh();
    mkdirSync(join(root, 't', 'a', 'b'), { recursive: true });
    writeFileSync(join(root, 't', 'a', 'b', 'x.txt'), 'x');
    const tree = now(root, 'subtree:t');
    const all = now(root, 'contents:t');
    writeFileSync(join(root, 't', 'a', 'b', 'x.txt'), 'changed');
    expect(now(root, 'subtree:t')).toBe(tree);
    expect(now(root, 'contents:t')).not.toBe(all);
    writeFileSync(join(root, 't', 'a', 'b', 'y.txt'), 'y');
    expect(now(root, 'subtree:t')).not.toBe(tree);
  });

  it('presence: absent, a file, a folder, flipping both ways, and a link named as one', () => {
    const root = fresh();
    const p = join(root, 'p');
    expect(now(root, 'presence:p')).toBe(ABSENT);
    writeFileSync(p, '');
    expect(now(root, 'presence:p')).toBe('file');
    unlinkSync(p);
    expect(now(root, 'presence:p')).toBe(ABSENT);
    mkdirSync(p);
    expect(now(root, 'presence:p')).toBe('folder');
    rmdirSync(p);
    expect(now(root, 'presence:p')).toBe(ABSENT);
    symlinkSync(join(root, 'target'), join(root, 'l'));
    expect(now(root, 'presence:l')).toBe('link to absent');
    writeFileSync(join(root, 'target'), '');
    expect(now(root, 'presence:l')).toBe('link to file');
    expect(now(root, 'presence:.')).toBe('folder');
    expect(now(root, 'presence:p/under')).toBe(ABSENT);
  });

  it('stat: moved by the size, the modification time and the mode, where presence stays; absent and a folder are facts of their own', () => {
    const root = fresh();
    const f = join(root, 'f');
    writeFileSync(f, 'four');
    const was = now(root, 'stat:f');
    expect(was.startsWith('file 4 ')).toBe(true);
    expect(now(root, 'stat:f')).toBe(was);
    writeFileSync(f, 'four!');
    const grown = now(root, 'stat:f');
    expect(grown).not.toBe(was);
    expect(now(root, 'presence:f')).toBe('file');
    utimesSync(f, 1, 1);
    const touched = now(root, 'stat:f');
    expect(touched).not.toBe(grown);
    chmodSync(f, 0o600);
    expect(now(root, 'stat:f')).not.toBe(touched);
    expect(now(root, 'stat:none')).toBe(ABSENT);
    mkdirSync(join(root, 'd'));
    expect(now(root, 'stat:d').startsWith('folder ')).toBe(true);
    expect(now(root, 'stat:f/under')).toBe(ABSENT);
  });

  it('stat: of a link, the link itself and where it leads, each moving the fact', () => {
    const root = fresh();
    writeFileSync(join(root, 't1'), 'one');
    writeFileSync(join(root, 't2'), 'other');
    symlinkSync('t1', join(root, 'l'));
    const was = now(root, 'stat:l');
    expect(was).toMatch(/^link \d+ \d+ \d+ to file 3 /);
    writeFileSync(join(root, 't1'), 'one more');
    const target = now(root, 'stat:l');
    expect(target).not.toBe(was);
    unlinkSync(join(root, 'l'));
    symlinkSync('t2', join(root, 'l'));
    expect(now(root, 'stat:l')).not.toBe(target);
    symlinkSync('none', join(root, 'dangling'));
    expect(now(root, 'stat:dangling')).toMatch(/^link .* to absent$/);
  });

  it('link: the text the link holds, not where it leads; a file and an absent path are facts of their own', () => {
    const root = fresh();
    writeFileSync(join(root, 't1'), 'same');
    writeFileSync(join(root, 't2'), 'same');
    writeFileSync(join(root, ABSENT), '');
    symlinkSync('t1', join(root, 'l'));
    const was = now(root, 'link:l');
    expect(was).not.toBe(now(root, 'presence:l'));
    unlinkSync(join(root, 'l'));
    symlinkSync('t2', join(root, 'l'));
    expect(now(root, 'link:l')).not.toBe(was);
    expect(now(root, 'presence:l')).toBe('link to file');
    unlinkSync(join(root, 'l'));
    symlinkSync('./t1', join(root, 'l'));
    expect(now(root, 'link:l')).not.toBe(was);
    unlinkSync(join(root, 'l'));
    symlinkSync('t1', join(root, 'l'));
    expect(now(root, 'link:l')).toBe(was);
    symlinkSync(ABSENT, join(root, 'w'));
    expect(now(root, 'link:w')).not.toBe(ABSENT);
    expect(now(root, 'link:t1')).toBe(NOT_A_LINK);
    expect(now(root, 'link:none')).toBe(ABSENT);
    expect(now(root, 'link:t1/under')).toBe(ABSENT);
  });

  it('real: where the path leads, moved by any link on the way, the same for a link and its target', () => {
    const root = fresh();
    mkdirSync(join(root, 'a', 'x'), { recursive: true });
    mkdirSync(join(root, 'b', 'x'), { recursive: true });
    writeFileSync(join(root, 'a', 'x', 'f'), 'same');
    writeFileSync(join(root, 'b', 'x', 'f'), 'same');
    symlinkSync('a', join(root, 'via'));
    symlinkSync('x/f', join(root, 'a', 'rel'));
    symlinkSync('x/f', join(root, 'b', 'rel'));
    const was = now(root, 'real:via/rel');
    expect(now(root, 'real:a/x/f')).toBe(was);
    unlinkSync(join(root, 'via'));
    symlinkSync('b', join(root, 'via'));
    expect(now(root, 'real:via/rel')).not.toBe(was);
    expect(now(root, 'presence:via/rel')).toBe('link to file');
    expect(now(root, 'link:via/rel')).toBe(now(root, 'link:a/rel'));
    unlinkSync(join(root, 'via'));
    symlinkSync('a', join(root, 'via'));
    expect(now(root, 'real:via/rel')).toBe(was);
    expect(now(root, 'real:none')).toBe(ABSENT);
    symlinkSync('gone', join(root, 'broken'));
    expect(now(root, 'real:broken')).toBe(ABSENT);
    expect(now(root, 'real:.')).not.toBe(ABSENT);
    expect(new Set([now(root, 'real:.'), was, ABSENT]).size).toBe(3);
  });

  it('real: relative to the real root inside it, so a moved checkout keeps it; absolute outside it', () => {
    const outside = fresh();
    writeFileSync(join(outside, 'o.txt'), 'o');
    const build = () => {
      const root = fresh();
      mkdirSync(join(root, 'd'));
      writeFileSync(join(root, 'd', 'f'), 'f');
      symlinkSync('d/f', join(root, 'in'));
      symlinkSync(join(outside, 'o.txt'), join(root, 'out'));
      return root;
    };
    const one = build();
    const two = build();
    expect(now(one, 'real:in')).toBe(now(two, 'real:in'));
    expect(now(one, 'real:.')).toBe(now(two, 'real:.'));
    expect(now(one, 'real:out')).toBe(now(two, 'real:out'));
    expect(now(one, 'real:out')).toContain(join(outside, 'o.txt'));
    const spelled = fresh();
    symlinkSync(one, join(spelled, 'root'));
    expect(now(join(spelled, 'root'), 'real:in')).toBe(now(one, 'real:in'));
  });

  it('trusts the stat cache for a file whose stamp did not move, and hands its stamps back', () => {
    const root = fresh();
    const path = join(root, 'a.txt');
    writeFileSync(path, 'a');
    const s = statSync(path, { bigint: true });
    const stamp = {
      size: String(s.size),
      mtime: String(s.mtimeNs),
      ctime: String(s.ctimeNs),
      ino: String(s.ino),
      hash: 'kept',
    };
    const d = disk(root, { [path]: stamp });
    expect(d.fact('content:a.txt')).toBe('kept');
    expect(d.cache()[path]).toEqual(stamp);
  });

  it('refuses a key no recorder makes, and takes many keys at once', () => {
    const root = fresh();
    expect(() => now(root, 'other:a')).toThrow('not a read key: other:a');
    expect(() => now(root, 'content:../a')).toThrow('not a read key');
    expect(factsOf(root, ['presence:a', 'listing:.'])).toEqual(
      new Map([
        ['presence:a', ABSENT],
        ['listing:.', now(root, 'listing:.')],
      ]),
    );
  });
});
