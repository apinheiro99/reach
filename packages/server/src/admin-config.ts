// The whole-configuration Admin routes: read and edit the editable configuration (optimistic revision, 409 when stale) and the MCP
// proposal list and decisions. ServerConfigStore and ProposalStore own the state; this maps their answers to HTTP.
import { type AdminRoutes, readRequest, send } from "./admin-http.ts";
import { ADMIN_API, DECISION_ROUTE } from "./admin-routes.ts";

const DECISION_HTTP = { approved: 200, rejected: 200, not_found: 404, stale: 409, invalid: 422 } as const;

export const configRoutes: AdminRoutes = async ({ deps, configView, change }, req, res, pathname, method) => {
  if (pathname === ADMIN_API.config) {
    if (method === "GET") send(res, 200, configView());
    else if (method !== "PUT") send(res, 405);
    else {
      const read = await readRequest(req, res, (edit) => edit);
      // A whole-snapshot edit carries the revision it was read at; the store refuses it (409) when another change came in between.
      if (read) {
        const { revision, ...body } = (read.value !== null && typeof read.value === "object" ? read.value : {}) as Record<string, unknown>;
        await change(res, "config_edit", undefined, () => deps.config.applyEditIfCurrent(revision, body));
      }
    }
    return true;
  }
  if (pathname === ADMIN_API.proposal) {
    if (method !== "GET") send(res, 405);
    else send(res, 200, { proposal: deps.proposals.pending(), unusable: deps.proposals.unusable() });
    return true;
  }
  const decision = DECISION_ROUTE.exec(pathname);
  if (!decision) return false;
  if (method !== "POST") {
    send(res, 405);
    return true;
  }
  const { proposals } = deps;
  const id = decodeURIComponent(decision[1] as string);
  const itemId = decision[2] === undefined ? undefined : decodeURIComponent(decision[2]);
  const approve = decision[3] === "approve";
  const result = itemId === undefined ? (approve ? proposals.approve(id) : proposals.reject(id)) : approve ? proposals.approveItem(id, itemId) : proposals.rejectItem(id, itemId);
  send(res, DECISION_HTTP[result.status], { ok: result.status === "approved" || result.status === "rejected", ...result, config: configView() });
  return true;
};
