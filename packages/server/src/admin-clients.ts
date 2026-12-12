// The per-Client Admin writes: display name and Auto Update (dedicated config writes), enable/disable/retire (config lifecycle) and
// update/rotate-key (answered by the connection registry). Each delegates to its owner and maps the owner's result to HTTP.
import { type AdminRoutes, readRequest, send } from "./admin-http.ts";
import { CLIENT_ROUTE } from "./admin-routes.ts";
import { parseClientAutoUpdateUpdate, parseClientDisplayNameUpdate } from "./config.ts";
import { ProjectId, RequestId } from "@reach-mcp/shared/wire";
import { z } from "zod";

const ROTATION_HTTP = { rotated: 200, offline: 409, busy: 409, timeout: 504, refused: 422 } as const;
const UPDATE_HTTP = { accepted: 202, offline: 409, busy: 409, current: 409, unsupported: 422 } as const;
const ExecStatusBody = z.strictObject({ project_id: ProjectId });
const ExecCancelBody = z.strictObject({ project_id: ProjectId, request_id: RequestId });

export const clientRoutes: AdminRoutes = async ({ deps, change }, req, res, pathname, method) => {
  const match = CLIENT_ROUTE.exec(pathname);
  if (!match) return false;
  const encodedId = match[1] as string;
  const action = match[2];
  const { config, connections } = deps;
  if (action === "display-name" || action === "auto-update") {
    if (method !== "PUT") {
    send(res, 405);
    return true;
  }
    if (action === "display-name") {
      const read = await readRequest(req, res, (body) => ({ id: decodeURIComponent(encodedId), value: parseClientDisplayNameUpdate(body) }));
      if (read) await change(res, "client_display_name", read.value.id, () => config.setClientDisplayName(read.value.id, read.value.value));
    } else {
      const read = await readRequest(req, res, (body) => ({ id: decodeURIComponent(encodedId), value: parseClientAutoUpdateUpdate(body) }));
      if (read) await change(res, "client_auto_update", read.value.id, () => config.setClientAutoUpdate(read.value.id, read.value.value));
    }
    return true;
  }
  if (method !== "POST") {
    send(res, 405);
    return true;
  }
  let id: string;
  try {
    id = decodeURIComponent(encodedId);
  } catch {
    {
    send(res, 400);
    return true;
  }
  }
  if (action === "exec-status" || action === "exec-cancel") {
    const read = await readRequest(req, res, (body) => (action === "exec-status" ? ExecStatusBody.parse(body) : ExecCancelBody.parse(body)));
    if (!read) return true;
    const value = read.value as { project_id: string; request_id?: string };
    const response = await connections.route(id, value.project_id, action === "exec-status" ? { op: "exec_status" } : { op: "exec_cancel", request_id: value.request_id! });
    send(res, response.ok ? 200 : response.error.code === "NOT_FOUND" ? 404 : response.error.code === "DENIED" ? 403 : 409, response.ok ? { ok: true, result: response.result } : { ok: false, error: response.error });
  } else if (action === "rotate-key") {
    const result = await connections.rotateKey(id);
    send(res, ROTATION_HTTP[result], { ok: result === "rotated", result });
  } else if (action === "update") {
    const result = connections.requestUpdate(id);
    send(res, UPDATE_HTTP[result], { ok: result === "accepted", result });
  } else if (action === "retire") {
    await change(res, "client_retire", id, () => {
      config.retireClient(id);
      connections.forget(id);
    });
  } else {
    const enable = action === "enable";
    await change(res, `client_${action}`, id, () => {
      config.setClientEnabled(id, enable);
      if (!enable) connections.disconnect(id);
    });
  }
  return true;
};
