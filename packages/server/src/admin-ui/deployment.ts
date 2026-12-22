// The cards that show deployment facts on Overview and System. Every value comes from GET /admin/api/deployment (the controller's read-only
// status projection, the Server's own private directory and the newest audit events); nothing is probed from the browser. An unavailable
// owner is said so, and a deployment-time check is worded as such, never as a live heartbeat.
export const DEPLOYMENT_JS = `
const DEPLOYMENT_UNAVAILABLE = { not_configured: "this Server was started without a deployment status", missing: "the deployment controller has not written one yet", invalid: "the deployment status is not in a supported format" };

// The Server can only say what the controller recorded: a projection for another build is shown as stale, never as this Server's state.
function deploymentFacts(dep, build) {
  const s = dep.status;
  if (!s.available) return [UI.unavailable("Deployment status unavailable: " + DEPLOYMENT_UNAVAILABLE[s.reason])];
  return s.matches_running_build ? [] : [UI.unavailable("Recorded for build " + s.current.build_id + ", but this Server runs " + build)];
}

function tunnelCard(dep, build) {
  const s = dep.status;
  const rows = [];
  if (s.available) {
    const check = s.verification.checks.find((c) => c.name === "smoke-tunnel-ready");
    rows.push(UI.row({ icon: s.tunnel === "off" ? "ban" : check && check.ok ? "check-circle" : "alert", title: "Status", aside: s.tunnel === "off" ? "Off · direct access" : check ? (check.ok ? "Ready at deployment" : "Not ready at deployment") : "Not verified" }),
      UI.row({ icon: "tunnel", title: "Transport", aside: s.tunnel === "off" ? "Direct access (no tunnel)" : "Secure MCP Tunnel" }),
      UI.row({ icon: "clock", title: "Last verified", aside: ago(Date.parse(s.verification.at)) + " (at deployment)" }));
  }
  return UI.card({ icon: "tunnel", title: "OpenAI Tunnel", subtitle: "Connection to OpenAI (ChatGPT / Assistants)", children: [...deploymentFacts(dep, build), ...rows] });
}

function privateMountCard(dep) {
  const m = dep.private_mount;
  const host = dep.status.available && dep.status.current.private_path;
  return UI.card({ icon: "folder", title: "Private Mount", subtitle: "Project storage (persistent)", children: m === null ? [UI.unavailable("The private directory is not reported")] : [
    UI.row({ icon: "database", title: "Mounted", aside: m.available ? "Yes" : "No" }),
    UI.row({ icon: "folder", title: "Path in container", aside: m.path }),
    UI.row({ icon: "folder", title: "Host path", aside: host || "Not reported" }),
    UI.row({ icon: "shield", title: "Mode", aside: m.writable ? "Read / Write" : "Read only" })] });
}

function latestActionsCard(dep) {
  const rows = dep.recent_actions.map((e) => UI.row({ icon: e.severity === "success" ? "check-circle" : "alert", title: e.event, detail: [e.client, e.project, e.details].filter(Boolean).join(" · "), aside: ago(Date.parse(e.time)) }));
  return UI.card({ icon: "bolt", title: "Latest Actions", subtitle: "Recent administrative actions on clients and platform", children: rows.length ? rows : [UI.unavailable("No administrative action has been recorded yet")] });
}

function releaseCard(dep, build) {
  const s = dep.status;
  const rows = !s.available ? [] : [
    UI.row({ icon: "box", title: "Current version", aside: s.current.release_tag || s.current.build_id }),
    UI.row({ icon: "layers", title: "Commit", aside: s.current.repository_commit.slice(0, 7) }),
    UI.row({ icon: "clock", title: "Deployed", aside: ago(Date.parse(s.current.deployed_at)) }),
    UI.row({ icon: "refresh", title: "Previous version", aside: s.previous ? s.previous.release_tag || s.previous.build_id : "None" }),
    UI.row({ icon: s.verification.ok ? "check-circle" : "alert", title: "Verification", aside: s.verification.ok ? UI.pill("Passed", "ok", "check") : UI.pill("Failed", "warn") })];
  return UI.card({ icon: "refresh", title: "Automatic Update", subtitle: "Automatic server updates and version management", children: [...deploymentFacts(dep, build), ...rows] });
}
`;
