// Private Admin routes for global SSH credentials. Secrets enter only request bodies and never leave this route in a response.
import { z } from "zod";
import { type AdminRoutes, readRequest, send } from "./admin-http.ts";
import { ADMIN_API } from "./admin-routes.ts";
import { SshStoreError } from "./ssh-store.ts";

const Credentials = z.strictObject({
  host: z.string().trim().min(1).max(253),
  username: z.string().trim().min(1).max(128),
  credential: z.string().min(1).max(4096),
});
const Enable = z.strictObject({ enabled: z.boolean() });
const Patch = z.strictObject({ enabled: z.boolean().optional(), sudo: z.boolean().optional() }).refine((x) => x.enabled !== undefined || x.sudo !== undefined);
const CONNECTION = /^\/admin\/api\/ssh\/connections\/([^/]+)$/;

const answerError = (res: Parameters<AdminRoutes>[2], error: unknown) => {
  if (error instanceof SshStoreError) {
    const status = error.code === "connect" ? 422 : error.code === "disabled" ? 409 : 400;
    return send(res, status, { ok: false, problem: error.code });
  }
  send(res, 500, { ok: false, problem: "internal" });
};

export const sshRoutes: AdminRoutes = async ({ deps }, req, res, pathname, method) => {
  if (pathname === ADMIN_API.ssh) {
    if (method !== "GET" && method !== "PUT") { send(res, 405); return true; }
    if (!deps.ssh) { send(res, 503, { ok: false, problem: "unavailable" }); return true; }
    if (method === "GET") send(res, 200, deps.ssh.view());
    else {
      const body = await readRequest(req, res, (x) => Enable.parse(x));
      if (body) {
        try { send(res, 200, deps.ssh.setEnabled(body.value.enabled)); } catch (error) { answerError(res, error); }
      }
    }
    return true;
  }

  if (pathname === ADMIN_API.ssh + "/test") {
    if (!deps.ssh) return false;
    if (method !== "POST") send(res, 405);
    else {
      const body = await readRequest(req, res, (x) => Credentials.parse(x));
      if (body) {
        try {
          await deps.ssh.test(body.value.host, body.value.username, body.value.credential);
          send(res, 200, { ok: true });
        } catch (error) { answerError(res, error); }
      }
    }
    return true;
  }

  if (pathname === ADMIN_API.ssh + "/connections") {
    if (!deps.ssh) return false;
    if (method !== "POST") send(res, 405);
    else {
      const body = await readRequest(req, res, (x) => Credentials.parse(x));
      if (body) {
        try { send(res, 201, await deps.ssh.add(body.value.host, body.value.username, body.value.credential)); }
        catch (error) { answerError(res, error); }
      }
    }
    return true;
  }

  if (pathname === ADMIN_API.ssh + "/rotate") {
    if (!deps.ssh) return false;
    if (method !== "POST") send(res, 405);
    else {
      try { send(res, 200, deps.ssh.rotate()); } catch (error) { answerError(res, error); }
    }
    return true;
  }

  const match = pathname.match(CONNECTION);
  if (match) {
    if (!deps.ssh) return false;
    if (method !== "PUT") send(res, 405);
    else {
      const body = await readRequest(req, res, (x) => Patch.parse(x));
      if (body) {
        try { send(res, 200, deps.ssh.setConnection(decodeURIComponent(match[1]!), body.value)); }
        catch (error) { answerError(res, error); }
      }
    }
    return true;
  }

  return false;
};
