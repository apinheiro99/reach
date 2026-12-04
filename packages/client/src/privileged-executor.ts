// The Client half of a privileged command (ADR-0006). The Client account is unprivileged and stays so: it only hands the Server-signed request to
// the installer-owned broker (a root systemd path unit on Linux, a SYSTEM one-shot Scheduled Task on Windows) and waits for its correlated
// result. It never elevates, never signs and adds no authority: the broker trusts the Server's signature, not this process or these files.
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";
import {
  PRIVILEGED_BROKER_OVERHEAD_MS,
  PRIVILEGED_MARKER_FILE,
  PRIVILEGED_REQUEST_FILE,
  PRIVILEGED_RESULT_FILE,
  PRIVILEGED_WINDOWS_TASK,
  PrivilegedExecRequest,
  PrivilegedExecResult,
  FS_ERROR_CODES,
  WireFault,
  type WireError,
} from "@reach-mcp/shared/wire";
import { FsError, type FsErrorCode } from "@reach-mcp/shared/filesystem";
import type { CommandOutcome } from "./command-runner.ts";

export type PrivilegedExecutor = (request: PrivilegedExecRequest) => Promise<CommandOutcome>;

const POLL_MS = 200;

/** The broker's refusal as the same typed error the dispatcher answers with. */
const faultOf = ({ code, message }: WireError): Error => ((FS_ERROR_CODES as readonly string[]).includes(code) ? new FsError(code as FsErrorCode, message) : new WireFault(code as WireFault["code"], message));

export type PrivilegedExecutorOptions = {
  stateDir: string;
  platform?: NodeJS.Platform;
  /** Test seams: how the broker is asked to run, and how long past the command timeout the Client waits. */
  trigger?: () => Promise<void>;
  overheadMs?: number;
};

/** The platform's request to its broker owner; it carries no data, the request file does. */
function brokerTrigger(stateDir: string, platform: NodeJS.Platform): () => Promise<void> {
  if (platform === "win32") return () => new Promise((resolve, reject) => execFile("schtasks.exe", ["/Run", "/TN", PRIVILEGED_WINDOWS_TASK], { windowsHide: true }, (error) => (error ? reject(error) : resolve())));
  return () => {
    writeFileSync(path.join(stateDir, PRIVILEGED_MARKER_FILE), "");
    return Promise.resolve();
  };
}

/** The result for exactly this request, or null while there is none; a stale or foreign result is never taken for it. */
function readResult(file: string, requestId: string): PrivilegedExecResult | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const parsed = PrivilegedExecResult.safeParse((() => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  })());
  return parsed.success && parsed.data.request_id === requestId ? parsed.data : null;
}

export function makePrivilegedExecutor({ stateDir, platform = process.platform, trigger = brokerTrigger(stateDir, platform), overheadMs = PRIVILEGED_BROKER_OVERHEAD_MS }: PrivilegedExecutorOptions): PrivilegedExecutor {
  const requestFile = path.join(stateDir, PRIVILEGED_REQUEST_FILE);
  const resultFile = path.join(stateDir, PRIVILEGED_RESULT_FILE);
  return async (request) => {
    rmSync(resultFile, { force: true });
    writeFileDurable(requestFile, JSON.stringify(PrivilegedExecRequest.parse(request)));
    try {
      await trigger();
    } catch {
      rmSync(requestFile, { force: true });
      throw new WireFault("INTERNAL", "the privileged broker could not be started; is it installed?");
    }
    const until = Date.now() + request.timeout_ms + overheadMs;
    while (Date.now() < until) {
      const result = readResult(resultFile, request.request_id);
      if (result) {
        rmSync(resultFile, { force: true });
        if ("error" in result) throw faultOf(result.error);
        const { exit_code, signal, timed_out, stdout, stderr, stdout_truncated, stderr_truncated } = result;
        return { exit_code, signal, timed_out, stdout, stderr, stdout_truncated, stderr_truncated };
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    throw new WireFault("EXEC_INDETERMINATE", "the privileged broker did not answer in time; the command's outcome is unknown");
  };
}
