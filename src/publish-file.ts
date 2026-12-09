// src/publish-file.ts — replace a file atomically by copy-to-temp then rename.

import { chmodSync, copyFileSync, renameSync, rmSync } from 'node:fs';

/**
 * Copy `from` over `to` by writing a temp file beside it and renaming, so `to` is
 * replaced as a whole new inode rather than rewritten underneath anything holding
 * it. Used for patch backup files, for the live binary on `clodex patch --restore`,
 * and for the Windows VS Code launcher.
 *
 * A plain `copyFileSync` of a ~250 MB binary that is interrupted (Ctrl-C, crash,
 * ENOSPC) leaves a TRUNCATED file under a name asserting its content hash. That
 * is the one corruption content-addressing cannot notice without re-hashing, and
 * it made `clodex patch` fail permanently with a misleading extraction error.
 * `rename` within one directory is atomic, so the destination is either absent
 * (or its previous content) or complete — never half-written.
 *
 * `mode` is applied to the temp file before the rename. `copyFileSync` takes the
 * SOURCE's mode, not the destination's, so a rename without this would publish a
 * binary carrying whatever permissions the backup file happened to have.
 */
export function publishFileByRename(from: string, to: string, mode?: number): void {
  const temp = `${to}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    copyFileSync(from, temp);
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, to);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // best effort — the temp name is unique and does not match the scanner's
      // `claude-*.orig` pattern, so a leftover is never mistaken for a backup.
    }
    throw err;
  }
}
