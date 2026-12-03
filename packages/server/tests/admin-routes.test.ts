import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADMIN_API, CLIENT_ACTIONS, CLIENT_SETTINGS, DECISIONS, ROUTES_JS } from "../src/admin-routes.ts";
import { ClientConnectionRegistry, createAdminHandler, ProposalStore, ServerConfigStore } from "../src/index.ts";

const SRC = path.join(import.meta.dirname, "..", "src");
const UI_DIR = path.join(SRC, "admin-ui");
const withoutComments = (source: string) => source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
const uiSources = readdirSync(UI_DIR).filter((f) => f.endsWith(".ts")).map((f) => [f, withoutComments(readFileSync(path.join(UI_DIR, f), "utf8"))] as const);
const builders = new Function(`${ROUTES_JS}; return { ROUTES, clientRoute, proposalRoute, rawLogRoute };`)() as {
  ROUTES: Record<string, string>;
  clientRoute: (id: string, action: string) => string;
  proposalRoute: (id: string, decision: string, itemId?: string) => string;
  rawLogRoute: (name: string) => string;
};
const literalsIn = (source: string, call: string) => [...source.matchAll(new RegExp(`${call}\\(([^()]*)\\)`, "g"))].flatMap((m) => [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((l) => l[1] as string));

test("route owner: no Admin UI module or handler spells an /admin/api path; admin-routes.ts is the only owner", () => {
  for (const [file, source] of uiSources) assert.ok(!source.includes("/admin/api"), `${file} hardcodes an /admin/api path`);
  for (const file of readdirSync(SRC).filter((f) => f.startsWith("admin") && f.endsWith(".ts") && f !== "admin-routes.ts")) {
    assert.ok(!withoutComments(readFileSync(path.join(SRC, file), "utf8")).includes("/admin/api"), `${file} hardcodes an /admin/api path`);
  }
  assert.ok(readFileSync(path.join(SRC, "admin.ts"), "utf8").split("\n").length < 100, "admin.ts stays a small front controller");
});

test("route contract: every private route the UI calls resolves through the owner and is implemented by the Server", async () => {
  const used = new Set<string>();
  for (const [file, source] of uiSources) {
    for (const [, key] of source.matchAll(/ROUTES\.(\w+)/g)) {
      assert.ok(Object.hasOwn(ADMIN_API, key as string), `${file} uses unknown ROUTES.${key}`);
      used.add(builders.ROUTES[key as string] as string);
    }
    for (const action of literalsIn(source, "clientRoute")) {
      assert.ok(([...CLIENT_ACTIONS, ...CLIENT_SETTINGS] as string[]).includes(action), `${file} calls unknown client action ${action}`);
      used.add(builders.clientRoute("c/1 x", action));
    }
    for (const decision of literalsIn(source, "proposalRoute")) assert.ok((DECISIONS as readonly string[]).includes(decision), `${file} calls unknown decision ${decision}`);
    if (source.includes("proposalRoute(")) {
      for (const d of DECISIONS) {
        used.add(builders.proposalRoute("p 1", d));
        used.add(builders.proposalRoute("p 1", d, "i/1"));
      }
    }
    if (source.includes("rawLogRoute(")) used.add(builders.rawLogRoute("server 1.log"));
  }
  assert.ok(used.size >= Object.keys(ADMIN_API).length, "the UI uses every owned route");

  const base = mkdtempSync(path.join(tmpdir(), "reach-routes-"));
  const config = new ServerConfigStore(path.join(base, "config.json"));
  const connections = new ClientConnectionRegistry({ config, serverBuild: "v2026.11.000042" });
  const proposals = new ProposalStore({ path: path.join(base, "proposal.json"), config, connections });
  const server = createServer(createAdminHandler({ config, connections, proposals, serverBuild: "v2026.11.000042", repositoryCommit: "abcdef1234567890", uptimeSeconds: () => 1, logsDir: base }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // A method no Admin route accepts: an implemented route answers 405, an unknown one 404, and nothing is changed.
    for (const route of used) assert.equal((await fetch(url + route, { method: "DELETE" })).status, 405, `${route} is implemented`);
    assert.equal((await fetch(url + "/admin/api/unknown", { method: "DELETE" })).status, 404);
  } finally {
    server.closeAllConnections();
    connections.stop();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
