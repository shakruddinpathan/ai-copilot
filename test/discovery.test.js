import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, ensureManifest } from "../lib/copilot/discovery.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// A host project = the OpenAPI mock's spec + a roles file in code (the scan reads both)
const MOCK_SPEC = path.join(ROOT, "tests/golden/mocks/openapi-mock/openapi.json");
async function mockProject() {
  const dir = await mkdtemp(path.join(tmpdir(), "disc-host-"));
  await writeFile(path.join(dir, "openapi.json"), await readFile(MOCK_SPEC, "utf8"));
  await writeFile(path.join(dir, "roles.js"), 'export const ROLE_PERMISSIONS = {\n  admin: ["*"],\n  finance: ["invoices:*", "contacts:read"],\n  viewer: ["*:read"],\n};\n');
  return dir;
}

test("discovers a spec + code host: entities, fields, enums, relations, actions, permissions, auth", async () => {
  const m = await buildManifest(await mockProject());
  assert.deepEqual(Object.keys(m.entities).sort(), ["contact", "invoice"]);
  const inv = m.entities.invoice;
  assert.deepEqual(inv.fields.status.enum, ["unpaid", "paid", "overdue", "cancelled"]);
  assert.equal(inv.fields.number.readOnly, true);
  assert.equal(inv.fields.amount.required, true);
  assert.equal(inv.fields.contactId.ref, "contact");
  assert.equal(inv.actions.mark_paid.kind, "custom");
  assert.equal(inv.actions.mark_paid.permission, "invoices:mark_paid");
  assert.equal(inv.actions.delete.permission, "invoices:delete");
  assert.equal(inv.fields.ccContactIds.many, true);
  assert.equal(m.entities.contact.fields.name.required, true);
  assert.equal(m.auth.meEndpoint, "/api/me");
  assert.deepEqual(m.auth.roles.viewer, ["*:read"]);
});

test("an OpenAPI minimum becomes the field's min rule (checked before saving)", async () => {
  const m = await buildManifest(await mockProject());
  assert.equal(m.entities.invoice.fields.amount.min, 0.01);
  assert.equal(m.entities.invoice.fields.month.min, undefined);
});

test("discovers a different stack (Prisma + zod + NestJS + Express) with no OpenAPI", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "copilot-fixture-"));
  await mkdir(path.join(dir, "src"));
  await writeFile(path.join(dir, "schema.prisma"), `
enum TicketPriority { LOW MEDIUM HIGH }
model Customer { id Int @id @default(autoincrement())  name String  tickets Ticket[] }
model Ticket {
  id Int @id @default(autoincrement())
  subject String
  priority TicketPriority @default(MEDIUM)
  customerId Int
  customer Customer @relation(fields: [customerId], references: [id])
  createdAt DateTime @default(now())
}`);
  await writeFile(path.join(dir, "src/ticket.validation.ts"), `export const createTicketSchema = z.object({ subject: z.string().min(3), priority: z.enum(["LOW","MEDIUM","HIGH"]).optional(), customerId: z.number() });`);
  await writeFile(path.join(dir, "src/tickets.controller.ts"), `
@Controller('tickets')
export class TicketsController {
  @Get() @RequirePermissions('tickets.view') list() {}
  @Get(':id') @RequirePermissions('tickets.view') one() {}
  @Post() @RequirePermissions('tickets.create') create() {}
  @Patch(':id') @RequirePermissions('tickets.edit') update() {}
  @Post(':id/escalate') @RequirePermissions('tickets.escalate') escalate() {}
}`);
  await writeFile(path.join(dir, "src/customers.js"), `router.get('/customers', requirePermission('customers.view'), h); router.delete('/customers/:id', auth, h);`);
  const m = await buildManifest(dir);
  const t = m.entities.ticket;
  assert.ok(t, "ticket entity");
  assert.deepEqual(t.fields.priority.enum, ["LOW", "MEDIUM", "HIGH"]);
  assert.equal(t.fields.customerId.ref, "customer");
  assert.equal(t.fields.subject.required, true);
  assert.equal(t.actions.escalate.permission, "tickets.escalate");
  assert.equal(t.actions.update.permission, "tickets.edit");
  assert.equal(m.entities.customer.actions.delete.permission, "customers.delete", "inferred from convention");
  assert.equal(m.entities.customer.actions.delete.permissionSource, "inferred");
});

test("manifest is cached and regenerated only when the project changes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "copilot-cache-"));
  await writeFile(path.join(dir, "app.js"), `app.get('/api/notes', h); app.post('/api/notes', h);`);
  const a = await ensureManifest({ root: dir });
  const b = await ensureManifest({ root: dir });
  assert.equal(a.regenerated, true);
  assert.equal(b.regenerated, false);
  await writeFile(path.join(dir, "app.js"), `app.get('/api/notes', h); app.delete('/api/notes/:id', h);`);
  const c = await ensureManifest({ root: dir });
  assert.equal(c.regenerated, true);
  assert.ok(c.manifest.entities.note.actions.delete);
});

test("forced rebuild (npm run build) never rewrites an unchanged manifest; a code-only edit doesn't either", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "copilot-stable-"));
  await writeFile(path.join(dir, "app.js"), `app.get('/api/notes', h); app.post('/api/notes', h);`);
  const first = await ensureManifest({ root: dir });
  const file = first.file, before = await readFile(file, "utf8");
  await new Promise((r) => setTimeout(r, 5)); // a later build would get a different generatedAt
  const forced = await ensureManifest({ root: dir, force: true });
  assert.equal(forced.regenerated, false);
  assert.equal(await readFile(file, "utf8"), before, "byte-identical");
  // A comment changes the source hash but not the manifest: still not rewritten
  await writeFile(path.join(dir, "app.js"), `// notes routes\napp.get('/api/notes', h); app.post('/api/notes', h);`);
  assert.equal((await ensureManifest({ root: dir })).regenerated, false);
  assert.equal(await readFile(file, "utf8"), before);
  // A new file without endpoints changes the file count, not the manifest
  await writeFile(path.join(dir, "util.js"), `export const add = (a, b) => a + b;`);
  assert.equal((await ensureManifest({ root: dir, force: true })).regenerated, false);
  assert.equal(await readFile(file, "utf8"), before);
  // A real change is written
  await writeFile(path.join(dir, "app.js"), `app.get('/api/notes', h); app.delete('/api/notes/:id', h);`);
  assert.equal((await ensureManifest({ root: dir, force: true })).regenerated, true);
  assert.notEqual(await readFile(file, "utf8"), before);
});
