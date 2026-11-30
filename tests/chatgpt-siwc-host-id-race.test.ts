import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const race = vi.hoisted(() => ({ winner: undefined as string | undefined }));

// Another sign-in publishes its host id between this one's read and its publish.
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    linkSync: (existing: string, target: string) => {
      if (race.winner) actual.writeFileSync(target, `${race.winner}\n`, { mode: 0o600 });
      return actual.linkSync(existing, target);
    },
  };
});

import { loadOrCreateSiwcHostId, siwcHostIdPath } from '../src/oauth/chatgpt-siwc.js';

let home: string;
const prevHome = process.env.CLODEX_HOME;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-siwc-host-race-'));
  process.env.CLODEX_HOME = home;
});
afterEach(() => {
  race.winner = undefined;
  if (prevHome === undefined) delete process.env.CLODEX_HOME;
  else process.env.CLODEX_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe('concurrent first sign-ins', () => {
  it('agree on the id the first publisher wrote, and leave no temp file behind', () => {
    race.winner = 'urn:uuid:11111111-2222-4333-8444-555555555555';
    expect(loadOrCreateSiwcHostId()).toBe(race.winner);
    expect(readFileSync(siwcHostIdPath(), 'utf8').trim()).toBe(race.winner);
    expect(readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
});
