// The Raw Logs read model: the retained canonical files (`reach*.log`, `audit*.log`, `exec-*.log`) directly under the configured log
// directory, listed and read as they are. A file is identified only by a name that matches one of the three canonical families, so a path,
// a separator or a traversal can never reach file IO; the file is opened without following a link and must be a regular file once open.
// It writes nothing and owns no retention: rotation stays with the writers.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import path from "node:path";
import { DEFAULT_LOGGING } from "@reach-mcp/shared/logging";
import { EXEC_LOG_FILE } from "./exec-transcripts.ts";
import { CANONICAL } from "./log-reader.ts";

export type RawLogKind = "server" | "audit" | "exec";
export type RawLogFile = { name: string; kind: RawLogKind; size: number; modified: string };

/** The most one read returns: the tail of a file, as large as the default size one writer segment may reach. */
export const RAW_LOG_MAX_BYTES = DEFAULT_LOGGING.max_bytes;

/** The family of a canonical name, or null for anything else (including every name with a separator). */
export function rawLogKind(name: string): RawLogKind | null {
  if (CANONICAL.test(name)) return name.startsWith("audit") ? "audit" : "server";
  return EXEC_LOG_FILE.test(name) ? "exec" : null;
}

/** The canonical regular files of `dir`, newest first; a symlink, a directory or any other name is not listed. */
export function listRawLogs(dir: string): RawLogFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const kind = rawLogKind(name);
      try {
        const stat = lstatSync(path.join(dir, name));
        return kind && stat.isFile() ? [{ name, kind, size: stat.size, modified: stat.mtime.toISOString() }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : a.name < b.name ? 1 : -1));
}

/** The text of one canonical file (its last RAW_LOG_MAX_BYTES when larger), or null when the name is not canonical or the file is not a regular file. */
export function readRawLog(dir: string, name: string): string | null {
  if (!rawLogKind(name)) return null;
  try {
    const fd = openSync(path.join(dir, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const length = Math.min(stat.size, RAW_LOG_MAX_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, stat.size - length);
      return buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
