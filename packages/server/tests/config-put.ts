// A fresh whole-snapshot config edit, as the Admin UI makes it: read the current revision, then send it with the edit.
export async function putConfig(base: string, body: object): Promise<Response> {
  const { revision } = (await (await fetch(`${base}/admin/api/config`)).json()) as { revision: string };
  return fetch(`${base}/admin/api/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision, ...body }) });
}
