// The one owner of process mechanics: one shell command in its own process group, with closed stdin, bounded capture of
// each output stream and a deadline that kills the whole group. Who may run what, and where, is decided by the caller.
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { WireFault, type OperationResult } from "@reach-mcp/shared/wire";

export type CommandRequest = { command: string; cwd: string; timeoutMs: number; outputBytes: number };
export type CommandOutcome = Omit<Extract<OperationResult, { op: "exec_run" }>, "op">;
export type CommandRunner = (request: CommandRequest) => Promise<CommandOutcome>;

/** How long output is still read after the shell ended, for a descendant that left the group and keeps a pipe open. */
const DRAIN_GRACE_MS = 1_000;

export const runCommand: CommandRunner = ({ command, cwd, timeoutMs, outputBytes }) =>
  new Promise((resolve, reject) => {
    // detached makes the shell the leader of a new process group, so its pid names everything it starts.
    const child = spawn("/bin/sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = capture(child.stdout, outputBytes);
    const stderr = capture(child.stderr, outputBytes);
    let timedOut = false;
    let drain: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(deadline);
      killGroup(child.pid); // no background jobs are left behind
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, DRAIN_GRACE_MS);
    });
    child.once("error", () => {
      clearTimeout(deadline);
      reject(new WireFault("INTERNAL", "the command could not be started"));
    });
    child.once("close", (exitCode, signal) => {
      clearTimeout(drain);
      const out = stdout();
      const err = stderr();
      resolve({ exit_code: exitCode, signal, timed_out: timedOut, stdout: out.text, stderr: err.text, stdout_truncated: out.truncated, stderr_truncated: err.truncated });
    });
  });

/** Reads a stream to its end, so the command never blocks on a full pipe, and keeps only its first `limit` bytes. */
function capture(stream: Readable, limit: number): () => { text: string; truncated: boolean } {
  const kept: Buffer[] = [];
  let size = 0;
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    const part = chunk.subarray(0, limit - size);
    if (part.length) kept.push(part);
    size += part.length;
    truncated ||= part.length < chunk.length;
  });
  return () => ({ text: Buffer.concat(kept).toString("utf8"), truncated });
}

/** Best effort: the group may already be gone. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // nothing left that this account can signal
  }
}
