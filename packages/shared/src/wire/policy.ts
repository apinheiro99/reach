// The effective project policy the Server sends to a Client. It is Server-owned data, never local configuration:
// the Client only checks that its physical root is an existing directory, then enforces it.
import { LoggingSettings } from "../logging/logging.ts";
import { ClientRuntime } from "../runtime-settings.ts";
import { z } from "zod";
import { ProjectId, WirePath } from "./ids.ts";

/** An explicit absolute host path in POSIX (/x), drive (C:\\x, C:/x) or UNC (\\\\host\\share) form; never cwd-relative.
 * Lexical only: the Client canonicalises it on its own host. */
export const AbsoluteHostPath = WirePath.regex(/^(\/|[A-Za-z]:[\\/]|\\\\)/, "must be an absolute host path");

const limit = z.int().min(1);
const globs = z.array(z.string().min(1).max(512)).max(200);

/** Overrides for the shared FsLimits bounds; any bound left out keeps the shared default. */
export const EffectiveLimits = z.strictObject({
  maxFileBytes: limit,
  maxImageBytes: limit,
  maxReadLines: limit,
  maxReadChars: limit,
  maxSearchResults: limit,
  maxDirEntries: limit,
  maxScanEntries: limit,
  maxPatterns: limit,
  maxPatternLength: limit,
  maxSearchFiles: limit,
  maxSearchBytes: limit,
  maxLineChars: limit,
  maxMatchesPerFile: limit,
  maxImageWidth: limit,
  maxImageHeight: limit,
  maxImagePixels: limit,
  maxWriteFileBytes: limit,
  maxPdfPages: limit,
  trashRetentionDays: limit,
}).partial();

/**
 * What a project grants (ADR-0006). Read, Write and Execute are always explicit. Privileged Execute (a command as root/SYSTEM through the
 * installer-owned broker) is independent of Execute and absent means false, so every record written before it existed denies it.
 */
export const ProjectCapabilities = z.strictObject({ read: z.boolean(), write: z.boolean(), execute: z.boolean(), privileged_execute: z.boolean().default(false) });
export type ProjectCapabilities = z.output<typeof ProjectCapabilities>;

export const EffectiveProjectPolicy = z.strictObject({
  project_id: ProjectId,
  physical_root: AbsoluteHostPath,
  capabilities: ProjectCapabilities,
  writable_globs: globs.optional(),
  deny_globs: globs.optional(),
  /** Explicit allow rules: they open a path the inherited sensitive defaults would deny; an explicit deny and the immutable safety denies still win. */
  allow_globs: globs.optional(),
  limits: EffectiveLimits.optional(),
});
export type EffectiveProjectPolicy = z.infer<typeof EffectiveProjectPolicy>;

const LegacyMode = z.enum(["read_only", "read_write"]);

/** The one mapping of a legacy mode. It never grants Execute or Privileged Execute. */
export const capabilitiesOfMode = (mode: z.infer<typeof LegacyMode>): ProjectCapabilities => ({ read: true, write: mode === "read_write", execute: false, privileged_execute: false });

/** A record carrying only a valid legacy mode becomes canonical; anything else, both forms included, is left for the strict schema to refuse. */
function normalizeLegacyPolicy(input: unknown): unknown {
  if (typeof input !== "object" || input === null || "capabilities" in input || !("mode" in input)) return input;
  const { mode, ...rest } = input;
  const legacy = LegacyMode.safeParse(mode);
  return legacy.success ? { ...rest, capabilities: capabilitiesOfMode(legacy.data) } : input;
}

/** For stored configuration and edits only: accepts the legacy form and yields the canonical policy. The wire takes EffectiveProjectPolicy. */
export const ProjectPolicyInput = z.preprocess(normalizeLegacyPolicy, EffectiveProjectPolicy);

/** Most project policies one snapshot may carry. */
export const POLICY_SYNC_MAX_PROJECTS = 200;

/** Server -> Client: the complete set of effective project policies. A full snapshot, so a removed project simply disappears. */
export const PolicySync = z.strictObject({ kind: z.literal("policy_sync"), policies: z.array(EffectiveProjectPolicy).max(POLICY_SYNC_MAX_PROJECTS), runtime: ClientRuntime.optional(), logging: LoggingSettings.optional() });
export type PolicySync = z.infer<typeof PolicySync>;
