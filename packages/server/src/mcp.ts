// The ChatGPT-facing MCP surface: one discovery tool and one tool per shared Operation, each addressed by client_id and
// project_id. Handlers are adapters only: they build the shared Operation and hand it to the connection registry. Argument
// schemas are derived from the shared Operation schemas, never copied. Annotations are hints, never authorization.
import { releaseVersion } from "./deployment-status.ts";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { capabilityDenial, ClientId, Operation, ProjectId, RequestId, type ResponseEnvelope, type WireError } from "@reach-mcp/shared/wire";
import { ProposedEdit, type ServerConfigStore } from "./config.ts";
import type { ClientConnectionRegistry } from "./connections.ts";
import { NO_TRANSCRIPTS, type ExecTranscripts } from "./exec-transcripts.ts";
import type { ProposalStore } from "./proposals.ts";
import { SshExecInput, type SshStore } from "./ssh-store.ts";

export type McpDeps = { config: ServerConfigStore; connections: ClientConnectionRegistry; proposals: ProposalStore; serverBuild: string; transcripts?: ExecTranscripts; ssh?: SshStore; deploymentStatusFile?: string };

type Op = Operation["op"];

const DESCRIPTIONS: Record<Op, string> = {
  fs_list: "List a directory of a project.",
  fs_find: "Find files by name or glob in a project.",
  fs_read: "Read a text file, optionally a line range.",
  fs_search: "Search file contents for text or regex patterns.",
  fs_read_image: "Read a PNG, JPEG or WebP image as base64.",
  fs_read_pdf: "Read the text layer of a PDF, page by page.",
  fs_write: "Create or overwrite a text or base64 file inside the project's writable area.",
  fs_edit: "Replace text inside an existing file.",
  fs_remove: "Move a file to the project's trash folder.",
  exec_run: "Run one non-interactive command in a project that grants Execute, with the Client account's permissions. Linux (/bin/sh) and Windows (cmd.exe); one command per project at a time (BUSY). timeout_ms is optional: normally omit it and let REACH use the configured system default.",
  exec_run_privileged:
    "Run one non-interactive command as root (Linux) or SYSTEM (Windows) in a project that grants Privileged Execute, through the installer-owned broker. Administrative authority: the project root sets the starting directory only and is no sandbox. One privileged command per Client at a time (BUSY). timeout_ms is optional: normally omit it and let REACH use the configured system default.",
  exec_status: "Read the current command state for a project: request_id, running/cleanup state, start time, effective timeout and whether explicit cancellation is supported. Returns null when idle.",
  exec_cancel: "Explicitly cancel the current ordinary exec_run by its exact request_id. A stale or different request_id is refused; privileged execution is not cancelled by this operation.",
  git_read: "Read-only Git inspection of a project that grants Read (Execute not needed): git.action is status, diff, log or show, with typed arguments only; nothing can change the repository. Optional repo selects a project-relative nested repository when the project root holds several; omitted, the root itself must be a repository.",
};

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ANNOTATIONS: Record<Op, typeof READ | { readOnlyHint: false; destructiveHint: boolean; idempotentHint: false; openWorldHint: false }> = {
  fs_list: READ,
  fs_find: READ,
  fs_read: READ,
  fs_search: READ,
  fs_read_image: READ,
  fs_read_pdf: READ,
  git_read: READ,
  fs_write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  fs_edit: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  fs_remove: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  exec_run: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  exec_run_privileged: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  exec_status: READ,
  exec_cancel: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};

const TARGET = { client_id: ClientId, project_id: ProjectId };

/** The compact MCP outcome of a routed request; the request_id is the one that travelled on the wire. */
function toToolResult(response: ResponseEnvelope): CallToolResult {
  const request_id = response.request_id;
  if (response.ok) return { content: [{ type: "text", text: JSON.stringify({ request_id, result: response.result }) }], structuredContent: response.result, _meta: { request_id } };
  return { ...toolError(response.error, ` (request_id ${request_id})`), _meta: { request_id } };
}

const toolError = (error: WireError, suffix = ""): CallToolResult => ({ isError: true, content: [{ type: "text", text: `${error.code}: ${error.message}${suffix}${error.details ? ` ${JSON.stringify(error.details)}` : ""}` }] });

/** A fresh server per HTTP request: the stateless transport keeps no MCP session. */
export function buildMcpServer({ config, connections, proposals, serverBuild, transcripts = NO_TRANSCRIPTS, ssh, deploymentStatusFile }: McpDeps): McpServer {
  const server = new McpServer({ name: "reach", version: releaseVersion(deploymentStatusFile, serverBuild) });

  server.registerTool(
    "reach_discover",
    { description: "List the Clients and projects you can address, with capabilities and online state.", annotations: { ...READ, title: "Discover REACH targets" } },
    (): CallToolResult => {
      const online = new Map(connections.status().map((s) => [s.client_id, s.online]));
      const clients = config.snapshot().clients.map((c) => ({
        client_id: c.client_id,
        display_name: c.display_name,
        enabled: c.enabled,
        online: c.enabled && online.get(c.client_id) === true,
        projects: c.projects.map((p) => ({ project_id: p.project_id, capabilities: p.capabilities })),
      }));
      const ssh_connections = ssh?.view().connections.map(({ host, username, enabled, sudo }) => ({ host, username, enabled, sudo })) ?? [];
      const result = { clients, ssh: { enabled: ssh?.view().enabled ?? false, connections: ssh_connections } };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    },
  );

  server.registerTool(
    "ssh_exec",
    {
      description: "Run one non-interactive command over a saved global SSH connection. The connection must have Access enabled; sudo:true also requires its Sudo policy enabled. Credentials never enter the tool call or response.",
      inputSchema: SshExecInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true, title: "Run SSH command" },
    },
    async ({ host, command, sudo }: { host: string; command: string; sudo: boolean }): Promise<CallToolResult> => {
      if (!ssh) return toolError({ code: "INTERNAL", message: "SSH is not configured" });
      try {
        const result = await ssh.execute(host, command, sudo);
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "connect";
        return toolError({ code: code === "disabled" ? "DENIED" : code === "invalid" ? "INVALID_ARGUMENT" : "INTERNAL", message: code === "disabled" ? "SSH connection is disabled" : code === "invalid" ? "invalid SSH connection or policy" : "SSH execution failed" });
      }
    },
  );

  // Configuration is read and proposed here, never changed: approval and activation belong to a human in the admin UI.
  server.registerTool(
    "reach_config_get",
    { description: "Read the current editable configuration (no secrets) and the pending proposal, if any, with its diff.", annotations: { ...READ, title: "Read REACH configuration" } },
    (): CallToolResult => {
      const result = { config: config.editableView(), pending: proposals.pending() };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    },
  );
  server.registerTool(
    "reach_config_propose",
    {
      description: "Propose a complete replacement of the Clients, their projects and policies. It stays inactive until a human approves it in the admin UI; it cannot carry secrets and only one proposal can be pending.",
      inputSchema: ProposedEdit,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: "Propose REACH configuration" },
    },
    (args: unknown): CallToolResult => {
      const result = proposals.propose(args);
      return { ...(result.status === "pending" ? {} : { isError: true }), content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    },
  );

  // Server-local: it reads what this Server kept, so the Client may be offline. It takes no path.
  server.registerTool(
    "reach_exec_log_get",
    {
      description: "Read the transcript of an exec_run or exec_run_privileged (command, directory, output, outcome; privileged=true marks an elevated one): the one with request_id, or the latest of the project. Needs the capability of the operation that produced it; secrets are redacted.",
      inputSchema: z.strictObject({ ...TARGET, request_id: RequestId.optional() }),
      annotations: { ...READ, title: "Read a command transcript" },
    },
    ({ client_id, project_id, request_id }: { client_id: string; project_id: string; request_id?: string | undefined }): CallToolResult => {
      const project = config.effectivePoliciesFor(client_id)?.find((p) => p.project_id === project_id);
      if (!project) return toolError({ code: "NOT_FOUND", message: "unknown client or project" });
      if (!project.capabilities.execute && !project.capabilities.privileged_execute) return toolError({ code: "DENIED", message: "project does not grant execute" });
      const transcript = transcripts.read(client_id, project_id, request_id);
      if (!transcript) return toolError({ code: "NOT_FOUND", message: "no transcript found" });
      // A transcript is readable only under the grant of the operation that produced it.
      const denial = capabilityDenial(project.capabilities, transcript.privileged ? "exec_run_privileged" : "exec_run");
      if (denial) return toolError(denial);
      return { content: [{ type: "text", text: JSON.stringify(transcript) }], structuredContent: transcript };
    },
  );

  for (const option of Operation.options) {
    const op = option.shape.op.value;
    const args = Object.fromEntries(Object.entries(option.shape).filter(([key]) => key !== "op")) as z.ZodRawShape;
    const inputSchema = z.strictObject({ ...TARGET, ...args });
    server.registerTool(op, { description: DESCRIPTIONS[op], inputSchema, annotations: ANNOTATIONS[op] }, async (args: Record<string, unknown>): Promise<CallToolResult> => {
      const { client_id, project_id, ...rest } = args as { client_id: string; project_id: string } & Record<string, unknown>;
      return toToolResult(await connections.route(client_id, project_id, { op, ...rest } as Operation));
    });
  }
  return server;
}
