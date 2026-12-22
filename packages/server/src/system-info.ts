// The System screen's read model: only facts this process can know cheaply and safely (its own build, uptime, runtime, and the free space
// of the directories it was configured with). Anything it cannot know (tunnel, host inventory, update status) is simply absent here,
// and the screen shows it as not exposed. Never a secret and never file contents.
import { accessSync, constants, statfsSync } from "node:fs";
import os from "node:os";
import { readDeploymentStatus } from "./deployment-status.ts";
import type { HealthSnapshot } from "./health.ts";
import { DEFAULT_LOG_LIMITS, readLogs } from "./log-reader.ts";

export type StorageFacts = { name: string; path: string; total_bytes: number; free_bytes: number };

/** Space of one configured directory, or null when it cannot be read. */
export function storageOf(name: string, dir: string): StorageFacts | null {
  try {
    const fs = statfsSync(dir);
    return { name, path: dir, total_bytes: fs.blocks * fs.bsize, free_bytes: fs.bavail * fs.bsize };
  } catch {
    return null;
  }
}

const RECENT_ACTIONS = 3;
const writable = (dir: string) => {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** The deployment facts of the Overview and System cards: the controller's projection (read only), the Server's own view of its private directory
 *  and the newest audit events. `matches_running_build` says whether the projection describes the build this process is running. */
export function deploymentView(deps: { statusFile?: string; privateDir?: string; logsDir?: string; serverBuild: string }) {
  const status = readDeploymentStatus(deps.statusFile);
  return {
    status: status.available ? { ...status, matches_running_build: status.current.build_id === deps.serverBuild } : status,
    private_mount: deps.privateDir === undefined ? null : { path: deps.privateDir, available: storageOf("Private", deps.privateDir) !== null, writable: writable(deps.privateDir) },
    recent_actions: deps.logsDir === undefined ? [] : readLogs(deps.logsDir, { ...DEFAULT_LOG_LIMITS, events: RECENT_ACTIONS }, ["audit"]).events,
  };
}

export function systemView(health: HealthSnapshot, directories: { name: string; dir: string }[], version = health.server_build) {
  return {
    server: { build: health.server_build, version, commit: health.repository_commit, uptime_seconds: health.uptime_seconds, config_active: health.config_active },
    storage: directories.flatMap(({ name, dir }) => storageOf(name, dir) ?? []),
    services: { http: health.status === "ok", websocket: health.config_active, connected_clients: health.clients.connected },
    environment: { node: process.version, platform: `${process.platform} ${process.arch}`, cpus: os.availableParallelism(), memory_bytes: os.totalmem() },
  };
}
