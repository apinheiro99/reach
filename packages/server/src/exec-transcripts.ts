// The one owner of command transcripts: what each exec_run sent and answered, kept so it can be read after the caller is
// gone. One JSON record per line in `exec-*.log`, written through a RotatingTextWriter of its own (same size and retention
// as the other logs), every command, directory and output redacted before it reaches disk. It is not the audit trail.
// Long texts are split into chunk records so that no line exceeds the size limit. The reader opens only these files.
import { readdirSync } from "node:fs";
import path from "node:path";
import type { ResponseEnvelope, WireError } from "@reach-mcp/shared/wire";
import { tail } from "./log-reader.ts";
import { redact } from "@reach-mcp/shared/logging";
import type { LogSettings, RotatingTextWriter } from "@reach-mcp/shared/logging";

export type ExecKey = { request_id: string; client_id: string; project_id: string };
/** `privileged` marks an exec_run_privileged (root/SYSTEM through the broker); absent on ordinary commands and older records. */
export type ExecStart = ExecKey & { timeout_ms: number; command: string; cwd: string; privileged?: boolean };
export type ExecTranscript = ExecStart & {
  started_at: string;
  /** `running` until a terminal record exists; then `ok` or an error code; `EXEC_INDETERMINATE` when the Server stopped waiting or the command's processes outlived their cleanup. */
  status: string;
  ended_at?: string;
  exit_code?: number | null;
  signal?: string | null;
  timed_out?: boolean;
  stdout: string;
  stderr: string;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
  error?: WireError;
};
export type ExecTranscripts = {
  start(entry: ExecStart): void;
  finish(key: ExecKey, status: string, response: ResponseEnvelope): void;
  read(clientId: string, projectId: string, requestId?: string): ExecTranscript | null;
};

/** The default when an owner is built without transcripts (tests, tools). */
export const NO_TRANSCRIPTS: ExecTranscripts = { start: () => undefined, finish: () => undefined, read: () => null };

type TextField = "command" | "stdout" | "stderr";
type StoredRecord = ExecKey & Partial<ExecTranscript> & { time: string; event: "start" | "chunk" | "end"; field?: TextField; text?: string };

/** Room a line needs besides its chunk text, and the most bytes JSON can spend on one character. */
const LINE_OVERHEAD = 640;
const JSON_BYTES_PER_CHAR = 6;
/** The most one read scans, newest first; far above the largest single transcript. */
const READ_BYTES = 32 * 1024 * 1024;
export const EXEC_LOG_FILE = /^exec-(\d{4}-\d{2}-\d{2})\.log(?:\.(\d+))?$/;

export type ExecTranscriptDeps = { dir: string; writer: Pick<RotatingTextWriter, "write">; settings: () => LogSettings; now?: () => Date };

export class ExecTranscriptStore implements ExecTranscripts {
  readonly #deps: ExecTranscriptDeps;

  constructor(deps: ExecTranscriptDeps) {
    this.#deps = deps;
  }

  start({ command, cwd, timeout_ms, privileged, ...key }: ExecStart): void {
    this.#record(key, { event: "start", timeout_ms, cwd: redact(cwd), ...(privileged ? { privileged } : {}) });
    this.#text(key, "command", command);
  }

  finish(key: ExecKey, status: string, response: ResponseEnvelope): void {
    if (response.ok && (response.result.op === "exec_run" || response.result.op === "exec_run_privileged")) {
      const { exit_code, signal, timed_out, stdout, stderr, stdout_truncated, stderr_truncated } = response.result;
      this.#text(key, "stdout", stdout);
      this.#text(key, "stderr", stderr);
      this.#record(key, { event: "end", status, exit_code, signal, timed_out, stdout_truncated, stderr_truncated });
    } else this.#record(key, { event: "end", status, ...(response.ok ? {} : { error: { ...response.error, message: redact(response.error.message) } }) });
  }

  /** The named transcript, or the newest one, of exactly this Client project; null when there is none within the read bounds. */
  read(clientId: string, projectId: string, requestId?: string): ExecTranscript | null {
    let records: StoredRecord[] = [];
    let budget = READ_BYTES;
    // Newest file first: every record of a command is in the file of its start record or in a newer one.
    for (const name of this.#files()) {
      if (budget <= 0) break;
      const text = tail(path.join(this.#deps.dir, name), budget);
      if (text === null) continue;
      budget -= Buffer.byteLength(text);
      records = [...parse(text).filter((r) => r.client_id === clientId && r.project_id === projectId), ...records];
      const start = records.findLast((r) => r.event === "start" && (requestId === undefined || r.request_id === requestId));
      if (start) return assemble(start, records.filter((r) => r.request_id === start.request_id));
    }
    return null;
  }

  #files(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.#deps.dir);
    } catch {
      return [];
    }
    return names
      .flatMap((name) => {
        const match = EXEC_LOG_FILE.exec(name);
        return match ? [{ name, day: match[1] as string, segment: Number(match[2] ?? 0) }] : [];
      })
      .sort((a, b) => b.day.localeCompare(a.day) || b.segment - a.segment)
      .map((file) => file.name);
  }

  #text(key: ExecKey, field: TextField, value: string): void {
    const text = redact(value);
    const size = Math.max(1, Math.floor((this.#deps.settings().max_bytes - LINE_OVERHEAD) / JSON_BYTES_PER_CHAR));
    for (let at = 0; at < text.length; at += size) this.#record(key, { event: "chunk", field, text: text.slice(at, at + size) });
  }

  /** A refused or failed write is dropped: a transcript never changes what the command does. */
  #record({ request_id, client_id, project_id }: ExecKey, body: Omit<StoredRecord, keyof ExecKey | "time">): void {
    const time = (this.#deps.now ?? (() => new Date()))().toISOString();
    this.#deps.writer.write(JSON.stringify({ time, request_id, client_id, project_id, ...body }));
  }
}

function parse(text: string): StoredRecord[] {
  return text.split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as StoredRecord] : [];
    } catch {
      return []; // a line cut by a crash or by the read bound
    }
  });
}

function assemble(start: StoredRecord, records: StoredRecord[]): ExecTranscript {
  const joined = (field: TextField) => records.flatMap((r) => (r.event === "chunk" && r.field === field ? [r.text ?? ""] : [])).join("");
  const end = records.find((r) => r.event === "end");
  const { request_id, client_id, project_id, timeout_ms, cwd, privileged } = start;
  const outcome = end && { ended_at: end.time, exit_code: end.exit_code, signal: end.signal, timed_out: end.timed_out, stdout_truncated: end.stdout_truncated, stderr_truncated: end.stderr_truncated, error: end.error };
  return {
    request_id,
    client_id,
    project_id,
    started_at: start.time,
    timeout_ms: timeout_ms as number,
    cwd: cwd as string,
    ...(privileged ? { privileged } : {}),
    status: end?.status ?? "running",
    // Only what the terminal record holds.
    ...(outcome && (Object.fromEntries(Object.entries(outcome).filter(([, value]) => value !== undefined)) as Partial<ExecTranscript>)),
    command: joined("command"),
    stdout: joined("stdout"),
    stderr: joined("stderr"),
  };
}
