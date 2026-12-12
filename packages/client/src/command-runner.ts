// The one owner of process mechanics: one shell command in its own process tree (a process group on Linux, a Job Object on
// Windows), with closed stdin, bounded capture of each output stream and a deadline that kills the whole tree. Who may run
// what, and where, is decided by the caller.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { Readable } from "node:stream";
import { WireFault, type OperationResult } from "@reach-mcp/shared/wire";

export type CommandRequest = { command: string; cwd: string; timeoutMs: number; outputBytes: number; signal?: AbortSignal };
export type CommandOutcome = Omit<Extract<OperationResult, { op: "exec_run" }>, "op">;
export type CommandRunner = (request: CommandRequest) => Promise<CommandOutcome>;

type Launch = {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  detached: boolean;
  /** Best effort: the tree may already be gone. */
  killTree: (child: ChildProcess) => void;
};

/**
 * Windows has no process group that outlives its leader, so PowerShell puts itself in a Job Object that kills every member
 * when its last handle closes, then runs the command through cmd.exe: a finished command and a killed shell both take all
 * descendants with them. The command travels in the environment, so no layer re-quotes it.
 */
export const WINDOWS_JOB_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -Namespace Reach -Name Job -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
[DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
'@
# JOBOBJECT_EXTENDED_LIMIT_INFORMATION (class 9), LimitFlags at offset 16 = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$info = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
[Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $size), 0, $info, $size)
[Runtime.InteropServices.Marshal]::WriteInt32($info, 16, 0x2000)
$job = [Reach.Job]::CreateJobObject([IntPtr]::Zero, $null)
if (-not [Reach.Job]::SetInformationJobObject($job, 9, $info, $size)) { throw 'job limits refused' }
if (-not [Reach.Job]::AssignProcessToJobObject($job, [Reach.Job]::GetCurrentProcess())) { throw 'job assignment refused' }
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = Join-Path $env:SystemRoot 'System32\\cmd.exe'
$start.Arguments = '/d /s /c "' + $env:REACH_COMMAND + '"'
$start.UseShellExecute = $false
$start.EnvironmentVariables.Remove('REACH_COMMAND')
$process = [Diagnostics.Process]::Start($start)
$process.WaitForExit()
exit $process.ExitCode
`;

/** How one command is started and cut off on a platform. */
export function launch(platform: NodeJS.Platform, command: string): Launch {
  // detached makes the shell the leader of a new process group, so its pid names everything it starts.
  if (platform !== "win32") return { file: "/bin/sh", args: ["-c", command], detached: true, killTree: killGroup };
  return {
    // A full path: a bare name would be looked up in the command's own directory first.
    file: path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_JOB_SCRIPT, "utf16le").toString("base64")],
    env: { ...process.env, REACH_COMMAND: command },
    detached: false,
    killTree: (child) => void child.kill(),
  };
}

/** How long output is still read after the shell ended, for a descendant that left the group and keeps a pipe open. */
const DRAIN_GRACE_MS = 1_000;
/** How long a killed Linux process group may take to disappear: a member in uninterruptible I/O (NFS) only dies when it leaves it. */
const CLEANUP_GRACE_MS = 10_000;
const CLEANUP_FIRST_PROBE_MS = 25;

/**
 * The command was cut off, but its process group was still alive when the cleanup bound ran out, so neither a result nor a free
 * project can be claimed. `stillRunning` tells the caller, at any later moment, whether that group still exists.
 */
export class CleanupPending extends WireFault {
  readonly stillRunning: () => boolean;
  readonly cancel: () => void;
  constructor(stillRunning: () => boolean, cancel: () => void = () => undefined) {
    super("EXEC_INDETERMINATE", "the command's processes were killed but have not ended yet; its outcome is unknown");
    this.stillRunning = stillRunning;
    this.cancel = cancel;
  }
}

type RunnerOptions = { groupAlive?: (pid: number) => boolean; cleanupMs?: number };

export function makeCommandRunner({ groupAlive = processGroupAlive, cleanupMs = CLEANUP_GRACE_MS }: RunnerOptions = {}): CommandRunner {
  return ({ command, cwd, timeoutMs, outputBytes, signal }) =>
    new Promise((resolve, reject) => {
      const { file, args, env, detached, killTree } = launch(process.platform, command);
      const child = spawn(file, args, { cwd, env, detached, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const abort = () => killTree(child);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      const stdout = capture(child.stdout, outputBytes);
      const stderr = capture(child.stderr, outputBytes);
      let timedOut = false;
      let drain: NodeJS.Timeout | undefined;
      const deadline = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      child.once("exit", () => {
        clearTimeout(deadline);
        killTree(child); // no background jobs are left behind
        drain = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, DRAIN_GRACE_MS);
      });
      child.once("error", () => {
        clearTimeout(deadline);
        clearTimeout(drain);
        signal?.removeEventListener("abort", abort);
        reject(new WireFault("INTERNAL", "the command could not be started"));
      });
      child.once("close", (exitCode, signalName) => {
        clearTimeout(drain);
        signal?.removeEventListener("abort", abort);
        const out = stdout();
        const err = stderr();
        // Windows has no signals: a command cut off by the deadline has neither an exit code nor a signal.
        const windows = process.platform === "win32";
        const outcome = { exit_code: windows && timedOut ? null : exitCode, signal: windows ? null : signalName, timed_out: timedOut, stdout: out.text, stderr: err.text, stdout_truncated: out.truncated, stderr_truncated: err.truncated };
        // Closed pipes do not prove the group is gone: a Linux command ends only when no member of its group is left.
        if (!detached || child.pid === undefined) return resolve(outcome);
        const pid = child.pid;
        const cancel = () => killTree(child);
        void awaitGroupEnd(pid, groupAlive, cancel, cleanupMs).then((ended) => (ended ? resolve(outcome) : reject(new CleanupPending(() => groupAlive(pid), cancel))));
      });
    });
}

export const runCommand: CommandRunner = makeCommandRunner();

/** Kills and probes the group with a doubling wait until it is gone or `boundMs` ran out; true when it is gone. */
async function awaitGroupEnd(pid: number, alive: (pid: number) => boolean, kill: () => void, boundMs: number): Promise<boolean> {
  const until = Date.now() + boundMs;
  for (let wait = CLEANUP_FIRST_PROBE_MS; alive(pid); wait *= 2) {
    const left = until - Date.now();
    if (left <= 0) return false;
    kill();
    await new Promise((r) => setTimeout(r, Math.min(wait, left)));
  }
  return true;
}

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

/** Whether any process of the group still exists; signal 0 only checks. EPERM means it exists under another account. */
function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killGroup({ pid }: ChildProcess): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // nothing left that this account can signal
  }
}
