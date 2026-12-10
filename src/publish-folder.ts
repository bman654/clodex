// src/publish-folder.ts — publish a folder under its final name only when nothing holds that name,
// and remove a file or folder only while it is still the one judged removable.

import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

export type FolderPublication = 'published' | 'existing';

/**
 * Build a folder in a fresh sibling and rename it to `target` only if `target` does not exist. A
 * populated `target` is never replaced: whoever renamed first wins, and the loser deletes its own
 * copy and uses the winner's. Callers publish content-addressed folders, so two writers racing for
 * one name hold the same bytes.
 *
 * A folder another process may be reading can never be rewritten underneath it, which a copy
 * into place would do.
 */
export function publishFolderByRename(target: string, fill: (folder: string) => void): FolderPublication {
  if (existsSync(target)) return 'existing';
  const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    mkdirSync(temp, { recursive: true });
    fill(temp);
    renameSync(temp, target);
    return 'published';
  } catch (err) {
    rmSync(temp, { recursive: true, force: true });
    // POSIX refuses to rename onto a populated folder (ENOTEMPTY or EEXIST), Windows onto any
    // folder (EPERM). Either way the other writer's folder stands.
    if (existsSync(target)) return 'existing';
    throw err;
  }
}

// ── Removing what another process may replace at any moment ──────────

/** The points a conditional removal can be overtaken at. Tests make other writers act there. */
export type RemovalPoint = 'judged' | 'aside';
export type RemovalSeam = (point: RemovalPoint) => void;
export type Removal = 'removed' | 'kept' | 'absent';

/** A unique sibling of `path`, in the same directory so a rename to it is atomic. */
function asideName(path: string, tag: string): string {
  return `${path}.${tag}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/**
 * Delete the file at `path` only if it is the very file the caller judged, recognised by
 * `isTarget` from its text. Another process may atomically rename a new file onto `path` at any
 * moment (a gateway restarting on the same port), and an unlink by pathname would delete that one.
 *
 * So the file is first renamed aside to a unique name in the same directory, which atomically takes
 * whichever file holds the name at that instant and leaves the name free. Only that renamed file is
 * judged and deleted; anything written to `path` afterwards is untouched. The interleavings, with W
 * a writer that renames a new file onto `path`:
 *
 * 1. W before our rename: we take W's file aside; it is not the target, so it goes back with
 *    `link(aside, path)` and the aside name is unlinked. `link` fails with EEXIST rather than
 *    replace, so if a second writer W' has put a file at `path` meanwhile, W's file is older than
 *    W''s and is dropped: the name holds the newest write either way.
 * 2. W after our rename: `path` was free or holds W's file; we delete only the aside copy, which
 *    is the one we judged. W's file stands.
 * 3. No writer: the aside copy is the target and is deleted.
 *
 * Between our rename and the link back (case 1 only) the name is briefly absent: a reader in that
 * window sees no file and treats the gateway as not running for that one read. A writer whose own
 * conditional removal runs in that window finds nothing to remove, and its file comes back through
 * the link; it is then a file of a stopped gateway, removed by the next sweep (its pid is dead) and
 * already ignored by the mod (`kill -0`).
 *
 * On a file system without hard links (FAT, exFAT, some network shares) `link` fails and the file
 * goes back as a copy of the text judged, created only while `path` is free (`O_CREAT | O_EXCL`):
 * a newer file at `path` makes the create fail with EEXIST and is never overwritten, at any
 * interleaving. What remains is a read, not a lost write: until the copy's one write lands, a
 * reader that opens `path` can see it empty or short, and treats the gateway as not running for
 * that one read, as in the window above.
 */
export function removeFileIfSame(path: string, isTarget: (text: string) => boolean, seam?: RemovalSeam): Removal {
  seam?.('judged');
  const aside = asideName(path, 'aside');
  try {
    renameSync(path, aside);
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'absent' : 'kept';
  }
  seam?.('aside');
  let text: string | undefined;
  try {
    text = readFileSync(aside, 'utf8');
  } catch {
    text = undefined;
  }
  if (text !== undefined && isTarget(text)) {
    rmSync(aside, { force: true });
    return 'removed';
  }
  try {
    linkSync(aside, path);
  } catch (err) {
    if (errorCode(err) !== 'EEXIST' && !putBackByExclusiveCreate(path, text)) {
      // left aside: the sweep removes stale asides
      return 'kept';
    }
    // EEXIST: a newer file holds the name, and ours is older.
  }
  rmSync(aside, { force: true });
  return 'kept';
}

/**
 * Put a file whose name was taken aside back as a copy of `text`, only while `path` is free. True
 * when the aside copy may go: the copy is in place, or a newer file holds the name.
 */
function putBackByExclusiveCreate(path: string, text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    writeFileSync(path, text, { flag: 'wx' });
    return true;
  } catch (err) {
    return errorCode(err) === 'EEXIST';
  }
}

/**
 * Delete the folder at `path` only if `isUnused` still holds for its mtime once nobody can reach it
 * by name any more. Launchers reuse a folder by touching it (`utimes` on `path`), so a check of the
 * mtime followed by a delete by pathname could delete a folder reused in between.
 *
 * The folder is renamed aside to a `.tmp-sweep-` sibling first, so from then on no launcher can
 * touch it by name: a touch that came before the rename shows in the mtime checked after it, and a
 * touch that comes after fails with ENOENT (the launcher then publishes the build again). Only a
 * folder still unused once aside is deleted. A used one is renamed back; if a launcher has already
 * published a fresh copy under the name (folders are content-addressed, so it holds the same
 * build) the rename back fails and the aside copy is dropped. The name is briefly absent while a
 * folder is aside.
 */
export function removeFolderIfUnused(
  path: string,
  isUnused: (mtimeMs: number) => boolean,
  seam?: RemovalSeam,
): Removal {
  seam?.('judged');
  const aside = asideName(path, 'tmp-sweep');
  try {
    renameSync(path, aside);
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'absent' : 'kept';
  }
  seam?.('aside');
  let unused: boolean;
  try {
    unused = isUnused(statSync(aside).mtimeMs);
  } catch {
    unused = false;
  }
  if (unused) {
    rmSync(aside, { recursive: true, force: true });
    return 'removed';
  }
  try {
    renameSync(aside, path);
  } catch {
    // A copy published under the name meanwhile holds the same build. Anything else (a folder
    // Windows will not rename while it is open) stays aside rather than be lost.
    if (existsSync(path)) rmSync(aside, { recursive: true, force: true });
  }
  return 'kept';
}
