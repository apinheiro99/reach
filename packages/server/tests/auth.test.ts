import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { authenticateBearer, hashCredential } from "../src/auth.ts";

const CALLER = ["caller", "marker", "Rt7x"].join("-");
const digest = () => hashCredential(CALLER);
const inactive = (): string => {
  throw new Error("no active configuration");
};

test("authenticateBearer: missing or malformed bearer 401, inactive configuration 503, right bearer 200, wrong bearer 401", () => {
  for (const authorization of [undefined, "", "Basic x", `Bearer ${CALLER} extra`, "bearer " + CALLER]) assert.equal(authenticateBearer(digest, { authorization }), 401, String(authorization));
  assert.equal(authenticateBearer(inactive, { authorization: `Bearer ${CALLER}` }), 503);
  assert.equal(authenticateBearer(inactive, {}), 401, "a missing bearer is refused before the configuration is read");
  assert.equal(authenticateBearer(digest, { authorization: `Bearer ${CALLER}` }), 200);
  assert.equal(authenticateBearer(digest, { authorization: "Bearer wrong" }), 401);
});

test("dependency direction: auth.ts imports nothing from config.ts, so the auth/config cycle cannot return", () => {
  const source = readFileSync(path.join(import.meta.dirname, "../src/auth.ts"), "utf8");
  assert.ok(!/from\s+["']\.\/config(\.ts)?["']/.test(source), "auth.ts must not import config.ts");
  assert.ok(/from\s+["']\.\/auth\.ts["']/.test(readFileSync(path.join(import.meta.dirname, "../src/config.ts"), "utf8")), "config.ts keeps using auth's hashing (the one allowed direction)");
});
