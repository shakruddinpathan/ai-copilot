// Outgoing email with zero dependencies. Every email is recorded in the tenant's "emails" outbox.
// SMTP_URL=smtps://user:pass@smtp.host:465 (implicit TLS) or smtp://user:pass@smtp.host:587 (STARTTLS)
// SMTP_FROM="Copilot <no-reply@yourdomain.com>". Without SMTP_URL, emails are only logged to the outbox.
import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";

const clean = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();
const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");
const addr = (s) => /<([^>]+)>/.exec(s)?.[1] || s;

export function smtpTransport(url = process.env.SMTP_URL, from = process.env.SMTP_FROM) {
  const u = new URL(url);
  const secure = u.protocol === "smtps:", host = u.hostname, port = Number(u.port) || (secure ? 465 : 587);
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  const sender = from || `Copilot <no-reply@${host.replace(/^smtp\./, "")}>`;
  return {
    name: "smtp",
    async send({ to, subject, text }) {
      let sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
      sock.setTimeout(20_000, () => sock.destroy(new Error("SMTP timed out")));
      let buf = "", waiting = null;
      const onData = (d) => { buf += d; const m = /(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/.exec(buf); if (m && waiting) { const w = waiting; waiting = null; const r = buf; buf = ""; w(r, +m[1]); } };
      const read = () => new Promise((ok, no) => { waiting = (r, code) => (code >= 400 ? no(new Error(`SMTP ${r.trim().split("\r\n").pop()}`)) : ok(r)); sock.once("error", no); });
      const cmd = (line) => { const p = read(); sock.write(line + "\r\n"); return p; };
      sock.on("data", onData);
      try {
        await read();
        let ehlo = await cmd("EHLO copilot.local");
        if (!secure && /STARTTLS/i.test(ehlo)) {
          await cmd("STARTTLS");
          sock.removeListener("data", onData);
          sock = tls.connect({ socket: sock, servername: host });
          sock.on("data", onData);
          await new Promise((ok, no) => { sock.once("secureConnect", ok); sock.once("error", no); });
          ehlo = await cmd("EHLO copilot.local");
        }
        if (user) { await cmd("AUTH LOGIN"); await cmd(b64(user)); await cmd(b64(pass)); }
        await cmd(`MAIL FROM:<${addr(sender)}>`);
        for (const r of to) await cmd(`RCPT TO:<${addr(r)}>`);
        await cmd("DATA");
        const body = String(text).replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
        const headers = [`From: ${clean(sender)}`, `To: ${to.map(clean).join(", ")}`, `Subject: =?UTF-8?B?${b64(clean(subject))}?=`, `Date: ${new Date().toUTCString()}`,
          `Message-ID: <${randomUUID()}@copilot.local>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit"];
        await cmd(`${headers.join("\r\n")}\r\n\r\n${body}\r\n.`);
        await cmd("QUIT").catch(() => {});
      } finally { sock.destroy(); }
    },
  };
}

export const defaultTransport = () => (process.env.SMTP_URL ? smtpTransport() : null);

// Send (or just log) an email and keep a record in the tenant's outbox. Never throws.
export async function sendEmail(db, transport, { to, subject, text, kind = "notification", ref = null }) {
  const list = [...new Set((to || []).map((x) => clean(x)).filter((x) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr(x))))];
  const row = db.insert("emails", { kind, ref, to: list, subject: clean(subject).slice(0, 200), text: String(text).slice(0, 20000), status: transport ? "sending" : "logged" });
  if (!list.length) { db.update("emails", { id: row.id }, { status: "skipped", error: "No recipients" }); return { ...row, status: "skipped" }; }
  if (!transport) return row;
  try { await transport.send({ to: list, subject, text }); db.update("emails", { id: row.id }, { status: "sent", sentAt: new Date().toISOString() }); return { ...row, status: "sent" }; }
  catch (e) { db.update("emails", { id: row.id }, { status: "failed", error: String(e.message).slice(0, 300) }); return { ...row, status: "failed" }; }
}
