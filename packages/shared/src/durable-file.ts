// The one durable atomic file replacement of REACH (Issue #288). A reader sees the old content or the new content, never a
// partial one, and a successful return means the new content survives a crash:
//   POSIX:   temp create -> write -> fsync(file) -> close -> rename over the target -> fsync(parent directory).
//   Windows: the same up to the rename; a directory cannot be opened for fsync there, so the rename's durability rests on
//            the NTFS metadata journal. This is the stated boundary, not a claim of POSIX directory-fsync semantics.
// A failure before the rename removes the temp file and leaves the old target. A failure at the directory fsync is thrown
// as is: the new content may already be visible, and nothing is rolled back.
import fs from "node:fs";
import path from "node:path";

export interface DurableWriteOptions {
  /** Mode of the new file; private state keeps the 0600 default. */
  mode?: number;
}

export function writeFileDurable(file: string, text: string, options: DurableWriteOptions = {}): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const fd = fs.openSync(tmp, "w", options.mode ?? 0o600);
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
