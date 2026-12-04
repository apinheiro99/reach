import { test } from "node:test";
import assert from "node:assert/strict";
import { redactText } from "../src/filesystem/index.ts";
import { redact, REDACTED } from "../src/logging/index.ts";

// One corpus for both consumers, so logging and filesystem policy cannot drift apart again (Issue #295).
// Secret-shaped samples are assembled from parts so this file never holds a literal one.
const SHAPES: Record<string, string> = {
  aws: "AKIA" + "IOSFODNN7EXAMPLE",
  awsSession: "ASIA" + "IOSFODNN7EXAMPLE",
  github: "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8",
  githubPat: "github_pat_" + "11ABCDEFG0123456789_abcdefghij",
  gitlab: "glpat-" + "aB3dE6gH9jK2mN5pQ8sT",
  slackRefresh: "xoxr-" + "1234567890-abcdef",
  slackBot: "xoxb-" + "1234567890-abcdef",
  google: "AIza" + "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
  openai: "sk-" + "proj0123456789abcdefXYZ",
  stripe: "sk_" + "live_" + "0123456789abcdef",
  jwt: "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
  legacyPrefix: "pk-" + "abcdef0123456789abcd",
};
const NEAR_MISSES = ["sk-short", "AKIA-not-a-key", "ghp_tooShort", "glpat-short", "AIza", "eyJ.only.dots", "plain words stay", REDACTED];

for (const [name, secret] of Object.entries(SHAPES)) {
  test(`shared corpus: ${name} is redacted by logging and by filesystem policy`, () => {
    const line = `value ${secret} end`;
    assert.equal(redact(line), `value ${REDACTED} end`);
    const fs = redactText(line);
    assert.equal(fs.text, `value ${REDACTED} end`);
    assert.equal(fs.redactions, 1);
  });
}

test("shared corpus: near misses and existing placeholders are left untouched by both", () => {
  for (const text of NEAR_MISSES) {
    assert.equal(redact(text), text, `logging changed: ${text}`);
    assert.deepEqual(redactText(text), { text, redactions: 0 }, `filesystem changed: ${text}`);
  }
});

test("shared corpus: redaction is idempotent for both consumers", () => {
  const all = Object.values(SHAPES).join(" ");
  assert.equal(redact(redact(all)), redact(all));
  const once = redactText(all).text;
  assert.deepEqual(redactText(once), { text: once, redactions: 0 });
});
