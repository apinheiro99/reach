// The Server's runtime configuration: one strict JSON document turned into one in-memory snapshot. A reload builds a
// complete candidate first and swaps it in only when everything validated, so an invalid file never replaces the last
// good configuration. The file format is an implementation detail. Each Client is stored with its Ed25519 PUBLIC key
// only; the private key never reaches the Server. Physical roots belong to the remote Client host and are never checked against this machine's filesystem.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileDurable } from "@reach-mcp/shared/durable-file";
import { hashCredential } from "./auth.ts";
import { publicKeyFingerprint } from "@reach-mcp/shared/identity";
import { DEFAULT_LOGGING, LOG_LEVELS, LoggingSettings } from "@reach-mcp/shared/logging";
export { DEFAULT_LOGGING, LoggingSettings };
import { RUNTIME_DEFAULTS, RuntimeSettings } from "@reach-mcp/shared/runtime-settings";
import { ClientId, EffectiveProjectPolicy, MachineUuid, POLICY_SYNC_MAX_PROJECTS, ProjectPolicyInput, PublicKey } from "@reach-mcp/shared/wire";
import { parseTrustedSources } from "./trusted-network.ts";

const ClientDisplayNameUpdate = z.strictObject({ display_name: z.string() });

/** The one accepted rename body, exactly `{ display_name: string }`; the length rules belong to the configuration schema. */
export function parseClientDisplayNameUpdate(input: unknown): string {
  const parsed = ClientDisplayNameUpdate.safeParse(input);
  if (!parsed.success) throw new ConfigError(["body must be exactly { display_name: string }"]);
  return parsed.data.display_name;
}

const ClientAutoUpdateUpdate = z.strictObject({ auto_update: z.boolean() });

/** The one accepted Auto Update policy body, exactly `{ auto_update: boolean }`. */
export function parseClientAutoUpdateUpdate(input: unknown): boolean {
  const parsed = ClientAutoUpdateUpdate.safeParse(input);
  if (!parsed.success) throw new ConfigError(["body must be exactly { auto_update: boolean }"]);
  return parsed.data.auto_update;
}

/** SHA-256 of a credential, lowercase hex. */
const Digest = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters");

const ClientEntry = z.strictObject({
  client_id: ClientId,
  display_name: z.string().min(1).max(100).optional(),
  enabled: z.boolean(),
  /** True from the Client's first valid registration until a human enables or disables it; Pending = enrolled key, never decided. */
  pending: z.literal(true).optional(),
  /** The Client's Ed25519 public key (base64url). Required while the Client is enabled; the private key is never here. */
  public_key: PublicKey.optional(),
  /** A replacement key staged by a Rotate Key: valid next to public_key until the Client proves it, then it becomes public_key. */
  next_public_key: PublicKey.optional(),
  /** The non-secret Machine UUID of this Client's OS machine, bound once by an authenticated Client. Server-owned: correlation only, never edited by a human and never authentication. */
  machine_uuid: MachineUuid.optional(),
  /** Per-Client opt-in: ON lets the Server trigger the one canonical update automatically; OFF is manual only. A new registration is ON; a stored record without the field (written before it existed) is OFF. */
  auto_update: z.boolean().default(false),
  projects: z.array(ProjectPolicyInput).max(POLICY_SYNC_MAX_PROJECTS),
});

/** An edit may change any one logging field; the others keep their current value (the level has a schema default, so it is spelled out). */
const LoggingEdit = LoggingSettings.omit({ level: true }).partial().extend({ level: z.enum(LOG_LEVELS).optional() });

/** One reverse-proxy peer the Server may trust for forwarded public-origin headers. */
const TrustedProxyEntry = z.string().trim().min(1).superRefine((value, ctx) => {
  try { parseTrustedSources(value); } catch { ctx.addIssue({ code: "custom", message: "must be an IP address or CIDR" }); }
});
const TrustedProxies = z.array(TrustedProxyEntry).max(64).default([]);

/** The settings after an edit: untouched when the edit says nothing, else the named fields over the current (or default) values. */
const editedLogging = (current: LoggingSettings | undefined, edit: z.infer<typeof LoggingEdit> | undefined) => (edit === undefined ? current : { ...(current ?? DEFAULT_LOGGING), ...edit });

export const ServerConfig = z
  .strictObject({
    /** SHA-256 of the bearer token ChatGPT presents to /mcp. */
    mcp_bearer_sha256: Digest,
    clients: z.array(ClientEntry).max(500),
    logging: LoggingSettings.default(DEFAULT_LOGGING),
    /** The one global logging policy of every Client, pushed with the policy snapshot; independent of the Server's own. */
    client_logging: LoggingSettings.default(DEFAULT_LOGGING),
    /** Every mutable runtime knob; the canonical defaults and bounds live in shared/runtime-settings.ts. */
    runtime: RuntimeSettings.default(RUNTIME_DEFAULTS),
    /** Direct socket peers allowed to supply X-Forwarded-Host/Proto for the public service origin. Empty means disabled. */
    trusted_proxies: TrustedProxies,
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    const keys = new Set<string>();
    const machines = new Set<string>();
    config.clients.forEach((client, c) => {
      if (seen.has(client.client_id)) ctx.addIssue({ code: "custom", path: ["clients", c, "client_id"], message: "duplicate client_id" });
      seen.add(client.client_id);
      if (client.pending && (client.enabled || !client.public_key)) ctx.addIssue({ code: "custom", path: ["clients", c, "pending"], message: "a pending client is not enabled and has a public key" });
      if (client.enabled && !client.public_key) ctx.addIssue({ code: "custom", path: ["clients", c, "public_key"], message: "an enabled client needs a public key" });
      if (client.public_key && keys.has(client.public_key)) ctx.addIssue({ code: "custom", path: ["clients", c, "public_key"], message: "duplicate public key" });
      if (client.public_key) keys.add(client.public_key);
      if (client.machine_uuid && machines.has(client.machine_uuid)) ctx.addIssue({ code: "custom", path: ["clients", c, "machine_uuid"], message: "duplicate machine_uuid" });
      if (client.machine_uuid) machines.add(client.machine_uuid);
      if (client.next_public_key && (!client.public_key || keys.has(client.next_public_key))) ctx.addIssue({ code: "custom", path: ["clients", c, "next_public_key"], message: "a staged key needs a distinct current key" });
      if (client.next_public_key) keys.add(client.next_public_key);
      const projects = new Set<string>();
      client.projects.forEach((project, p) => {
        if (projects.has(project.project_id)) ctx.addIssue({ code: "custom", path: ["clients", c, "projects", p, "project_id"], message: "duplicate project_id within a client" });
        projects.add(project.project_id);
        // One effective explicit rule per glob: the same glob allowed and denied would otherwise depend on evaluation order.
        const denied = new Set(project.deny_globs ?? []);
        (project.allow_globs ?? []).forEach((glob, g) => {
          if (denied.has(glob)) ctx.addIssue({ code: "custom", path: ["clients", c, "projects", p, "allow_globs", g], message: "conflicting explicit rules: the same glob is allowed and denied" });
        });
      });
    });
  });
export type ServerConfig = z.infer<typeof ServerConfig>;

/** What a human edits through the admin UI: the Clients without public keys, and a plaintext MCP bearer only when it changes. */
const AdminEdit = z.strictObject({
  mcp_bearer: z.string().min(16).max(256).regex(/^\S+$/, "must not contain whitespace").optional(),
  logging: LoggingEdit.optional(),
  client_logging: LoggingEdit.optional(),
  runtime: RuntimeSettings.optional(),
  trusted_proxies: TrustedProxies.optional(),
  clients: z.array(ClientEntry.omit({ public_key: true, next_public_key: true, pending: true, machine_uuid: true }).extend({
    /** Omitted = keep the stored value: an edit never carries the persisted default. */
    auto_update: z.boolean().optional(),
  })).max(500),
});
/** The shape of editableView(): Clients with their policies and an enrollment flag, never the key. Strict, for readers of stored copies. */
export const EditableView = z.strictObject({
  configured: z.boolean(),
  logging: LoggingSettings,
  client_logging: LoggingSettings.default(DEFAULT_LOGGING),
  runtime: RuntimeSettings.default(RUNTIME_DEFAULTS),
  trusted_proxies: TrustedProxies,
  clients: z.array(ClientEntry.omit({ public_key: true, next_public_key: true, machine_uuid: true }).extend({ has_public_key: z.boolean() })).max(500),
});
export type EditableView = z.infer<typeof EditableView>;

/** What an AI proposal may carry: the human edit without any secret field. */
export const ProposedEdit = AdminEdit.omit({ mcp_bearer: true, logging: true, client_logging: true, runtime: true, trusted_proxies: true });
export type ProposedEdit = z.infer<typeof ProposedEdit>;

/** What a caller may read of one Client: never its key. */
/** The friendly name for a new Client: the hostname as given, then `-1`, `-2`, ... until it is free. Never identity. */
export function uniqueDisplayName(base: string, taken: readonly (string | undefined)[]): string {
  let name = base;
  for (let n = 1; taken.includes(name); n += 1) name = `${base.slice(0, 100 - `-${n}`.length)}-${n}`;
  return name;
}

export type PublicClient = { client_id: string; display_name?: string; enabled: boolean; auto_update: boolean; projects: EffectiveProjectPolicy[] };
/** The one status of a Client: Pending (enrolled, never decided), Enabled or Disabled (a human decision). */
export type ClientStatus = "pending" | "enabled" | "disabled";
/** What the admin Clients screen reads of one Client: identity and authorization, never the key itself. */
export type ClientSummary = { client_id: string; display_name?: string; machine_uuid?: string; status: ClientStatus; fingerprint: string | null; projects: number; auto_update: boolean };
/** What admission needs: whether the id is registered, its authorization status and its stored public key, whatever the status. */
export type ClientAdmission = { status: ClientStatus; publicKey: string | null; nextPublicKey: string | null; machineUuid: string | null } | null;
/** The editable view of one Client: whether it is enrolled (has a public key), never the key itself. */
export type EditableClient = PublicClient & { has_public_key: boolean };

/** Problems name a path and a rule, never a value from the file. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: string[]) {
    super(`invalid server config: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

const omitPending = (client: ServerConfig["clients"][number]): ServerConfig["clients"][number] => {
  const copy = { ...client };
  delete copy.pending;
  return copy;
};
const statusOf = (client: ServerConfig["clients"][number]): ClientStatus => (client.enabled ? "enabled" : client.pending ? "pending" : "disabled");

const problemsOf = (error: z.ZodError): string[] => error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
/** Config revision token: 128 random bits, its own primitive (randomUUID stays the request-id generator in connections.ts). */
const newRevision = (): string => randomBytes(16).toString("hex");

function parseConfig(text: string): ServerConfig {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ConfigError(["not valid JSON"]);
  }
  const parsed = ServerConfig.safeParse(json);
  if (parsed.success) return parsed.data;
  throw new ConfigError(problemsOf(parsed.error));
}

/** A whole-snapshot edit based on a configuration revision that is no longer current: refused before anything changes. */
export class StaleRevisionError extends Error {
  constructor() {
    super("the configuration changed since it was read");
  }
}

export class ServerConfigStore {
  #active: ServerConfig | null = null;
  /** Opaque equality token of the active snapshot, renewed on every load and every successful write; callers only compare it. */
  #revision: string = newRevision();
  readonly #path: string;

  constructor(configPath: string) {
    this.#path = configPath;
  }

  /** First load: there is no last good snapshot, so a failure throws and leaves nothing active. */
  loadInitial(): void {
    this.#setActive(this.#candidate());
  }

  /** Replaces the whole snapshot or throws and keeps the current one untouched. */
  reload(): void {
    this.#setActive(this.#candidate());
  }

  /**
   * The one write path: validates a complete candidate with the schema, persists it atomically (temporary file, fsync,
   * rename) and only then makes it the active snapshot. On any failure the file and the active snapshot are untouched.
   */
  activateCandidate(input: unknown): void {
    const parsed = ServerConfig.safeParse(input);
    if (!parsed.success) throw new ConfigError(problemsOf(parsed.error));
    this.#persist(parsed.data);
    this.#setActive(parsed.data);
  }

  /** The revision of the active snapshot, for a caller that will later submit a whole-snapshot edit based on it. */
  revision(): string {
    return this.#revision;
  }

  /** A human whole-snapshot edit made from `baseRevision`: applied only when nothing changed since, otherwise StaleRevisionError and no change. */
  applyEditIfCurrent(baseRevision: unknown, input: unknown): void {
    if (baseRevision !== this.#revision) throw new StaleRevisionError();
    this.applyEdit(input);
  }

  /** A human edit of the Clients and, optionally, a new MCP bearer: stored public keys are carried over by client_id. */
  applyEdit(input: unknown): void {
    const parsed = AdminEdit.safeParse(input);
    if (!parsed.success) throw new ConfigError(problemsOf(parsed.error));
    const mcp = parsed.data.mcp_bearer ? hashCredential(parsed.data.mcp_bearer) : this.#active?.mcp_bearer_sha256;
    if (!mcp) throw new ConfigError(["mcp_bearer: required for the first configuration"]);
    this.activateCandidate(this.#editCandidate(parsed.data.clients, mcp, { logging: editedLogging(this.#active?.logging, parsed.data.logging), client_logging: editedLogging(this.#active?.client_logging, parsed.data.client_logging) }, parsed.data.runtime ?? this.#active?.runtime, parsed.data.trusted_proxies ?? this.#active?.trusted_proxies));
  }

  /** Dry run of an AI proposal against the active configuration: the normalized secret-free edit, or ConfigError. Nothing changes. */
  validateEdit(input: unknown): ProposedEdit {
    const parsed = ProposedEdit.safeParse(input);
    if (!parsed.success) throw new ConfigError(problemsOf(parsed.error));
    const candidate = ServerConfig.safeParse(this.#editCandidate(parsed.data.clients, this.#requireActive().mcp_bearer_sha256, this.#requireActive(), this.#requireActive().runtime, this.#requireActive().trusted_proxies));
    if (!candidate.success) throw new ConfigError(problemsOf(candidate.error));
    return parsed.data;
  }

  /** Registers a previously unknown Client as Pending with its public key, one atomic write; no project and no access until a human enables it. */
  registerPendingClient(clientId: string, publicKey: string, displayName?: string, machineUuid?: string): void {
    const active = this.#requireActive();
    if (active.clients.some((c) => c.client_id === clientId)) throw new ConfigError(["client_id: already registered"]);
    if (machineUuid && active.clients.some((c) => c.machine_uuid === machineUuid)) throw new ConfigError(["machine_uuid: already registered"]);
    const name = displayName && uniqueDisplayName(displayName, active.clients.map((c) => c.display_name));
    this.activateCandidate({ ...active, clients: [...active.clients, { client_id: clientId, ...(name ? { display_name: name } : {}), enabled: false, pending: true, auto_update: true, public_key: publicKey, ...(machineUuid ? { machine_uuid: machineUuid } : {}), projects: [] }] });
  }

  /** The human decision to authorize (true) or refuse (false) a registered Client; its identity, key and projects are kept either way. */
  setClientEnabled(clientId: string, enabled: boolean): void {
    this.#changeClient(clientId, (client) => ({ ...omitPending(client), enabled }));
  }

  /** The human decision to remove a Client for good: its record (key, status, projects) leaves the config, and a later hello from it is an unknown Client. */
  retireClient(clientId: string): void {
    this.#requireRegistered(clientId);
    const active = this.#requireActive();
    this.activateCandidate({ ...active, clients: active.clients.filter((c) => c.client_id !== clientId) });
  }

  /** Binds the Machine UUID of the machine an authenticated Client runs on to its record, once. It never changes a key or a status. */
  bindMachineUuid(clientId: string, machineUuid: string): void {
    this.#changeClient(clientId, (client) => ({ ...client, machine_uuid: machineUuid }));
  }

  /** Durably stages the replacement key a Client generated itself; the current key keeps authenticating next to it. One staged key per Client. */
  stageClientPublicKey(clientId: string, publicKey: string): void {
    this.#changeClient(clientId, (client) => ({ ...client, next_public_key: publicKey }));
  }

  /** The Client proved its staged key: it becomes the key and the old one stops authenticating. */
  promoteClientPublicKey(clientId: string): void {
    this.#changeClient(clientId, ({ next_public_key, ...client }) => ({ ...client, ...(next_public_key ? { public_key: next_public_key } : {}) }));
  }

  /** The human-readable label of a Client; `client_id`, keys, status and projects stay as they are. Blank or over-long names are refused by the schema. */
  setClientDisplayName(clientId: string, displayName: string): void {
    this.#changeClient(clientId, (client) => ({ ...client, display_name: displayName.trim() }));
  }

  /** The Auto Update policy of one Client; every other field of the Client is kept. */
  setClientAutoUpdate(clientId: string, autoUpdate: boolean): void {
    this.#changeClient(clientId, (client) => ({ ...client, auto_update: autoUpdate }));
  }

  /** Every Client as the Clients screen shows it: status and fingerprint, never the key. */
  clientSummaries(): ClientSummary[] {
    return this.#requireActive().clients.map((c) => ({ client_id: c.client_id, ...(c.display_name ? { display_name: c.display_name } : {}), ...(c.machine_uuid ? { machine_uuid: c.machine_uuid } : {}), status: statusOf(c), fingerprint: c.public_key ? publicKeyFingerprint(c.public_key) : null, projects: c.projects.length, auto_update: c.auto_update }));
  }

  /** What the admin UI edits: every Client with its policies, never a digest. Empty while no configuration is active. */
  editableView(): EditableView {
    if (!this.#active) return { configured: false, logging: { ...DEFAULT_LOGGING }, client_logging: { ...DEFAULT_LOGGING }, runtime: { ...RUNTIME_DEFAULTS }, trusted_proxies: [], clients: [] };
    return structuredClone({ configured: true, logging: this.#active.logging, client_logging: this.#active.client_logging, runtime: this.#active.runtime, trusted_proxies: this.#active.trusted_proxies, clients: this.#active.clients.map(({ public_key, ...client }) => { delete client.next_public_key; delete client.machine_uuid; return { ...client, has_public_key: public_key !== undefined }; }) });
  }

  /** The log size and retention in force; the defaults while no configuration is active. */
  /** The current runtime knobs, read by every consumer at the moment it needs them; the canonical defaults before a config is active. */
  runtimeSettings(): RuntimeSettings {
    return this.#active ? { ...this.#active.runtime } : { ...RUNTIME_DEFAULTS };
  }

  loggingSettings(): LoggingSettings {
    return this.#active ? { ...this.#active.logging } : { ...DEFAULT_LOGGING };
  }

  clientLoggingSettings(): LoggingSettings {
    return this.#active ? { ...this.#active.client_logging } : { ...DEFAULT_LOGGING };
  }

  /** Reverse-proxy trust is off by default; these are direct socket peers only. */
  trustedProxies(): string[] {
    return this.#active ? [...this.#active.trusted_proxies] : [];
  }

  /** Whether this direct socket peer is explicitly trusted as a reverse proxy. */
  isTrustedProxy(address: string | undefined): boolean {
    return parseTrustedSources(this.trustedProxies().join(","))(address);
  }

  isActive(): boolean {
    return this.#active !== null;
  }

  /** A copy of the active configuration without public keys. */
  snapshot(): { clients: PublicClient[] } {
    const clients = this.#requireActive().clients.map(({ client_id, display_name, enabled, auto_update, projects }) => ({ client_id, display_name, enabled, auto_update, projects }));
    return structuredClone({ clients });
  }

  /** The full policy list for an enabled Client, ready for a policy_sync frame; null for an unknown or disabled one. */
  effectivePoliciesFor(clientId: string): EffectiveProjectPolicy[] | null {
    const client = this.#enabledClient(clientId);
    return client ? structuredClone(client.projects) : null;
  }

  /** The digest the MCP endpoint's bearer token must match. */
  mcpBearerDigest(): string {
    return this.#requireActive().mcp_bearer_sha256;
  }

  /** Admission facts for a client_id: null when unregistered. The key is returned in every status; only an Enabled Client is authorized. */
  admissionOf(clientId: string): ClientAdmission {
    const client = this.#requireActive().clients.find((c) => c.client_id === clientId);
    return client ? { status: statusOf(client), publicKey: client.public_key ?? null, nextPublicKey: client.next_public_key ?? null, machineUuid: client.machine_uuid ?? null } : null;
  }

  #editCandidate(clients: ProposedEdit["clients"], mcp_bearer_sha256: string, logs: { logging?: LoggingSettings | undefined; client_logging?: LoggingSettings | undefined } | undefined, runtime: RuntimeSettings | undefined, trusted_proxies: string[] | undefined) {
    const keys = new Map((this.#active?.clients ?? []).map((c) => [c.client_id, { public_key: c.public_key, next_public_key: c.next_public_key, machine_uuid: c.machine_uuid }]));
    const pending = new Set((this.#active?.clients ?? []).filter((c) => c.pending).map((c) => c.client_id));
    const autoUpdate = new Map((this.#active?.clients ?? []).map((c) => [c.client_id, c.auto_update]));
    return { mcp_bearer_sha256, logging: logs?.logging, client_logging: logs?.client_logging, runtime, trusted_proxies, clients: clients.map((c) => ({ ...c, auto_update: c.auto_update ?? autoUpdate.get(c.client_id), ...keys.get(c.client_id), ...(pending.has(c.client_id) && !c.enabled ? { pending: true } : {}) })) };
  }

  #changeClient(clientId: string, change: (client: ServerConfig["clients"][number]) => ServerConfig["clients"][number]): void {
    this.#requireRegistered(clientId);
    const active = this.#requireActive();
    this.activateCandidate({ ...active, clients: active.clients.map((c) => (c.client_id === clientId ? change(c) : c)) });
  }

  #setActive(config: ServerConfig): void {
    this.#active = config;
    this.#revision = newRevision();
  }

  #requireRegistered(clientId: string): void {
    if (!this.#requireActive().clients.some((c) => c.client_id === clientId)) throw new ConfigError(["client_id: not registered"]);
  }

  #persist(config: ServerConfig): void {
    try {
      writeFileDurable(this.#path, `${JSON.stringify(config, null, 2)}\n`);
    } catch {
      throw new ConfigError(["could not persist the configuration"]);
    }
  }

  #enabledClient(clientId: string) {
    const client = this.#requireActive().clients.find((c) => c.client_id === clientId);
    return client?.enabled ? client : undefined;
  }

  #requireActive(): ServerConfig {
    if (!this.#active) throw new ConfigError(["no configuration is active"]);
    return this.#active;
  }

  #candidate(): ServerConfig {
    let text: string;
    try {
      text = readFileSync(this.#path, "utf8");
    } catch {
      throw new ConfigError(["config file is missing or unreadable"]);
    }
    return parseConfig(text);
  }
}
