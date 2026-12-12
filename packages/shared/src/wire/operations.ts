// The typed operation surface (filesystem, command execution and read-only Git inspection), as plain JSON data.
// Filesystem and Git arguments mirror the reader, writer and Client Git inspector; nothing here implements them.
// No generic "operation: string / payload: unknown" escape hatch exists: an unknown op is a validation error.
import { z } from "zod";
import { RUNTIME_KNOBS } from "../runtime-settings.ts";
import type { WireError } from "./errors.ts";
import { RequestId, WIRE_MAX_BASE64, WIRE_MAX_COMMAND, WIRE_MAX_TEXT, WirePath } from "./ids.ts";
import type { ProjectCapabilities } from "./policy.ts";

const count = z.int().min(0);
const posInt = z.int().min(1);
const text = z.string().max(WIRE_MAX_TEXT);
const globs = z.array(z.string().max(512)).max(50);

/** A directory inside the project, written relative to its root. The Client's path policy remains the confinement authority. */
const ProjectRelativePath = WirePath.refine((p) => !/^([\\/]|[A-Za-z]:)/.test(p) && !p.split(/[\\/]/).includes(".."), { message: "must be relative to the project root" });

// ---- requests -------------------------------------------------------------------------------------------------

const gitPaths = z.array(WirePath).max(50);
const gitRev = z.string().max(100);

/** The only Git actions REACH can express. Anything that changes a repository has no form here. */
export const GitRead = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("diff"), base: gitRev.optional(), head: gitRev.optional(), staged: z.boolean().optional(), paths: gitPaths.optional(), stat: z.boolean().optional() }),
  z.strictObject({ action: z.literal("log"), rev: gitRev.optional(), count: posInt.optional(), paths: gitPaths.optional() }),
  z.strictObject({ action: z.literal("show"), rev: gitRev.min(1), paths: gitPaths.optional(), stat: z.boolean().optional() }),
]);
export type GitRead = z.infer<typeof GitRead>;

/** The arguments of a command, shared by ordinary and privileged execution so neither can drift from the other. */
const commandArgs = { command: z.string().min(1).max(WIRE_MAX_COMMAND), cwd: ProjectRelativePath.optional(), timeout_ms: posInt.max(RUNTIME_KNOBS.exec_max_timeout_ms.max).optional() };

export const Operation = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("fs_list"), path: WirePath.optional(), depth: posInt.max(10).optional() }),
  z.strictObject({ op: z.literal("fs_find"), pattern: z.string().min(1).max(512), path: WirePath.optional(), limit: posInt.optional() }),
  z.strictObject({ op: z.literal("fs_read"), path: WirePath, start_line: posInt.optional(), end_line: posInt.optional() }),
  z.strictObject({
    op: z.literal("fs_search"),
    patterns: z.array(z.string().min(1).max(200)).min(1).max(10),
    mode: z.enum(["text", "regex"]).optional(),
    case_sensitive: z.boolean().optional(),
    path: WirePath.optional(),
    include: globs.optional(),
    exclude: globs.optional(),
    context_lines: count.max(3).optional(),
    limit: posInt.optional(),
  }),
  z.strictObject({ op: z.literal("fs_read_image"), path: WirePath }),
  z.strictObject({ op: z.literal("fs_read_pdf"), path: WirePath, start_page: posInt.optional(), max_pages: posInt.optional() }),
  // mutations
  z.strictObject({ op: z.literal("fs_write"), path: WirePath, content: z.string().max(WIRE_MAX_BASE64), encoding: z.enum(["utf8", "base64"]).optional() }),
  z.strictObject({ op: z.literal("fs_edit"), path: WirePath, old_text: z.string().min(1).max(WIRE_MAX_TEXT), new_text: text, replace_all: z.boolean().optional() }),
  z.strictObject({ op: z.literal("fs_remove"), path: WirePath }),
  // one non-interactive command; no stdin, environment, shell or user choice exists. exec_run always runs as the Client account;
  // exec_run_privileged is the separate, separately granted operation that runs as root/SYSTEM through the installer-owned broker.
  z.strictObject({ op: z.literal("exec_run"), ...commandArgs }),
  z.strictObject({ op: z.literal("exec_run_privileged"), ...commandArgs }),
  z.strictObject({ op: z.literal("exec_status") }),
  z.strictObject({ op: z.literal("exec_cancel"), request_id: RequestId }),
  // read-only Git inspection: one allowlisted action with typed arguments, never a command, flag or argument list
  z.strictObject({ op: z.literal("git_read"), repo: ProjectRelativePath.optional(), git: GitRead }),
]);
export type Operation = z.infer<typeof Operation>;

// ---- required capability --------------------------------------------------------------------------------------

/** The one classification of operations, used by Server admission and Client execution. An op left out does not compile. */
const REQUIRED_CAPABILITY = {
  fs_list: "read",
  fs_find: "read",
  fs_read: "read",
  fs_search: "read",
  fs_read_image: "read",
  fs_read_pdf: "read",
  fs_write: "write",
  fs_edit: "write",
  fs_remove: "write",
  exec_run: "execute",
  exec_run_privileged: "privileged_execute",
  exec_status: "execute",
  exec_cancel: "execute",
  git_read: "read",
} as const satisfies Record<Operation["op"], keyof ProjectCapabilities>;

export const requiredCapability = (op: Operation["op"]) => REQUIRED_CAPABILITY[op];

/** Filesystem mutations, which the Client queues per project. A command is not one: it has its own concurrency rule. */
export const isMutation = (op: Operation["op"]): boolean => requiredCapability(op) === "write";

export type CommandOperation = Extract<Operation, { op: "exec_run" | "exec_run_privileged" }>;
/** The two command operations, ordinary and privileged: they share arguments, result shape, transcripts and the indeterminate outcome. */
export const isCommand = (op: Operation["op"]): op is CommandOperation["op"] => op === "exec_run" || op === "exec_run_privileged";

/** The refusal for an operation the project does not grant, or null when it does. Capabilities never imply each other. */
export function capabilityDenial(capabilities: z.input<typeof ProjectCapabilities>, op: Operation["op"]): WireError | null {
  if (op === "exec_status" && (capabilities.execute === true || capabilities.privileged_execute === true)) return null;
  const needed = requiredCapability(op);
  return capabilities[needed] === true ? null : { code: "DENIED", message: `project does not grant ${needed}` };
}

// ---- results --------------------------------------------------------------------------------------------------

const Entry = z.strictObject({ path: WirePath, type: z.enum(["file", "dir"]), size: count.optional() });
const TextOutput = z.strictObject({ output: text, truncated: z.boolean() });

const GitReadResult = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("status"),
    branch: z.string().nullable(),
    clean: z.boolean(),
    entries: z.array(z.strictObject({ status: z.string().length(2), path: WirePath })),
    hidden_by_policy: count,
  }),
  z.strictObject({ action: z.literal("diff"), ...TextOutput.shape }),
  z.strictObject({
    action: z.literal("log"),
    commits: z.array(z.strictObject({ hash: z.string(), author: z.string(), date: z.string(), subject: z.string() })),
    truncated: z.boolean(),
  }),
  z.strictObject({ action: z.literal("show"), ...TextOutput.shape }),
]);

/** What one command answered, ordinary or privileged. */
export const commandOutcome = {
  exit_code: z.int().nullable(),
  signal: z.string().max(32).nullable(),
  timed_out: z.boolean(),
  stdout: text,
  stderr: text,
  stdout_truncated: z.boolean(),
  stderr_truncated: z.boolean(),
};

export const OperationResult = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("fs_list"), path: WirePath, entries: z.array(Entry), truncated: z.boolean() }),
  z.strictObject({ op: z.literal("fs_find"), path: WirePath, pattern: z.string(), matches: z.array(Entry), truncated: z.boolean(), scanned: count }),
  z.strictObject({
    op: z.literal("fs_read"),
    path: WirePath,
    start_line: count,
    end_line: count,
    total_lines: count,
    truncated: z.boolean(),
    next_start_line: posInt.nullable(),
    redactions: count,
    content: text,
  }),
  z.strictObject({
    op: z.literal("fs_search"),
    path: WirePath,
    mode: z.enum(["text", "regex"]),
    summary: z.array(z.strictObject({ pattern: z.string(), matches: count })),
    matches: z.array(z.strictObject({ pattern: z.string(), path: WirePath, line: posInt, text: z.string(), before: z.array(z.string()).optional(), after: z.array(z.string()).optional() })),
    truncated: z.boolean(),
    files_scanned: count,
    files_skipped: z.strictObject({ too_large: count, binary: count, secret_content: count }),
    stopped_by: z.enum(["results", "files", "bytes"]).nullable(),
  }),
  // Bytes travel as base64 plus metadata, never as a Buffer.
  z.strictObject({
    op: z.literal("fs_read_image"),
    path: WirePath,
    mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
    bytes: count,
    width: posInt.optional(),
    height: posInt.optional(),
    data_base64: z.base64().max(WIRE_MAX_BASE64),
  }),
  z.strictObject({
    op: z.literal("fs_read_pdf"),
    path: WirePath,
    total_pages: posInt,
    start_page: posInt,
    end_page: posInt,
    pages: z.array(z.strictObject({ page: posInt, text, truncated: z.boolean() })),
    has_text: z.boolean(),
    redactions: count,
    truncated: z.boolean(),
    next_page: posInt.nullable(),
  }),
  z.strictObject({ op: z.literal("fs_write"), path: WirePath, bytes: count }),
  z.strictObject({ op: z.literal("fs_edit"), path: WirePath, bytes: count, replacements: posInt }),
  z.strictObject({ op: z.literal("fs_remove"), path: WirePath, moved_to: WirePath }),
  z.strictObject({ op: z.literal("exec_run"), ...commandOutcome }),
  z.strictObject({ op: z.literal("exec_run_privileged"), ...commandOutcome }),
  z.strictObject({ op: z.literal("exec_status"), current: z.strictObject({ request_id: RequestId, state: z.enum(["running", "cleanup"]), started_at: z.string().max(40), timeout_ms: posInt, cancelable: z.boolean() }).nullable() }),
  z.strictObject({ op: z.literal("exec_cancel"), request_id: RequestId, cancelled: z.literal(true) }),
  z.strictObject({ op: z.literal("git_read"), git: GitReadResult }),
]);
export type OperationResult = z.infer<typeof OperationResult>;
