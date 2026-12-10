// Database timeouts (connectPg): an unreachable, silent or dropped database fails fast with a clear DbError instead
// of hanging. A fake Postgres server speaks just enough of the wire protocol: startup → AuthenticationOk +
// ReadyForQuery; queries are answered, ignored or answered by dropping the connection.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { connectPg, DbError, dbError } from "../lib/saas/pg-store.js";

const msg = (type, payload = Buffer.alloc(0)) => { const h = Buffer.alloc(5); h.write(type, 0); h.writeInt32BE(payload.length + 4, 1); return Buffer.concat([h, payload]); };
const int32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const READY = () => msg("Z", Buffer.from("I"));
const servers = [];
after(() => { for (const s of servers) { s.close(); for (const c of s.conns) c.destroy(); } });

// mode: "blackhole" (never answers) | "silent" (handshake, then ignores queries) | "drop" (drops on a query) | "ok"
async function fakePg(mode) {
  const server = net.createServer((sock) => {
    server.conns.add(sock); sock.on("close", () => server.conns.delete(sock)); sock.on("error", () => {});
    if (mode === "blackhole") return;
    let started = false, buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (!started) {
          if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
          buf = buf.subarray(buf.readInt32BE(0)); started = true;
          sock.write(Buffer.concat([msg("R", int32(0)), READY()]));
          continue;
        }
        if (buf.length < 5 || buf.length < 1 + buf.readInt32BE(1)) return;
        const type = String.fromCharCode(buf[0]); buf = buf.subarray(1 + buf.readInt32BE(1));
        if (type === "X") return sock.end();
        if (type !== "Q" && type !== "S") continue; // extended protocol: answer at Sync
        if (mode === "silent") continue;
        if (mode === "drop") return sock.destroy();
        sock.write(Buffer.concat([msg("C", Buffer.from("SELECT 0\0")), READY()]));
      }
    });
  });
  server.conns = new Set();
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `postgres://u:p@127.0.0.1:${server.address().port}/db`, server };
}
const timed = async (fn) => { const t0 = Date.now(); const err = await fn().then(() => null, (e) => e); return { err, ms: Date.now() - t0 }; };
const T = { connectMs: 300, queryMs: 300 };

test("unreachable database (accepts TCP, never answers) → connect timeout, clear error, no hang", async () => {
  const { url } = await fakePg("blackhole");
  const pool = await connectPg(url, T);
  const { err, ms } = await timed(() => pool.query("SELECT 1"));
  assert.ok(err instanceof DbError, String(err));
  assert.equal(err.kind, "connect_timeout");
  assert.equal(err.status, 503);
  assert.match(err.message, /did not accept a connection within 0.3 s/);
  assert.ok(ms < 3000, `failed after ${ms} ms`);
  await pool.end().catch(() => {});
});

test("connection goes silent mid-query (dropped without a reset) → query timeout, clear error", async () => {
  const { url } = await fakePg("silent");
  const pool = await connectPg(url, T);
  const { err, ms } = await timed(() => pool.query("SELECT 1"));
  assert.ok(err instanceof DbError, String(err));
  assert.equal(err.kind, "query_timeout");
  assert.match(err.message, /took longer than 0.3 s/);
  assert.ok(ms < 3000, `failed after ${ms} ms`);
  // Checked-out clients (migrations) time out the same way
  const client = await pool.connect();
  const again = await timed(() => client.query("SELECT 1"));
  assert.equal(again.err?.kind, "query_timeout");
  client.release(true);
  await pool.end().catch(() => {});
});

test("connection dropped during a query → connection_lost, clear error", async () => {
  const drop = await fakePg("drop");
  const pool = await connectPg(drop.url, T);
  const { err } = await timed(() => pool.query("SELECT 1"));
  assert.ok(err instanceof DbError, String(err));
  assert.equal(err.kind, "connection_lost");
  await pool.end().catch(() => {});
});

test("an idle connection that drops does not crash the process; the next query reconnects", async () => {
  const ok = await fakePg("ok");
  const pool = await connectPg(ok.url, T);
  await pool.query("SELECT 1");
  const logged = [], orig = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    for (const c of ok.server.conns) c.destroy(); // the database drops the idle connection
    await new Promise((r) => setTimeout(r, 100));
  } finally { console.error = orig; }
  assert.ok(logged.some((l) => /\[db\] idle connection error/.test(l)), logged.join("\n"));
  await pool.query("SELECT 1"); // a fresh connection
  await pool.end();
});

test("dbError maps the server's statement timeout (57014) and leaves other errors unchanged", () => {
  assert.equal(dbError(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })).kind, "query_timeout");
  const other = new Error("duplicate key");
  assert.equal(dbError(other), other);
});
