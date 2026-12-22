// The Server's read-only view of the deployment controller's status projection (deploy/prod/deploy.ts writes it; this file only reads it).
// The controller stays the only authority: a missing, unreadable or malformed file is reported as unavailable with a closed reason, never
// guessed, and nothing here is ever written back. The projection holds only identity, tunnel mode and the promoting verification.
import { readFileSync } from "node:fs";

export type TunnelMode = "secure-mcp-tunnel" | "off";
export type DeploymentRecordFacts = { build_id: string; repository_commit: string; image: string; deployed_at: string; private_path: string | null; release_sha256?: string; release_tag?: string };
export type DeploymentFacts = {
  tunnel: TunnelMode;
  current: DeploymentRecordFacts;
  previous: { build_id: string; repository_commit: string; release_tag?: string } | null;
  deployment_order?: number;
  verification: { at: string; ok: boolean; checks: { name: string; ok: boolean }[] };
};
export type DeploymentStatus = ({ available: true } & DeploymentFacts) | { available: false; reason: "not_configured" | "missing" | "invalid" };

const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The validated facts of one parsed projection, or null when it is not the schema this Server understands. */
function validate(raw: unknown): DeploymentFacts | null {
  if (!isRecord(raw) || raw.schema_version !== 1 || (raw.tunnel !== "secure-mcp-tunnel" && raw.tunnel !== "off")) return null;
  const { current, previous, verification } = raw;
  if (!isRecord(current) || !text(current.build_id) || !text(current.repository_commit) || !text(current.image) || !text(current.deployed_at)) return null;
  if (!(current.private_path === null || text(current.private_path)) || !(current.release_sha256 === undefined || text(current.release_sha256))) return null;
  if (!(previous === null || (isRecord(previous) && text(previous.build_id) && text(previous.repository_commit)))) return null;
  if (![current, previous].every((r) => r === null || r.release_tag === undefined || text(r.release_tag))) return null;
  if (!isRecord(verification) || !text(verification.at) || typeof verification.ok !== "boolean" || !Array.isArray(verification.checks)) return null;
  if (!verification.checks.every((c) => isRecord(c) && text(c.name) && typeof c.ok === "boolean")) return null;
  if (!(raw.deployment_order === undefined || Number.isSafeInteger(raw.deployment_order))) return null;
  return {
    tunnel: raw.tunnel,
    current: { build_id: current.build_id, repository_commit: current.repository_commit, image: current.image, deployed_at: current.deployed_at, private_path: current.private_path, ...(current.release_sha256 === undefined ? {} : { release_sha256: current.release_sha256 }), ...(current.release_tag === undefined ? {} : { release_tag: current.release_tag as string }) },
    previous: previous === null ? null : { build_id: (previous as Record<string, string>).build_id as string, repository_commit: (previous as Record<string, string>).repository_commit as string, ...((previous as Record<string, string>).release_tag === undefined ? {} : { release_tag: (previous as Record<string, string>).release_tag as string }) },
    ...(raw.deployment_order === undefined ? {} : { deployment_order: raw.deployment_order as number }),
    verification: { at: verification.at, ok: verification.ok, checks: (verification.checks as { name: string; ok: boolean }[]).map(({ name, ok }) => ({ name, ok })) },
  };
}

/** Reads the projection at `file`; `undefined` means this Server was started without one. */
export function readDeploymentStatus(file: string | undefined): DeploymentStatus {
  if (file === undefined) return { available: false, reason: "not_configured" };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { available: false, reason: "missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { available: false, reason: "invalid" };
  }
  const facts = validate(parsed);
  return facts === null ? { available: false, reason: "invalid" } : { available: true, ...facts };
}

/** The version this Server shows: the release number the controller recorded for this very build, otherwise the build id. */
export function releaseVersion(file: string | undefined, serverBuild: string): string {
  const status = readDeploymentStatus(file);
  return (status.available && status.current.build_id === serverBuild && status.current.release_tag) || serverBuild;
}
