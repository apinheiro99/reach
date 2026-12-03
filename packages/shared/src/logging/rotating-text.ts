// The one rotating plain-text file primitive. The operational logs of Server and Client and the Server audit trail each own one
// RotatingTextWriter and nothing else appends, rotates or deletes their files. Files are named by the local date they hold:
// `<base>-YYYY-MM-DD.log`, and when a line would pass the size limit the next same-day segment `<base>-YYYY-MM-DD.log.1`, `.2`, ...
// is written instead (nothing is renamed). A new date starts a new base file, so daily rotation needs no timer and no restart.
// Every segment of a date older than the retention is deleted. Rotation happens on write; retention is maintenance, never part of
// the append: a successful write schedules one deferred cleanup (at most one in flight, PURGE_BATCH files per event-loop turn),
// the day is marked clean only after a whole pass succeeds, and a failed pass leaves it retryable by a later write. Only exact
// `<base>-YYYY-MM-DD[.N].log` (and the legacy `<base>-YYYY-MM-DD-N.log`) regular files are ever removed, never anything else and
// never a symlink. The target file must itself be a regular file (a symlink or anything else is refused, never followed), and a
// single line larger than the size limit is refused rather than truncated: write() then returns false and nothing on disk changes.
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

export type LogSettings = { max_bytes: number; retention_days: number };

/** `defer` runs maintenance later (default setImmediate); tests inject it to control when cleanup runs. */
export type RotatingTextDeps = { dir: string; base: string; settings: () => LogSettings; now?: () => Date; defer?: (run: () => void) => void };

/** Expired files deleted per event-loop turn, so a large backlog never holds the loop. */
const PURGE_BATCH = 50;

/** One line of plain text: control characters (newlines, tabs, ANSI escapes) become single spaces, and length is bounded. */
export const oneLine = (value: string, max = 500): string =>
  // eslint-disable-next-line no-control-regex
  value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, " ").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max);

const day = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export class RotatingTextWriter {
  readonly #deps: RotatingTextDeps;
  readonly #files: RegExp;
  #purgedOn = "";
  #purging = false;
  /** The date and the highest segment number currently being written; found on disk after a restart or a date change. */
  #current: { day: string; segment: number } | null = null;

  constructor(deps: RotatingTextDeps) {
    this.#deps = deps;
    this.#files = new RegExp(`^${deps.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d{4}-\\d{2}-\\d{2})(?:-\\d+\\.log|\\.log(?:\\.(\\d+))?)$`);
  }

  /** Appends one line. Logging must never break the work it describes, so a refusal or failure returns false instead of throwing. */
  write(line: string): boolean {
    let now: Date;
    let settings: LogSettings;
    try {
      now = (this.#deps.now ?? (() => new Date()))();
      settings = this.#deps.settings();
      const text = `${line}\n`;
      const bytes = Buffer.byteLength(text);
      if (bytes > settings.max_bytes) return false;
      mkdirSync(this.#deps.dir, { recursive: true });
      const target = this.#target(day(now), bytes, settings);
      if (target === null) return false;
      const fd = openSync(target, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        writeSync(fd, text);
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
    this.#schedulePurge(now, settings.retention_days);
    return true;
  }

  #file(date: string, segment: number): string {
    return path.join(this.#deps.dir, `${this.#deps.base}-${date}.log${segment === 0 ? "" : `.${segment}`}`);
  }

  /** The file this line goes to: the day's highest segment, or the next one when the line would pass the limit; null when the path is not a regular file. */
  #target(date: string, incoming: number, settings: LogSettings): string | null {
    if (this.#current?.day !== date) this.#current = { day: date, segment: this.#highestSegment(date) };
    const file = this.#file(date, this.#current.segment);
    let size = 0;
    try {
      const info = lstatSync(file);
      if (!info.isFile()) return null;
      size = info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    if (size === 0 || size + incoming <= settings.max_bytes) return file;
    this.#current.segment += 1;
    return this.#file(date, this.#current.segment);
  }

  #highestSegment(date: string): number {
    let highest = 0;
    for (const name of readdirSync(this.#deps.dir)) {
      const match = this.#files.exec(name);
      if (match && match[1] === date && match[2] !== undefined) highest = Math.max(highest, Number(match[2]));
    }
    return highest;
  }

  /** Starts one deferred cleanup unless today is already clean or a cleanup is in flight. */
  #schedulePurge(now: Date, retentionDays: number): void {
    const today = day(now);
    if (this.#purgedOn === today || this.#purging) return;
    this.#purging = true;
    const cutoff = day(new Date(now.getTime() - retentionDays * 86_400_000));
    this.#defer(() => this.#purgeStep(today, cutoff, null));
  }

  /** Deletes up to PURGE_BATCH expired regular files, then yields; marks the day clean only when the whole pass succeeded. */
  #purgeStep(today: string, cutoff: string, pending: string[] | null): void {
    try {
      const names = pending ?? readdirSync(this.#deps.dir).filter((name) => {
        const match = this.#files.exec(name);
        return match !== null && (match[1] as string) < cutoff;
      });
      for (const name of names.splice(0, PURGE_BATCH)) {
        const file = path.join(this.#deps.dir, name);
        if (lstatSync(file).isFile()) unlinkSync(file);
      }
      if (names.length > 0) {
        this.#defer(() => this.#purgeStep(today, cutoff, names));
        return;
      }
      this.#purgedOn = today;
    } catch {
      // maintenance failure: the day stays retryable by a later write
    }
    this.#purging = false;
  }

  #defer(run: () => void): void {
    (this.#deps.defer ?? setImmediate)(run);
  }
}
