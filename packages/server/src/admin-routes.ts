// The one owner of the private Admin API paths. The Server matches requests with what is exported here and the page gets the same
// table as ROUTES_JS, so no screen and no handler spells an /admin/api path by hand. Data and path builders only: no routing.

export const ADMIN_API = {
  state: "/admin/api/state",
  deployment: "/admin/api/deployment",
  system: "/admin/api/system",
  endpoints: "/admin/api/endpoints",
  logs: "/admin/api/logs",
  rawLogs: "/admin/api/logs/raw",
  config: "/admin/api/config",
  clients: "/admin/api/clients",
  ssh: "/admin/api/ssh",
  proposal: "/admin/api/proposal",
} as const;

/** Per-Client POST actions, answered by the lifecycle, update and rotation owners. */
export const CLIENT_ACTIONS = ["enable", "disable", "retire", "rotate-key", "update", "exec-status", "exec-cancel"] as const;
/** Per-Client PUT settings, each a dedicated config write. */
export const CLIENT_SETTINGS = ["display-name", "auto-update"] as const;
export const DECISIONS = ["approve", "reject"] as const;

const literal = (path: string): string => path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** /admin/api/clients/<id>/<action or setting>; group 1 is the encoded id, group 2 the action or setting. */
export const CLIENT_ROUTE = new RegExp(`^${literal(ADMIN_API.clients)}/([^/]+)/(${[...CLIENT_ACTIONS, ...CLIENT_SETTINGS].join("|")})$`);
/** /admin/api/proposal/<id>[/items/<item>]/<decision>; groups: encoded id, encoded item id (optional), decision. */
export const DECISION_ROUTE = new RegExp(`^${literal(ADMIN_API.proposal)}/([^/]+)/(?:items/([^/]+)/)?(${DECISIONS.join("|")})$`);
/** /admin/api/logs/raw/<encoded file name>. */
export const RAW_LOG_PREFIX = `${ADMIN_API.rawLogs}/`;

/** The browser copy of the same table plus the builders of the dynamic paths. */
export const ROUTES_JS = `
const ROUTES = ${JSON.stringify(ADMIN_API)};
const clientRoute = (clientId, action) => ROUTES.clients + "/" + encodeURIComponent(clientId) + "/" + action;
const proposalRoute = (proposalId, decision, itemId) => ROUTES.proposal + "/" + encodeURIComponent(proposalId) + (itemId === undefined ? "" : "/items/" + encodeURIComponent(itemId)) + "/" + decision;
const rawLogRoute = (name) => ${JSON.stringify(RAW_LOG_PREFIX)} + encodeURIComponent(name);
`;
