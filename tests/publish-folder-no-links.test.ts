// Removing a bridge file only while it is the one judged, on a file system without hard links (FAT,
// exFAT, some network shares): `link` fails there, so a file taken aside that turns out not to be the
// target goes back another way, and must never overwrite a newer file that took the name meanwhile.
// `node:fs` is the real one except that `link` fails as it does there, and a writer can be made to
// act at the last moment before the file goes back.

import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  /** Runs once, just before the file goes back by any means other than `link`. */
  beforePutBack: undefined as (() => void) | undefined,
}));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fire = (): void => {
    const writer = hoisted.beforePutBack;
    hoisted.beforePutBack = undefined;
    writer?.();
  };
  return {
    ...actual,
    linkSync: () => {
      throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
    },
    // Whatever the put-back does first — check that the name is free, or create it — the writer
    // lands right after the check would have answered and right before the name is taken.
    existsSync: (path: import('node:fs').PathLike) => {
      const answer = actual.existsSync(path);
      fire();
      return answer;
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const options = args[2];
      if (typeof options === 'object' && options !== null && 'flag' in options && options.flag === 'wx') fire();
      return actual.writeFileSync(...args);
    },
  };
});

const { removeFileIfSame } = await import('../src/publish-folder.js');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'clodex-no-links-'));
  hoisted.beforePutBack = undefined;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('removeFileIfSame without hard links', () => {
  it('puts a file that is not the target back, by its text', () => {
    const path = join(dir, 'endpoint-1.json');
    writeFileSync(path, 'theirs');
    expect(removeFileIfSame(path, text => text === 'ours')).toBe('kept');
    expect(readFileSync(path, 'utf8')).toBe('theirs');
    expect(readdirSync(dir)).toEqual(['endpoint-1.json']);
  });

  it('never overwrites a newer file that takes the name just before the put-back', () => {
    const path = join(dir, 'endpoint-2.json');
    writeFileSync(path, 'older');
    hoisted.beforePutBack = () => {
      // A gateway restarting on the port publishes as gateways do: a temporary renamed onto the name.
      writeFileSync(`${path}.tmp`, 'newest');
      renameSync(`${path}.tmp`, path);
    };
    expect(removeFileIfSame(path, text => text === 'ours')).toBe('kept');
    expect(hoisted.beforePutBack).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('newest');
    expect(readdirSync(dir)).toEqual(['endpoint-2.json']);
  });

  it('still removes the target itself', () => {
    const path = join(dir, 'endpoint-3.json');
    writeFileSync(path, 'ours');
    expect(removeFileIfSame(path, text => text === 'ours')).toBe('removed');
    expect(readdirSync(dir)).toEqual([]);
  });
});
