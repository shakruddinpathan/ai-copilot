import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, ensureManifest } from "../lib/copilot/discovery.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("discovers the demo host: entities, fields, enums, relations, actions, permissions, auth", async () => {
  const m = await buildManifest(ROOT);
  assert.deepEqual(Object.keys(m.entities).sort(), ["advertiser", "campaign", "invoice", "publisher"]);
  const inv = m.entities.invoice;
  assert.deepEqual(inv.fields.status.enum, ["unpaid", "paid", "overdue", "cancelled"]);
  assert.equal(inv.fields.number.readOnly, true);
  assert.equal(inv.fields.amount.required, true);
  assert.equal(inv.fields.advertiserId.ref, "advertiser");
  assert.equal(inv.actions.mark_paid.kind, "custom");
  assert.equal(inv.actions.mark_paid.permission, "invoices:mark_paid");
  assert.equal(inv.actions.delete.permission, "invoices:delete");
  assert.equal(m.entities.campaign.fields.publisherIds.many, true);
  assert.deepEqual(m.entities.campaign.fields.status.enum, ["active", "paused", "ended"]);
  assert.equal(m.auth.meEndpoint, "/api/me");
  assert.deepEqual(m.auth.roles.viewer, ["*:read"]);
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
