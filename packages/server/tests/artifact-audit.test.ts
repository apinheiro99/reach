import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { sendArtifact } from "../src/release.ts";

// Issue #298: an artifact download is audited once, at its terminal outcome; `ok` only after the whole transfer.
type Event = { result: string; [key: string]: unknown };

async function serve(stream: () => Readable, size: number) {
  const events: Event[] = [];
  const audit = { record: (event: Event): void => void events.push(event) };
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => (finished = resolve));
  const server = createServer((_req, res: ServerResponse) => {
    const record = audit.record;
    audit.record = (event) => {
      record(event);
      finished();
    };
    sendArtifact(res, { size, stream }, "artifact.bin", audit as never, { "content-type": "application/octet-stream" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const response = await fetch(url).then(
    async (r) => ({ status: r.status, body: await r.arrayBuffer().then((b) => Buffer.from(b), () => null) }),
    () => ({ status: 0, body: null }),
  );
  await settled;
  await new Promise((resolve) => setTimeout(resolve, 20)); // a second (wrong) record would land here
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  return { response, events };
}

const failing = (chunks: Buffer[]) =>
  new Readable({
    read() {
      const chunk = chunks.shift();
      if (chunk) this.push(chunk);
      else this.destroy(new Error("disk vanished at /secret/path"));
    },
  });

test("a completed transfer records exactly one ok", async () => {
  const bytes = Buffer.from("whole artifact");
  const { response, events } = await serve(() => Readable.from([bytes]), bytes.length);
  assert.equal(response.status, 200);
  assert.ok(response.body?.equals(bytes));
  assert.deepEqual(events, [{ actor: "admin", action: "artifact_download", target: "artifact.bin", result: "ok" }]);
});

test("a stream that cannot be opened records one failed, answers 500 and never ok", async () => {
  const { response, events } = await serve(() => {
    throw new Error("EACCES /secret/path");
  }, 10);
  assert.equal(response.status, 500);
  assert.deepEqual(events, [{ actor: "admin", action: "artifact_download", target: "artifact.bin", result: "failed" }]);
});

test("a stream failing before any data records one failed", async () => {
  const { events } = await serve(() => failing([]), 10);
  assert.deepEqual(events.map((e) => e.result), ["failed"]);
});

test("a stream failing mid-transfer records one failed, never ok, and no error text or path", async () => {
  const { events } = await serve(() => failing([Buffer.from("part")]), 100);
  assert.deepEqual(events.map((e) => e.result), ["failed"]);
  assert.ok(!JSON.stringify(events).includes("/secret/path") && !JSON.stringify(events).includes("vanished"));
});
