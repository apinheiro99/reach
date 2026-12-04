// The one durable atomic file replacement of REACH (Issue #288). A reader sees the old content or the new content, never a
// partial one, on every platform. The crash guarantee differs by platform:
//   POSIX:   temp create -> write -> fsync(file) -> close -> rename over the target -> fsync(parent directory). A successful
//            return means the new content survives a crash.
//   Windows: the same up to the rename. A directory cannot be opened for fsync there, so the rename itself is NOT made
//            durable by this function: after a crash the target may hold the old or the new content. No POSIX-equivalent
//            crash durability is claimed.
// The temp file has a fresh random name and is created exclusively ("wx"), so the requested mode always applies to a new
// inode and a stale or foreign file is never reused. A failure before the rename removes only the temp this call created
// and leaves the old target. A failure at the directory fsync is thrown as is: the new content may already be visible, and
// nothing is rolled back.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface DurableWriteOptions {
  /** Mode of the new file; private state keeps the 0600 default. */
  mode?: number;
}

export function writeFileDurable(file: string, text: string, options: DurableWriteOptions = {}): void {
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(tmp, "wx", options.mode ?? 0o600);
  try {
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  if (process.platform !== "win32") syncDirectory(path.dirname(file));
}

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
