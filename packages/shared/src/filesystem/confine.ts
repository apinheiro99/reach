// Root confinement against check/use races (Issue #284). The one owner of how a path below a trusted root is reached.
//
// Linux: every directory is reached from an already-open parent directory descriptor through /proc/self/fd/<fd>/<name>,
// opened O_DIRECTORY|O_NOFOLLOW, and the final file is opened O_NOFOLLOW relative to that pinned parent. A component
// renamed or replaced by a symlink after the walk cannot redirect the operation: it stays bound to the objects already
// opened. Without /proc/self/fd the operation fails closed; there is no pathname fallback on Linux.
//
// Other hosts (Windows, macOS): Node exposes no handle-relative open, so confinement is BEST EFFORT: every component is
// checked with lstat (symlinks, junctions and reparse points Node can see are refused) and the directory's realpath must
// stay inside the root. A concurrent swap between that check and the use is NOT prevented there.
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { FsError } from "./errors.ts";
import { isInsideRoot, type PathPlatform } from "./path-policy.ts";

const PROC_FD = "/proc/self/fd";
const PINNED = process.platform === "linux";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NOFOLLOW;

/** Internal test seam (not exported by the package): runs after a directory is pinned, before it is used. */
export const confineHooks: { afterPin?: (segments: string[]) => void } = {};

const symlinkRefused = (): FsError => new FsError("SYMLINK_REFUSED", "path is or passes through a symlink; access through symlinks is not permitted");

/** Maps the errno of a nofollow open of `at` to the shared refusal vocabulary (O_DIRECTORY on a symlink reports ENOTDIR). */
function openError(err: unknown, at: string, name: string): unknown {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ELOOP" || ((code === "ENOTDIR" || code === "ENOENT") && lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())) return symlinkRefused();
  if (code === "ENOENT" || code === "ENOTDIR") return new FsError("NOT_FOUND", `no such path: ${name}`);
  return err;
}

/** A directory below the root, held open (Linux) or checked by path (best effort). Close it when done. */
export class PinnedDir {
  private readonly fd: number | null;
  private readonly abs: string;

  private constructor(fd: number | null, abs: string) {
    this.fd = fd;
    this.abs = abs;
  }

  /** Pins root/segments[0]/.../segments[n-1]; `create` makes missing directories, never through a symlink. */
  static open(root: string, segments: string[], platform: PathPlatform, create = false): PinnedDir {
    let dir: PinnedDir;
    if (PINNED) {
      if (!existsSync(PROC_FD)) throw new FsError("DENIED", `${PROC_FD} is unavailable; confined filesystem access cannot be guaranteed`);
      dir = new PinnedDir(openSync(root, DIR_FLAGS), root);
    } else {
      dir = new PinnedDir(null, root);
    }
    try {
      for (const segment of segments) {
        const next = dir.child(segment, create);
        dir.close();
        dir = next;
      }
      if (!PINNED && !isInsideRoot(root, realpathSync(dir.abs), platform)) throw new FsError("OUTSIDE_ROOT", "path resolves outside the root");
    } catch (err) {
      dir.close();
      throw err;
    }
    confineHooks.afterPin?.(segments);
    return dir;
  }

  /** The path that reaches `name` inside THIS directory (the directory itself when name is empty). */
  at(name = ""): string {
    const base = this.fd === null ? this.abs : `${PROC_FD}/${this.fd}`;
    return name ? `${base}/${name}` : base;
  }

  /** Opens the sub-directory `name`, never following a symlink. */
  child(name: string, create = false): PinnedDir {
    if (this.fd === null) {
      const abs = path.join(this.abs, name);
      let st = lstatSync(abs, { throwIfNoEntry: false });
      if (!st && create) {
        mkdirSync(abs);
        st = lstatSync(abs);
      }
      if (!st) throw new FsError("NOT_FOUND", `no such path: ${name}`);
      if (st.isSymbolicLink()) throw symlinkRefused();
      if (!st.isDirectory()) throw new FsError("NOT_FOUND", `no such path: ${name}`);
      return new PinnedDir(null, abs);
    }
    try {
      return new PinnedDir(openSync(this.at(name), DIR_FLAGS), path.join(this.abs, name));
    } catch (err) {
      if (!create || (err as NodeJS.ErrnoException).code !== "ENOENT") throw openError(err, this.at(name), name);
    }
    try {
      mkdirSync(this.at(name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    return this.child(name);
  }

  /** Opens the file `name` in this directory without following a final symlink; the caller closes the fd. */
  openFile(name: string, flags: number = constants.O_RDONLY): number {
    if (this.fd === null && lstatSync(this.at(name), { throwIfNoEntry: false })?.isSymbolicLink()) throw symlinkRefused();
    try {
      return openSync(this.at(name), flags | NOFOLLOW);
    } catch (err) {
      throw openError(err, this.at(name), name);
    }
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
  }
}

/** Runs `fn` on a pinned directory and always closes it. */
export function withPinnedDir<T>(root: string, segments: string[], platform: PathPlatform, fn: (dir: PinnedDir) => T, create = false): T {
  const dir = PinnedDir.open(root, segments, platform, create);
  try {
    return fn(dir);
  } finally {
    dir.close();
  }
}
