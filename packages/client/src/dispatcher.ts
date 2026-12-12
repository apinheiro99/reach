// Executes Server requests on this host. The active project policy is whatever the Server last sent and every root
// passed project-root acceptance; this module adds no policy of its own and enforces the granted
// capabilities. Reads run at once; mutations of one project run one at a time in arrival order, and a mutation that
// outlives its response deadline is reported indeterminate but keeps its place in the queue until it really settles. A
// command is not queued: a project runs one at a time and refuses a second as BUSY. Nothing is ever replayed.
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { FilesystemReader, FilesystemWriter, FsError, readPdf, type PdfReadResult } from "@reach-mcp/shared/filesystem";
import {
  capabilityDenial,
  type CommandOperation,
  EffectiveProjectPolicy,
  isCommand,
  failureResponse,
  isMutation,
  MUTATION_INDETERMINATE_ERROR,
  parseWire,
  PolicyRefusalReason,
  ResponseEnvelope,
  toWireError,
  type GitRead,
  type Operation,
  type OperationResult,
  type PolicySync,
  type PrivilegedAuthorization,
  type RequestEnvelope,
  WireFault,
} from "@reach-mcp/shared/wire";
import { RUNTIME_DEFAULTS, type ClientRuntime } from "@reach-mcp/shared/runtime-settings";
import { CleanupPending, runCommand, type CommandRunner } from "./command-runner.ts";
import { GitInspector } from "./git-inspector.ts";
import type { PrivilegedExecutor } from "./privileged-executor.ts";
import { acceptEffectivePolicy } from "./project-root.ts";
import { realSchedule, type Schedule } from "@reach-mcp/shared/timers";

type Async<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => R | Promise<R> : T[K] };

/** What the dispatcher needs from one project. Tests substitute slow or recording implementations. */
export type ProjectRuntime = {
  reader: Async<Pick<FilesystemReader, "resolve" | "list" | "find" | "read" | "search" | "readImage">>;
  writer: Async<Pick<FilesystemWriter, "write" | "edit" | "remove">> | null;
  /** The inspector for one repository of the project: the root when `repo` is omitted, else that project-relative directory. */
  git: (repo: string | undefined) => Async<Pick<GitInspector, "status" | "diff" | "log" | "show">>;
  pdf: (path: string, options: { startPage?: number; maxPages?: number }) => Promise<PdfReadResult>;
};

export type DispatcherOptions = {
  /** How long a caller waits for a mutation before it is told the outcome is unknown. */
  mutationTimeoutMs?: number;
  schedule?: Schedule;
  createRuntime?: (policy: EffectiveProjectPolicy) => ProjectRuntime;
  /** The operating system commands would run on. */
  os?: NodeJS.Platform;
  runCommand?: CommandRunner;
  /** The hand-off to the installer-owned broker and this Client's identity for it; without them privileged execution is refused. */
  privileged?: { executor: PrivilegedExecutor; clientId: string; machineUuid: string | undefined };
};

type ProjectOperation = Exclude<Operation, CommandOperation | Extract<Operation, { op: "exec_status" | "exec_cancel" }>>;
type ExecutionSettings = Pick<ClientRuntime, "exec_default_timeout_ms" | "exec_output_bytes">;

const DEFAULT_MUTATION_TIMEOUT_MS = 30_000;

/** The real primitives for one accepted policy. A project without Write never gets a writer. */
export function buildRuntime(policy: EffectiveProjectPolicy): ProjectRuntime {
  const common = { root: policy.physical_root, limits: policy.limits, extraDenyGlobs: policy.deny_globs, extraAllowGlobs: policy.allow_globs };
  const reader = new FilesystemReader(common);
  const writer = policy.capabilities.write ? new FilesystemWriter({ ...common, allowGlobs: policy.writable_globs }) : null;
  const git = (repo: string | undefined) => new GitInspector({ root: repositoryRoot(reader, repo), extraDenyGlobs: policy.deny_globs, extraAllowGlobs: policy.allow_globs });
  return { reader, writer, git, pdf: (input, options) => readPdf(reader, input, options) };
}

/** A refused policy snapshot as the bounded facts that may leave this host; the thrown value's own text stays here. */
export class PolicyRefused extends Error {
  readonly code: PolicyRefusalReason;
  readonly projectId: string;

  constructor(projectId: string, cause: unknown) {
    super("policy snapshot refused", { cause });
    const reason = PolicyRefusalReason.safeParse(toWireError(cause).code);
    this.code = reason.success ? reason.data : "INTERNAL";
    this.projectId = projectId;
  }
}

export class ClientDispatcher {
  #projects = new Map<string, { policy: EffectiveProjectPolicy; runtime: ProjectRuntime }>();
  /** Per project, the promise of its most recent mutation; a new mutation starts when it settles. */
  #tails = new Map<string, Promise<void>>();
  readonly #timeoutMs: number;
  readonly #schedule: Schedule;
  readonly #createRuntime: (policy: EffectiveProjectPolicy) => ProjectRuntime;
  readonly #os: NodeJS.Platform;
  readonly #runCommand: CommandRunner;
  /** One command in flight per project, with enough identity to diagnose BUSY and cancel only the exact current request. */
  #running = new Map<string, { requestId: string; startedAt: string; timeoutMs: number; abort: AbortController; privileged: boolean }>();
  /** A killed command whose process tree has not disappeared yet. */
  #lingering = new Map<string, { requestId: string; startedAt: string; timeoutMs: number; stillRunning: () => boolean; cancel: () => void }>();
  /** The latest the Server pushed; the canonical defaults until then. */
  #execution: ExecutionSettings = RUNTIME_DEFAULTS;
  readonly #privileged: DispatcherOptions["privileged"];
  /** One privileged command per Client at a time: the broker has one request slot. */
  #privilegedBusy = false;

  constructor(options: DispatcherOptions = {}) {
    this.#timeoutMs = options.mutationTimeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS;
    if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs <= 0) throw new RangeError("invalid mutation timeout");
    this.#schedule = options.schedule ?? realSchedule;
    this.#createRuntime = options.createRuntime ?? buildRuntime;
    this.#os = options.os ?? process.platform;
    this.#runCommand = options.runCommand ?? runCommand;
    this.#privileged = options.privileged;
  }

  /** Project ids of the active snapshot. */
  projects(): string[] {
    return [...this.#projects.keys()];
  }

  /**
   * Replaces the whole active snapshot, or changes nothing: every root must be an existing directory, ids must be unique
   * and every runtime must build before the map is swapped in one step.
   */
  applyPolicy(frame: PolicySync): void {
    const next = new Map<string, { policy: EffectiveProjectPolicy; runtime: ProjectRuntime }>();
    for (const raw of frame.policies) {
      try {
        const policy = acceptEffectivePolicy(raw);
        if (next.has(policy.project_id)) throw new WireFault("BAD_REQUEST", "duplicate project in policy snapshot");
        next.set(policy.project_id, { policy, runtime: this.#createRuntime(policy) });
      } catch (err) {
        throw new PolicyRefused(raw.project_id, err);
      }
    }
    this.#projects = next;
    if (frame.runtime) this.#execution = frame.runtime;
  }

  /** Always resolves with exactly one response carrying the request's own id. */
  async handle(request: RequestEnvelope): Promise<ResponseEnvelope> {
    const id = request.request_id;
    const project = this.#projects.get(request.project_id);
    if (!project) return failureResponse(id, { code: "NOT_FOUND", message: "unknown project" });
    const op = request.operation;
    try {
      if (!isCommand(op.op) && isMutation(op.op)) return await this.#mutate(id, request.project_id, op as ProjectOperation);
      authorize(project.policy, op);
      if (op.op === "exec_status") return this.#respond(id, this.#execStatus(request.project_id));
      if (op.op === "exec_cancel") return this.#respond(id, this.#execCancel(request.project_id, op.request_id));
      if (op.op === "exec_run_privileged") return this.#respond(id, await this.#command(id, request.project_id, project.runtime, op, () => this.#elevated(request, project.policy, op, request.privileged_authorization)));
      return this.#respond(id, op.op === "exec_run" ? await this.#command(id, request.project_id, project.runtime, op) : await this.#execute(project.runtime, op));
    } catch (err) {
      return failureResponse(id, toWireError(err));
    }
  }

  #respond(id: string, result: OperationResult): ResponseEnvelope {
    const parsed = parseWire(ResponseEnvelope, { kind: "response", request_id: id, ok: true, result });
    return parsed.ok ? parsed.data : failureResponse(id, { code: "INTERNAL", message: "internal error" });
  }

  /** Queues the real operation; the caller-facing deadline never touches the queue. */
  #mutate(id: string, project: string, op: ProjectOperation): Promise<ResponseEnvelope> {
    const previous = this.#tails.get(project) ?? Promise.resolve();
    const run = previous.then(() => this.#executeMutation(project, op));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(project, tail);
    void tail.then(() => {
      if (this.#tails.get(project) === tail) this.#tails.delete(project);
    });
    return new Promise<ResponseEnvelope>((resolve) => {
      const cancel = this.#schedule(() => resolve(failureResponse(id, MUTATION_INDETERMINATE_ERROR)), this.#timeoutMs);
      run.then(
        (result) => {
          cancel();
          resolve(this.#respond(id, result));
        },
        (err: unknown) => {
          cancel();
          resolve(failureResponse(id, toWireError(err)));
        },
      );
    });
  }

  /** Runs when the mutation's turn starts, under the policy active right now, never the one seen when it was queued. */
  async #executeMutation(projectId: string, op: ProjectOperation): Promise<OperationResult> {
    const project = this.#projects.get(projectId);
    if (!project) throw new FsError("NOT_FOUND", "unknown project");
    authorize(project.policy, op);
    return this.#execute(project.runtime, op);
  }

  /**
   * A privileged command: the Server-signed request goes to the broker, which verifies it and runs it as root/SYSTEM. This process adds no
   * authority; it only refuses early what the broker would refuse anyway. One at a time per Client: a second is BUSY, never queued.
   */
  async #elevated(request: RequestEnvelope, policy: EffectiveProjectPolicy, op: CommandOperation, authorization: PrivilegedAuthorization | undefined): Promise<OperationResult> {
    const privileged = this.#privileged;
    if (!privileged || !privileged.machineUuid) throw new FsError("DENIED", "privileged execution is not available on this Client");
    if (!authorization || op.timeout_ms === undefined) throw new FsError("DENIED", "the privileged request carries no Server authorization");
    if (this.#privilegedBusy) throw new WireFault("BUSY", "a privileged command is already running on this Client");
    this.#privilegedBusy = true;
    try {
      const outcome = await privileged.executor({
        schema_version: 1,
        request_id: request.request_id,
        client_id: privileged.clientId,
        machine_uuid: privileged.machineUuid,
        project_id: policy.project_id,
        physical_root: policy.physical_root,
        command: op.command,
        cwd: op.cwd ?? "",
        timeout_ms: op.timeout_ms,
        output_bytes: this.#execution.exec_output_bytes,
        expires_at_ms: authorization.expires_at_ms,
        signature: authorization.signature,
      });
      return { op: "exec_run_privileged", ...outcome };
    } finally {
      this.#privilegedBusy = false;
    }
  }

  #execStatus(projectId: string): OperationResult {
    const running = this.#running.get(projectId);
    if (running) return { op: "exec_status", current: { request_id: running.requestId, state: "running", started_at: running.startedAt, timeout_ms: running.timeoutMs, cancelable: !running.privileged } };
    const lingering = this.#lingering.get(projectId);
    if (lingering?.stillRunning()) return { op: "exec_status", current: { request_id: lingering.requestId, state: "cleanup", started_at: lingering.startedAt, timeout_ms: lingering.timeoutMs, cancelable: true } };
    if (lingering) this.#lingering.delete(projectId);
    return { op: "exec_status", current: null };
  }

  #execCancel(projectId: string, requestId: string): OperationResult {
    const running = this.#running.get(projectId);
    if (running) {
      if (running.requestId !== requestId) throw new FsError("NOT_FOUND", "that request_id is not the current command in this project");
      if (running.privileged) throw new FsError("DENIED", "privileged command cancellation is not supported");
      running.abort.abort();
      return { op: "exec_cancel", request_id: requestId, cancelled: true };
    }
    const lingering = this.#lingering.get(projectId);
    if (lingering?.stillRunning()) {
      if (lingering.requestId !== requestId) throw new FsError("NOT_FOUND", "that request_id is not the current command in this project");
      lingering.cancel();
      return { op: "exec_cancel", request_id: requestId, cancelled: true };
    }
    if (lingering) this.#lingering.delete(projectId);
    throw new FsError("NOT_FOUND", "no current command with that request_id");
  }

  /** One command per project at a time, under the policy and settings active as it starts; `elevated` hands it to the broker instead of running it here. */
  async #command(requestId: string, projectId: string, runtime: ProjectRuntime, op: CommandOperation, elevated?: () => Promise<OperationResult>): Promise<OperationResult> {
    if (this.#os !== "linux" && this.#os !== "win32") throw new WireFault("BAD_REQUEST", "command execution is supported only on Linux and Windows");
    const active = this.#running.get(projectId);
    if (active) throw new WireFault("BUSY", "a command is already running in this project", { holder_request_id: active.requestId, started_at: active.startedAt, timeout_ms: active.timeoutMs, state: "running" });
    const old = this.#lingering.get(projectId);
    if (old?.stillRunning()) throw new WireFault("BUSY", "the previous command's processes are still ending in this project", { holder_request_id: old.requestId, started_at: old.startedAt, timeout_ms: old.timeoutMs, state: "cleanup" });
    if (old) this.#lingering.delete(projectId);
    const { exec_default_timeout_ms, exec_output_bytes } = this.#execution;
    const timeoutMs = op.timeout_ms ?? exec_default_timeout_ms;
    const abort = new AbortController();
    const startedAt = new Date().toISOString();
    this.#running.set(projectId, { requestId, startedAt, timeoutMs, abort, privileged: elevated !== undefined });
    try {
      const { abs, rel } = await runtime.reader.resolve(op.cwd ?? "");
      if (!statSync(abs).isDirectory()) throw new FsError("NOT_DIRECTORY", `not a directory: ${rel || "."}`);
      if (elevated) return await elevated();
      const outcome = await this.#runCommand({ command: op.command, cwd: abs, timeoutMs, outputBytes: exec_output_bytes, signal: abort.signal });
      return { op: "exec_run", ...outcome };
    } catch (error) {
      if (error instanceof CleanupPending) this.#lingering.set(projectId, { requestId, startedAt, timeoutMs, stillRunning: error.stillRunning, cancel: error.cancel });
      throw error;
    } finally {
      this.#running.delete(projectId);
    }
  }

  async #execute(runtime: ProjectRuntime, op: ProjectOperation): Promise<OperationResult> {
    const { reader, writer, git } = runtime;
    switch (op.op) {
      case "fs_list":
        return { op: op.op, ...(await reader.list(op.path ?? "", op.depth ?? 1)) };
      case "fs_find":
        return { op: op.op, ...(await reader.find(op.pattern, op.path ?? "", op.limit)) };
      case "fs_read": {
        const r = await reader.read(op.path, op.start_line ?? 1, op.end_line);
        return { op: op.op, path: r.path, start_line: r.startLine, end_line: r.endLine, total_lines: r.totalLines, truncated: r.truncated, next_start_line: r.nextStartLine, redactions: r.redactions, content: r.content };
      }
      case "fs_search": {
        const r = await reader.search({ patterns: op.patterns, mode: op.mode, caseSensitive: op.case_sensitive, path: op.path, include: op.include, exclude: op.exclude, contextLines: op.context_lines, limit: op.limit });
        const { tooLarge, binary, secretContent: hidden } = r.filesSkipped;
        return {
          op: op.op,
          path: r.path,
          mode: r.mode,
          summary: r.summary,
          matches: r.matches,
          truncated: r.truncated,
          files_scanned: r.filesScanned,
          files_skipped: { too_large: tooLarge, binary, secret_content: hidden },
          stopped_by: r.stoppedBy,
        };
      }
      case "fs_read_image": {
        const r = await reader.readImage(op.path);
        return { op: op.op, path: r.path, mime_type: r.mimeType, bytes: r.bytes, width: r.width, height: r.height, data_base64: r.data.toString("base64") };
      }
      case "fs_read_pdf": {
        const r = await runtime.pdf(op.path, { startPage: op.start_page, maxPages: op.max_pages });
        return { op: op.op, path: r.path, total_pages: r.totalPages, start_page: r.startPage, end_page: r.endPage, pages: r.pages, has_text: r.hasText, redactions: r.redactions, truncated: r.truncated, next_page: r.nextPage };
      }
      case "fs_write": {
        const r = await writeable(writer).write(op.path, op.content, op.encoding ?? "utf8");
        return { op: op.op, path: r.path, bytes: r.bytes };
      }
      case "fs_edit": {
        const r = await writeable(writer).edit(op.path, op.old_text, op.new_text, op.replace_all ?? false);
        return { op: op.op, path: r.path, bytes: r.bytes, replacements: r.replacements };
      }
      case "fs_remove": {
        const r = await writeable(writer).remove(op.path);
        return { op: op.op, path: r.path, moved_to: r.movedTo };
      }
      case "git_read":
        return { op: op.op, git: await readGit(git(op.repo), op.git) };
    }
  }
}

/** This host's own enforcement: it holds even for a request that did not pass the Server's admission. */
function authorize(policy: EffectiveProjectPolicy, op: Operation): void {
  const denial = capabilityDenial(policy.capabilities, op.op);
  if (denial) throw new FsError("DENIED", denial.message);
}

function writeable(writer: ProjectRuntime["writer"]): NonNullable<ProjectRuntime["writer"]> {
  if (!writer) throw new FsError("DENIED", "project is read-only");
  return writer;
}

/** One allowlisted Git action on the project's inspector; the action picks a fixed method, never a command. */
async function readGit(git: ReturnType<ProjectRuntime["git"]>, request: GitRead): Promise<Extract<OperationResult, { op: "git_read" }>["git"]> {
  switch (request.action) {
    case "status": {
      const r = await git.status();
      return { action: "status", branch: r.branch, clean: r.clean, entries: r.entries, hidden_by_policy: r.hiddenByPolicy };
    }
    case "diff":
      return { action: "diff", ...(await git.diff({ base: request.base, head: request.head, staged: request.staged, paths: request.paths, stat: request.stat })) };
    case "log":
      return { action: "log", ...(await git.log({ rev: request.rev, count: request.count, paths: request.paths })) };
    case "show":
      return { action: "show", ...(await git.show({ rev: request.rev, paths: request.paths, stat: request.stat })) };
  }
}

const MAX_LISTED_REPOSITORIES = 20;

/**
 * The real directory of the repository a git_read targets, confined to the project root by the reader's resolve.
 * Without `repo` only the root itself qualifies: a root holding nested repositories is refused with their names,
 * never one picked for the caller.
 */
function repositoryRoot(reader: FilesystemReader, repo: string | undefined): string {
  const { abs, rel } = reader.resolve(repo ?? "");
  if (!statSync(abs).isDirectory()) throw new FsError("NOT_DIRECTORY", `not a directory: ${rel || "."}`);
  if (existsSync(path.join(abs, ".git"))) return abs;
  if (repo !== undefined) throw new FsError("NOT_FOUND", `not a Git repository: ${rel}`);
  const nested = childRepositories(reader, abs);
  if (nested.length === 0) throw new FsError("NOT_FOUND", "project is not a Git repository");
  throw new FsError("INVALID_ARGUMENT", `project root is not a Git repository; choose one with repo: ${nested.join(", ")}`);
}

/** Immediate child directories that are repositories, sorted; symlinks and blocked names are never listed. */
function childRepositories(reader: FilesystemReader, root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, ".git")) && visible(reader, entry.name))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_LISTED_REPOSITORIES);
}

function visible(reader: FilesystemReader, rel: string): boolean {
  try {
    reader.resolve(rel);
    return true;
  } catch {
    return false;
  }
}
