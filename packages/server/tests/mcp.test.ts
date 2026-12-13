import { test } from "node:test";
import assert from "node:assert/strict";
import { hashCredential } from "../src/index.ts";
import { PHYSICAL_ROOT, requestsOf, startRuntime, until, CLIENT_MARKER, MCP_MARKER } from "./runtime-fixture.ts";

const OPS = ["fs_list", "fs_find", "fs_read", "fs_search", "fs_read_image", "fs_read_pdf", "fs_write", "fs_edit", "fs_remove", "exec_run", "exec_run_privileged", "exec_status", "exec_cancel", "git_read"];
const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };

type Tool = { name: string; annotations?: Record<string, unknown>; inputSchema: { properties: Record<string, unknown>; required?: string[] } };
const listTools = async (rt: Awaited<ReturnType<typeof startRuntime>>): Promise<Tool[]> => (await rt.rpc("tools/list", {})).body.result.tools;
const call = (rt: Awaited<ReturnType<typeof startRuntime>>, name: string, args: object, id = 1) => rt.rpc("tools/call", { name, arguments: args }, MCP_MARKER, id);
const answer = (client: { ws: import("ws").WebSocket }, request: { request_id?: string }, result: object) => client.ws.send(JSON.stringify({ kind: "response", request_id: request.request_id, ok: true, result }));

test("the SDK answers initialize with the injected build as its version", async () => {
  const rt = await startRuntime();
  const r = await rt.rpc("initialize", initialize);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.result.serverInfo.name, r.body.result.serverInfo.version], ["reach", "srv-1"]);
  await rt.close();
});

test("tools/list is exactly discovery, config/transcript tools and the shared typed operations; no free shell, Git mutation, approve or activate tool", async () => {
  const rt = await startRuntime();
  const tools = await listTools(rt);
  assert.deepEqual(tools.map((t) => t.name).sort(), ["reach_discover", "reach_config_get", "reach_config_propose", "reach_exec_log_get", "ssh_exec", ...OPS].sort());
  assert.ok(!tools.some((t) => !["exec_run", "exec_run_privileged", "exec_status", "exec_cancel", "reach_exec_log_get", "ssh_exec"].includes(t.name) && /shell|exec|commit|push|admin|setup|approve|reject|activate|artifact|release|download/i.test(t.name)));
  for (const tool of tools.filter((t) => OPS.includes(t.name))) {
    assert.ok("client_id" in tool.inputSchema.properties && "project_id" in tool.inputSchema.properties, `${tool.name} is qualified`);
    assert.ok(tool.inputSchema.required?.includes("client_id") && tool.inputSchema.required.includes("project_id"));
    assert.ok(!("op" in tool.inputSchema.properties), "the op is the tool name, not an argument");
  }
  const gitRead = tools.find((t) => t.name === "git_read");
  assert.ok(gitRead && "repo" in gitRead.inputSchema.properties && !gitRead.inputSchema.required?.includes("repo"), "git_read takes an optional repo selector");
  await rt.close();
});

test("annotations are truthful: reads are read-only, writes are not, only removal is destructive", async () => {
  const rt = await startRuntime();
  const byName = Object.fromEntries((await listTools(rt)).map((t) => [t.name, t.annotations]));
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  for (const name of ["reach_discover", "fs_list", "fs_find", "fs_read", "fs_search", "fs_read_image", "fs_read_pdf", "exec_status", "git_read"]) {
    assert.deepEqual({ ...byName[name], title: undefined }, { ...read, title: undefined }, name);
  }
  assert.deepEqual(byName.fs_write, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(byName.fs_edit, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(byName.fs_remove, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(byName.exec_cancel, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  assert.deepEqual({ ...byName.ssh_exec, title: undefined }, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true, title: undefined });
  await rt.close();
});

test("fs_find with an exact filename routes unchanged with path and limit omitted, and a null path or limit is refused as invalid input, never INTERNAL", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const pending = call(rt, "fs_find", { client_id: "laptop", project_id: "web", pattern: "README.md" });
  await until(() => requestsOf(client).length === 1, "request reached the Client");
  const request = requestsOf(client)[0]!;
  assert.deepEqual(request.operation, { op: "fs_find", pattern: "README.md" });
  answer(client, request, { op: "fs_find", path: ".", pattern: "README.md", matches: [{ path: "README.md", type: "file", size: 9 }], truncated: false, scanned: 1 });
  const found = (await pending).body.result;
  assert.ok(!found.isError, JSON.stringify(found));
  assert.deepEqual(found.structuredContent.matches.map((m: { path: string }) => m.path), ["README.md"]);
  for (const bad of [{ path: null }, { limit: null }]) {
    const refused = (await call(rt, "fs_find", { client_id: "laptop", project_id: "web", pattern: "README.md", ...bad })).body;
    assert.ok(!JSON.stringify(refused).includes("INTERNAL"), JSON.stringify(refused));
  }
  assert.equal(requestsOf(client).length, 1, "a refused call reaches no Client");
  await rt.close();
});

test("the public exec_run description advertises one tool for Linux and Windows, never a Linux-only contract", async () => {
  const rt = await startRuntime();
  const tool = (await listTools(rt)).find((t) => t.name === "exec_run") as Tool & { description?: string };
  assert.match(tool.description ?? "", /Linux/);
  assert.match(tool.description ?? "", /Windows/);
  assert.doesNotMatch(tool.description ?? "", /Linux[- ]only/i);
  assert.deepEqual((await listTools(rt)).filter((t) => /^exec_/.test(t.name)).map((t) => t.name).sort(), ["exec_cancel", "exec_run", "exec_run_privileged", "exec_status"], "one ordinary runner, one privileged runner and explicit status/cancel controls");
  await rt.close();
});

test("discovery shows logical clients, projects, modes and online state, and nothing private", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const r = await call(rt, "reach_discover", {});
  const { clients } = r.body.result.structuredContent;
  assert.deepEqual(clients.map((c: { client_id: string; online: boolean }) => [c.client_id, c.online]), [["laptop", true], ["idle", false]]);
  assert.deepEqual(clients[0].projects, [{ project_id: "web", capabilities: { read: true, write: true, execute: false, privileged_execute: false } }, { project_id: "api", capabilities: { read: true, write: false, execute: false, privileged_execute: false } }]);
  assert.equal(clients[0].display_name, "Work laptop");
  const text = r.text;
  for (const secret of [PHYSICAL_ROOT, "/srv/", hashCredential(MCP_MARKER), hashCredential(CLIENT_MARKER), MCP_MARKER, CLIENT_MARKER, "physical_root", "credential", "config.json"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  await rt.close();
});

test("each operation tool routes the exact shared Operation to the addressed Client and project", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const pending = call(rt, "fs_read", { client_id: "laptop", project_id: "web", path: "src/a.ts", start_line: 2 });
  await until(() => requestsOf(client).length === 1, "request reached the Client");
  const request = requestsOf(client)[0]!;
  assert.deepEqual(request.operation, { op: "fs_read", path: "src/a.ts", start_line: 2 });
  assert.equal((request as { project_id?: string }).project_id, "web");
  answer(client, request, { op: "fs_read", path: "src/a.ts", start_line: 2, end_line: 2, total_lines: 9, truncated: false, next_start_line: 3, redactions: 0, content: "2: x" });
  const r = (await pending).body.result;
  assert.equal(r.isError, undefined);
  assert.equal(r.structuredContent.op, "fs_read");
  assert.equal(r._meta.request_id, request.request_id, "the id the Client saw on the wire");
  assert.equal(JSON.parse(r.content[0].text).request_id, request.request_id);
  assert.equal(r.structuredContent.content, "2: x");
  await rt.close();
});

test("failures are compact tool errors: unknown project, offline Client, bad arguments never reach a socket", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const cases: [string, object][] = [
    ["fs_list", { client_id: "laptop", project_id: "nope" }],
    ["fs_list", { client_id: "idle", project_id: "p" }],
    ["fs_list", { client_id: "ghost", project_id: "p" }],
    ["fs_read", { client_id: "laptop", project_id: "web" }],
    ["fs_list", { client_id: "laptop", project_id: "web", unknown: 1 }],
  ];
  for (const [name, args] of cases) {
    const r = (await call(rt, name, args)).body;
    const failed = r.error !== undefined || r.result?.isError === true;
    assert.ok(failed, `${name} ${JSON.stringify(args)}`);
    assert.ok(!JSON.stringify(r).includes(PHYSICAL_ROOT) && !/stack|\.ts:\d/.test(JSON.stringify(r)));
  }
  const denied = (await call(rt, "fs_write", { client_id: "laptop", project_id: "api", path: "a", content: "x" })).body.result;
  assert.ok(denied?.isError && JSON.stringify(denied).includes("DENIED: project does not grant write"));
  const exec = (await call(rt, "exec_run", { client_id: "laptop", project_id: "web", command: "ls" })).body.result;
  assert.ok(exec?.isError && JSON.stringify(exec).includes("DENIED: project does not grant execute"));
  assert.equal(requestsOf(client).length, 0, "nothing was sent to the Client");
  await rt.close();
});

test("concurrent calls are independent: out-of-order answers reach the right caller", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const a = call(rt, "fs_list", { client_id: "laptop", project_id: "web", path: "a" }, 11);
  const b = call(rt, "fs_list", { client_id: "laptop", project_id: "api", path: "b" }, 12);
  await until(() => requestsOf(client).length === 2, "both sent");
  const [first, second] = requestsOf(client);
  const forPath = (p: string) => requestsOf(client).find((r) => r.operation?.path === p)!;
  assert.ok(first && second);
  answer(client, forPath("b"), { op: "fs_list", path: "b", entries: [], truncated: false });
  answer(client, forPath("a"), { op: "fs_list", path: "a", entries: [], truncated: false });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.body.result.structuredContent.path, "a");
  assert.equal(rb.body.result.structuredContent.path, "b");
  assert.equal(ra.body.result._meta.request_id, forPath("a").request_id);
  assert.equal(rb.body.result._meta.request_id, forPath("b").request_id);
  assert.notEqual(ra.body.result._meta.request_id, rb.body.result._meta.request_id);
  await rt.close();
});

test("a mutation tool that times out on the Client is reported as indeterminate, once", async () => {
  const rt = await startRuntime();
  const client = await rt.connectClient();
  await until(() => client.frames.length === 3, "admitted");
  const pending = call(rt, "fs_remove", { client_id: "laptop", project_id: "web", path: "a.txt" });
  await until(() => requestsOf(client).length === 1, "sent");
  client.ws.terminate();
  const r = (await pending).body.result;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /MUTATION_INDETERMINATE/);
  assert.equal(r._meta.request_id, requestsOf(client)[0]!.request_id, "a failure carries the id that was sent");
  assert.match(r.content[0].text, new RegExp(`request_id ${requestsOf(client)[0]!.request_id}`));
  await rt.close();
});

test("the MCP layer only adapts: no filesystem, Git, routing state or copied argument schemas", async () => {
  const { readFileSync } = await import("node:fs");
  const path = await import("node:path");
  const src = readFileSync(path.join(import.meta.dirname, "..", "src", "mcp.ts"), "utf8");
  assert.ok(!/node:fs|node:child_process|new Map\(|new Set\(|pendingRequests|#pending\b|sessions/.test(src.replace("new Map(connections.status()", "")));
  assert.ok(!/z\.(string|number|boolean|array|enum|int)\(/.test(src), "argument types come from the shared Operation schemas");
});
