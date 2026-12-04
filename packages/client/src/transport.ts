// The Client's outbound connection lifecycle. The Client always dials out; the Server alone decides admission,
// build compatibility and one-active-identity, so a rejection is only ever obeyed, never second-guessed or worked around.
// Liveness uses ws ping/pong control frames. The Server opens every connection with a fresh challenge; the Client answers with ONLY its own
// nonce, verifies the Server's signed proof against the pinned key, and only then sends its hello (public key and Ed25519 signature over both nonces).
// Nothing built here (state, error, log) ever holds the private key.
import { NO_LOGGER, type Level, type Logger, type LoggingSettings } from "@reach-mcp/shared/logging";
import { followTrustRotations, newNonce, verifyServerAuth } from "@reach-mcp/shared/identity";
import { RUNTIME_DEFAULTS, type ClientRuntime } from "@reach-mcp/shared/runtime-settings";
import WebSocket from "ws";
import type { RawData } from "ws";
import { ClientAuthBegin, ClientHello, HandshakeReply, PROTOCOL_VERSION, parseWire, PostWelcomeMessage, type ClientPolicyResult, type PolicySync, type RequestEnvelope, type ResponseEnvelope, type ServerProof, type UpdateApplyResult, type WireError } from "@reach-mcp/shared/wire";
import type { Bootstrap } from "./bootstrap.ts";
import type { LogOutbox } from "./client-log.ts";
import { PolicyRefused } from "./dispatcher.ts";
import { suggestClientDisplayName } from "./display-name.ts";
import { UpdateError } from "./updater.ts";
import { realSchedule, type Schedule } from "@reach-mcp/shared/timers";

export type TransportState = "stopped" | "connecting" | "handshaking" | "connected" | "backoff" | "terminal_error";

/** Admission outcomes that need an operator or configuration change: retrying cannot help and must not displace anyone. A Pending or Disabled Client is not here: it keeps the ordinary backoff and connects soon after a human enables it. */
const TERMINAL_REJECTS: ReadonlySet<string> = new Set(["AUTH_FAILED", "DUPLICATE_CLIENT", "INCOMPATIBLE_BUILD"]);

/** What the transport hands admitted traffic to; the dispatcher implements it. */
export type FrameHandler = {
  /** Throws when the snapshot is refused (PolicyRefused names the reason); the previous snapshot must then stay active. */
  applyPolicy(frame: PolicySync): void;
  /** Resolves with exactly one response for the request. */
  handle(request: RequestEnvelope): Promise<ResponseEnvelope>;
};

/** The explicit update the Server asked for: reports its states as it goes and throws UpdateError (a closed reason) when it cannot go on. Without one, the Client does not say it can update and an update frame fails closed. */
export type UpdateRunner = (updateId: string, report: (state: "staging" | "restarting") => void) => Promise<void>;

export type TransportOptions = {
  /** Receives policy snapshots and requests after the welcome; without one, any such frame fails closed. */
  handler?: FrameHandler;
  /** Makes this Client update-capable: the hello says so, and the Server's update command runs it. */
  updater?: UpdateRunner;
  /** Reads the latest terminal apply result the privileged wrapper left; reported after every welcome, and never produced by the Client itself. */
  receipt?: () => UpdateApplyResult | null;
  /** Opaque build identifier of this Client, sent as-is in the hello. */
  build: string;
  /** The wire protocol version the hello declares; default the shared PROTOCOL_VERSION. Only fixtures that stand in for another peer set it (null: a pre-protocol hello). */
  protocolVersion?: number | null;
  /** Called once when the Server's admission answer is terminal (see TERMINAL_REJECTS), so the process owner can surface it; never for transient loss. */
  onTerminal?: (error: WireError) => void;
  /** Called when the Server key was pinned for the first time (a Client from before pinning) or moved by a verified rotation, so the process owner can log it. */
  onPin?: (event: "first" | "rotated") => void;
  /** Receives the Server's Client logging policy whenever a policy snapshot carries one. */
  onLogging?: (settings: LoggingSettings) => void;
  /** Lifecycle events only: never a frame, a request, a key or a path's contents. */
  logger?: Logger;
  /** Local log lines to forward, only to a Server whose policy snapshot carries a Client logging policy (an older one would drop the connection). */
  outbox?: LogOutbox;
  /** Delays in ms; `jitter` is the fraction (0..1) a delay may shrink or grow. */
  backoff?: { initialMs: number; maxMs: number; jitter: number };
  /** Ping every `intervalMs`; the connection is stale when nothing came back for `staleMs`. */
  heartbeat?: { intervalMs: number; staleMs: number };
  /** Longest a connected socket may stay without a welcome or reject; pongs never extend it. */
  handshakeTimeoutMs?: number;
  /** Test seams: all default to the real clock, real timers, Math.random and a real ws socket. */
  now?: () => number;
  schedule?: Schedule;
  random?: () => number;
  createSocket?: (url: string) => WebSocket;
};

// Until the Server's welcome pushes its live values, the Client runs on the canonical defaults (the one owner: shared runtime-settings).
const DEFAULT_BACKOFF = { initialMs: RUNTIME_DEFAULTS.reconnect_initial_ms, maxMs: RUNTIME_DEFAULTS.reconnect_max_ms, jitter: RUNTIME_DEFAULTS.reconnect_jitter };
const DEFAULT_HEARTBEAT = { intervalMs: RUNTIME_DEFAULTS.heartbeat_interval_ms, staleMs: RUNTIME_DEFAULTS.stale_ms };
const DEFAULT_HANDSHAKE_TIMEOUT_MS = RUNTIME_DEFAULTS.handshake_timeout_ms;

const positive = (value: number): boolean => Number.isFinite(value) && value > 0;

/** Refuses timing values that would schedule pathological timers. */
function validateTiming(backoff: { initialMs: number; maxMs: number; jitter: number }, heartbeat: { intervalMs: number; staleMs: number }, handshakeMs: number): void {
  const ok = positive(backoff.initialMs) && positive(backoff.maxMs) && backoff.maxMs >= backoff.initialMs && backoff.jitter >= 0 && backoff.jitter <= 1 && positive(heartbeat.intervalMs) && positive(heartbeat.staleMs) && positive(handshakeMs);
  if (!ok) throw new RangeError("invalid transport timing options");
}

const connectionLost: WireError = { code: "INTERNAL", message: "connection lost" };

export class ClientTransport {
  #state: TransportState = "stopped";
  #lastError: WireError | null = null;
  #lastHealthyAt: number | null = null;
  #attempts = 0;
  /** The handshake phases of this connection, in order: `auth_begin` sent (nonce only), then the hello sent (only after the Server proof verified). */
  #begun = false;
  #answered = false;
  /** This connection's own fresh nonce and the Server's challenge: the Server proof must be signed over both. */
  #nonces: { client: string; server: string } | null = null;
  /** The candidate identity of the one rotation in flight; dropped on every reconnect. */
  #rotation: { id: string; commit: () => void } | null = null;
  #socket: WebSocket | null = null;
  /** The socket that refused a policy snapshot and is only waiting for that outcome to be written: nothing more is read from it. */
  #refusedSocket: WebSocket | null = null;
  #cancelRetry: (() => void) | null = null;
  #cancelHeartbeat: (() => void) | null = null;
  #cancelHandshake: (() => void) | null = null;
  readonly #bootstrap: Bootstrap;
  readonly #build: string;
  readonly #protocolVersion: number | null;
  #backoff: { initialMs: number; maxMs: number; jitter: number };
  #heartbeat: { intervalMs: number; staleMs: number };
  readonly #handshakeTimeoutMs: number;
  readonly #handler: FrameHandler | undefined;
  readonly #updater: UpdateRunner | undefined;
  readonly #receipt: (() => UpdateApplyResult | null) | undefined;
  /** The update_id of the one physical updater running, kept across reconnects because that updater keeps running; null when none. */
  #updating: string | null = null;
  readonly #onTerminal: ((error: WireError) => void) | undefined;
  readonly #onPin: ((event: "first" | "rotated") => void) | undefined;
  readonly #onLogging: ((settings: LoggingSettings) => void) | undefined;
  readonly #logger: Logger;
  readonly #outbox: LogOutbox | undefined;
  /** The socket whose Server takes log lines. */
  #logSocket: WebSocket | null = null;
  readonly #now: () => number;
  readonly #schedule: Schedule;
  readonly #random: () => number;
  readonly #createSocket: (url: string) => WebSocket;

  constructor(bootstrap: Bootstrap, options: TransportOptions) {
    this.#bootstrap = bootstrap;
    this.#build = options.build;
    this.#protocolVersion = options.protocolVersion === undefined ? PROTOCOL_VERSION : options.protocolVersion;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#heartbeat = options.heartbeat ?? DEFAULT_HEARTBEAT;
    this.#handler = options.handler;
    this.#updater = options.updater;
    this.#receipt = options.receipt;
    this.#onTerminal = options.onTerminal;
    this.#onPin = options.onPin;
    this.#onLogging = options.onLogging;
    this.#logger = options.logger ?? NO_LOGGER;
    this.#outbox = options.outbox;
    if (this.#outbox) this.#outbox.onLine = () => this.#forwardLogs();
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    validateTiming(this.#backoff, this.#heartbeat, this.#handshakeTimeoutMs);
    this.#now = options.now ?? Date.now;
    this.#schedule = options.schedule ?? realSchedule;
    this.#random = options.random ?? Math.random;
    this.#createSocket = options.createSocket ?? ((url) => new WebSocket(url, { perMessageDeflate: false }));
  }

  /** Safe observable state: no key material and no socket internals. */
  snapshot(): { state: TransportState; lastError: WireError | null; lastHealthyAt: number | null; attempts: number } {
    return { state: this.#state, lastError: this.#lastError, lastHealthyAt: this.#lastHealthyAt, attempts: this.#attempts };
  }

  /** Starts the lifecycle; a second call while running, backing off or terminal creates nothing. */
  start(): void {
    if (this.#state !== "stopped") return;
    this.#connect();
  }

  stop(): void {
    this.#cancelRetry?.();
    this.#cancelRetry = null;
    this.#stopHeartbeat();
    this.#stopHandshake();
    const socket = this.#socket;
    this.#socket = null;
    this.#state = "stopped";
    socket?.terminate();
  }

  #connect(): void {
    this.#state = "connecting";
    this.#begun = false;
    this.#answered = false;
    this.#nonces = null;
    this.#rotation = null;
    this.#logSocket = null;
    this.#outbox?.reset();
    this.#log("DEBUG", `connecting attempt=${this.#attempts + 1}`);
    const socket = this.#createSocket(this.#bootstrap.endpoint);
    this.#socket = socket;
    socket.on("open", () => this.#onOpen(socket));
    socket.on("message", (data, isBinary) => this.#onMessage(socket, data, isBinary));
    socket.on("pong", () => this.#onPong(socket));
    socket.on("close", () => this.#onDown(socket));
    socket.on("error", () => undefined); // the close event follows and drives the lifecycle; the error text is never kept
  }

  #onOpen(socket: WebSocket): void {
    if (socket !== this.#socket) return;
    this.#state = "handshaking";
    this.#lastHealthyAt = this.#now();
    this.#armHeartbeat(socket);
    this.#cancelHandshake = this.#schedule(() => {
      this.#cancelHandshake = null;
      if (socket !== this.#socket || this.#state !== "handshaking") return;
      this.#lastError = { code: "INTERNAL", message: "handshake timed out" };
      socket.terminate();
    }, this.#handshakeTimeoutMs);
  }

  #onMessage(socket: WebSocket, data: RawData, isBinary: boolean): void {
    if (socket !== this.#socket || socket === this.#refusedSocket) return;
    let frame: unknown;
    try {
      if (isBinary) throw new Error("binary");
      frame = JSON.parse(data.toString());
    } catch {
      return this.#failClosed(socket, "malformed frame");
    }
    if (this.#state === "connected") return this.#onAdmittedFrame(socket, frame);
    if (this.#state !== "handshaking") return;
    const reply = parseWire(HandshakeReply, frame);
    if (!reply.ok) return this.#failClosed(socket, "invalid handshake reply");
    if (reply.data.kind === "challenge") return this.#answerChallenge(socket, reply.data.nonce);
    if (reply.data.kind === "server_auth") return this.#onServerAuth(socket, reply.data.proof);
    // Nothing is admitted or refused for real before the hello was answered, and the hello is only sent after the Server proved itself.
    if (!this.#answered) return this.#failClosed(socket, "reply before the handshake completed");
    // Nothing the Server says after the challenge is believed before its proof verifies against the pinned key (ADR-0005).
    if (!this.#serverAuthenticated(reply.data.kind === "welcome" ? "welcome" : `reject:${reply.data.error.code}`, reply.data.proof)) return this.#failClosed(socket, "server authentication failed");
    this.#stopHandshake();
    if (reply.data.kind === "welcome") {
      this.#state = "connected";
      this.#attempts = 0;
      this.#lastError = null;
      this.#lastHealthyAt = this.#now();
      if (reply.data.runtime) this.#applyRuntime(socket, reply.data.runtime);
      this.#log("RUNNING", `connected server_build=${reply.data.server_build}`);
      this.#reportReceipt(socket);
      return;
    }
    this.#lastError = reply.data.error;
    this.#log(TERMINAL_REJECTS.has(reply.data.error.code) ? "ERROR" : "WARNING", `the Server refused the connection: ${reply.data.error.code}: ${reply.data.error.message}`);
    if (TERMINAL_REJECTS.has(reply.data.error.code)) {
      this.#stopHeartbeat();
      this.#state = "terminal_error";
      this.#socket = null;
      socket.terminate();
      this.#onTerminal?.(reply.data.error);
    } else {
      socket.terminate();
    }
  }

  /**
   * Verifies the Server's proof over this connection's two nonces. A pinned Client accepts the pinned key, or a key reached through a chain of rotation
   * statements signed by the pinned key with greater generations, and then moves its pin. A Client from before pinning pins the key a valid proof presents,
   * exactly once (the documented migration window); after that it is strict. A missing or invalid proof is never accepted.
   */
  #serverAuthenticated(outcome: string, proof: ServerProof | undefined): boolean {
    const nonces = this.#nonces;
    if (!proof || !nonces) return false;
    const trust = this.#bootstrap.trust();
    const accepted = trust.serverKey === null ? { key: proof.server_public_key, generation: trust.rotationGeneration } : followTrustRotations(trust.serverKey, trust.rotationGeneration, proof.server_public_key, proof.server_rotations ?? []);
    if (!accepted || !verifyServerAuth(accepted.key, outcome, nonces.client, nonces.server, proof.server_signature)) return false;
    if (accepted.key !== trust.serverKey) {
      try {
        this.#bootstrap.pinServerKey(accepted.key, accepted.generation);
      } catch {
        return false; // a pin that cannot be persisted would be forgotten at the next start
      }
      this.#onPin?.(trust.serverKey === null ? "first" : "rotated");
    }
    return true;
  }

  /** Phase 1: the connection's challenge is answered with ONLY a fresh nonce; nothing that identifies this Client leaves before the Server is authenticated. */
  #answerChallenge(socket: WebSocket, serverNonce: string): void {
    if (this.#begun) return this.#failClosed(socket, "unexpected second challenge");
    this.#begun = true;
    const clientNonce = newNonce();
    this.#nonces = { client: clientNonce, server: serverNonce };
    socket.send(JSON.stringify(ClientAuthBegin.parse({ kind: "auth_begin", client_nonce: clientNonce })));
  }

  /** Phase 2: the Server proof over both nonces verified, so the one hello (identity, public key and the signature over both nonces) may now be sent. */
  #onServerAuth(socket: WebSocket, proof: ServerProof): void {
    const nonces = this.#nonces;
    if (!this.#begun || this.#answered || !nonces) return this.#failClosed(socket, "unexpected server authentication");
    if (!this.#serverAuthenticated("auth", proof)) return this.#failClosed(socket, "server authentication failed");
    this.#answered = true;
    const display = suggestClientDisplayName();
    const suggestedName = display ? { display_name: display } : {};
    const hello = ClientHello.parse({ kind: "hello", client_id: this.#bootstrap.clientId, client_build: this.#build, public_key: this.#bootstrap.publicKey(), signature: this.#bootstrap.sign(nonces.server, nonces.client), client_nonce: nonces.client, ...suggestedName, ...(this.#bootstrap.machineUuid ? { machine_uuid: this.#bootstrap.machineUuid } : {}), ...(this.#updater ? { update_capable: true } : {}), ...(this.#protocolVersion !== null ? { protocol_version: this.#protocolVersion } : {}) });
    socket.send(JSON.stringify(hello));
  }

  /** After the welcome only a policy snapshot or a request is legal; anything else closes the socket. */
  #onAdmittedFrame(socket: WebSocket, frame: unknown): void {
    const message = this.#handler ? parseWire(PostWelcomeMessage, frame) : null;
    if (!this.#handler || !message?.ok) return this.#failClosed(socket, "unexpected frame after the handshake");
    if (message.data.kind === "rotate_key") return this.#rotateKey(socket, message.data.rotation_id);
    if (message.data.kind === "rotate_committed") return this.#commitRotation(socket, message.data.rotation_id);
    if (message.data.kind === "update") return this.#update(socket, message.data.update_id);
    if (message.data.kind === "log_ack") {
      this.#outbox?.acknowledge();
      return this.#forwardLogs();
    }
    if (message.data.kind === "policy_sync") {
      if (message.data.logging) this.#onLogging?.(message.data.logging);
      if (message.data.runtime) this.#applyRuntime(socket, message.data.runtime);
      try {
        this.#handler.applyPolicy(message.data);
      } catch (error) {
        return this.#refusePolicy(socket, error);
      }
      this.#log("INFO", `policy applied projects=${message.data.policies.length}`);
      this.#sendPolicyResult(socket, { kind: "policy_result", state: "applied" });
      if (message.data.logging) this.#logSocket = socket;
      return this.#forwardLogs();
    }
    this.#handler.handle(message.data).then(
      (response) => {
        // A late result belongs to the connection that asked; it is never replayed on a newer one.
        if (socket === this.#socket && socket !== this.#refusedSocket && this.#state === "connected") socket.send(JSON.stringify(response));
      },
      () => this.#failClosed(socket, "request handler failed"),
    );
  }

  #sendPolicyResult(socket: WebSocket, result: ClientPolicyResult, written?: () => void): void {
    socket.send(JSON.stringify(result), written);
  }

  /**
   * A snapshot that cannot be applied would leave Server and Client apart: say why, then drop the connection (the last good
   * snapshot stays active) and let the Server resend after reconnect. The socket closes once the outcome is written.
   */
  #refusePolicy(socket: WebSocket, error: unknown): void {
    this.#refusedSocket = socket;
    this.#lastError = { code: "BAD_REQUEST", message: "policy snapshot refused" };
    const refusal = error instanceof PolicyRefused ? { reason: error.code, project_id: error.projectId } : { reason: "INTERNAL" as const };
    this.#log("ERROR", `policy snapshot refused reason=${refusal.reason}`);
    this.#sendPolicyResult(socket, { kind: "policy_result", state: "refused", ...refusal }, () => socket.terminate());
  }

  /**
   * The explicit update: one at a time, states reported on the asking connection, a failure reported with its closed reason and never dropping the socket.
   * A repeat of the running update_id is ignored; a different update_id while one runs (also after a reconnect) is refused as `busy` under its own id.
   * A Client that did not say it can update treats the frame as a violation.
   */
  #update(socket: WebSocket, updateId: string): void {
    if (!this.#updater) return this.#failClosed(socket, "update not supported");
    const send = (frame: object) => socket === this.#socket && this.#state === "connected" && socket.send(JSON.stringify(frame));
    if (this.#updating === updateId) return;
    if (this.#updating !== null) {
      this.#log("WARNING", `update refused reason=busy update_id=${updateId} running=${this.#updating}`);
      return void send({ kind: "update_state", update_id: updateId, state: "failed", reason: "busy" });
    }
    this.#updating = updateId;
    this.#log("RUNNING", `update requested update_id=${updateId}`);
    this.#updater(updateId, (state) => {
      this.#log("RUNNING", `update ${state} update_id=${updateId}`);
      send({ kind: "update_state", update_id: updateId, state });
    }).then(
      () => undefined,
      (error: unknown) => {
        const reason = error instanceof UpdateError ? error.reason : "staging";
        this.#log("ERROR", `update failed reason=${reason} update_id=${updateId}`);
        send({ kind: "update_state", update_id: updateId, state: "failed", reason });
      },
    ).finally(() => {
      this.#updating = null;
    });
  }

  /** The latest terminal apply result, reported once per admitted session; the Server treats a repeat as idempotent. A missing or unreadable receipt reports nothing and is never replaced by a guess. */
  #reportReceipt(socket: WebSocket): void {
    const receipt = this.#receipt?.();
    if (!receipt) return;
    this.#log("INFO", `update receipt reported update_id=${receipt.update_id} state=${receipt.state}`);
    socket.send(JSON.stringify({ kind: "update_receipt", receipt }));
  }

  /** Rotation step 1: the Bootstrap owner generates a CANDIDATE pair; only its public key goes back. The valid key stays the identity. */
  #rotateKey(socket: WebSocket, rotationId: string): void {
    let prepared: { publicKey: string; commit: () => void };
    try {
      prepared = this.#bootstrap.prepareRotation();
    } catch {
      return this.#failClosed(socket, "key rotation failed");
    }
    this.#rotation = { id: rotationId, commit: prepared.commit };
    socket.send(JSON.stringify({ kind: "rotated", rotation_id: rotationId, public_key: prepared.publicKey }));
  }

  /** Rotation step 2: the Server has durably stored the candidate, so it may become the identity. The Server then closes and the Client reconnects with it. */
  #commitRotation(socket: WebSocket, rotationId: string): void {
    const rotation = this.#rotation;
    this.#rotation = null;
    if (!rotation || rotation.id !== rotationId) return this.#failClosed(socket, "unexpected rotation commit");
    try {
      rotation.commit();
    } catch {
      this.#failClosed(socket, "key rotation failed"); // the old key is still the identity, and the Server still accepts it
    }
  }

  #onPong(socket: WebSocket): void {
    if (socket === this.#socket) this.#lastHealthyAt = this.#now();
  }

  /** A protocol violation closes the socket and is retried like any transport failure, with a fixed non-echoing error. */
  #failClosed(socket: WebSocket, reason: string): void {
    this.#lastError = { code: "BAD_REQUEST", message: reason };
    socket.terminate();
  }

  #onDown(socket: WebSocket): void {
    if (socket !== this.#socket) return;
    this.#socket = null;
    this.#stopHeartbeat();
    this.#stopHandshake();
    if (!this.#lastError) this.#lastError = connectionLost;
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#cancelRetry) return;
    const { initialMs, maxMs, jitter } = this.#backoff;
    const base = Math.min(maxMs, initialMs * 2 ** this.#attempts);
    const delay = Math.min(maxMs, Math.max(0, Math.round(base * (1 + jitter * (this.#random() * 2 - 1)))));
    this.#attempts += 1;
    this.#log("WARNING", `disconnected: ${this.#lastError?.message ?? "connection lost"}; retry in ${delay} ms`);
    this.#state = "backoff";
    this.#cancelRetry = this.#schedule(() => {
      this.#cancelRetry = null;
      this.#connect();
    }, delay);
  }

  /** Best effort and never blocking: one batch in flight, sent only on the admitted connection that takes it. */
  #forwardLogs(): void {
    const socket = this.#logSocket;
    if (!socket || socket !== this.#socket || this.#state !== "connected" || socket.readyState !== WebSocket.OPEN) return;
    const lines = this.#outbox?.take();
    if (lines) socket.send(JSON.stringify({ kind: "log_events", lines }));
  }

  #log(level: Level, message: string): void {
    this.#logger.log(level, "transport", message);
  }

  /** Takes the Server's live timing: the next retry uses the new backoff and the heartbeat is re-armed once, never doubled. */
  #applyRuntime(socket: WebSocket, runtime: ClientRuntime): void {
    const backoff = { initialMs: runtime.reconnect_initial_ms, maxMs: runtime.reconnect_max_ms, jitter: runtime.reconnect_jitter };
    const heartbeat = { intervalMs: runtime.heartbeat_interval_ms, staleMs: runtime.stale_ms };
    validateTiming(backoff, heartbeat, this.#handshakeTimeoutMs);
    this.#backoff = backoff;
    this.#heartbeat = heartbeat;
    this.#stopHeartbeat();
    this.#armHeartbeat(socket);
  }

  #armHeartbeat(socket: WebSocket): void {
    this.#cancelHeartbeat = this.#schedule(() => {
      if (socket !== this.#socket) return;
      const silent = this.#now() - (this.#lastHealthyAt ?? 0);
      if (silent >= this.#heartbeat.staleMs) {
        this.#lastError = { code: "INTERNAL", message: "connection stale" };
        socket.terminate();
        return;
      }
      socket.ping();
      this.#armHeartbeat(socket);
    }, this.#heartbeat.intervalMs);
  }

  #stopHandshake(): void {
    this.#cancelHandshake?.();
    this.#cancelHandshake = null;
  }

  #stopHeartbeat(): void {
    this.#cancelHeartbeat?.();
    this.#cancelHeartbeat = null;
  }
}
