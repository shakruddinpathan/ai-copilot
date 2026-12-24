// Calls the admin API (/admin/api) with the session cookie. Failures throw an Error with .status and .data.
export async function api(method, path, body) {
  const r = await fetch("/admin/api" + path, {
    method, credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || "Request failed"), { status: r.status, data });
  return data;
}
