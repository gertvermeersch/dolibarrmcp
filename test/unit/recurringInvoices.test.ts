import assert from "node:assert/strict";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { get, send, StubError, withDolibarr, type StubRoute } from "./helpers/dolibarrStub.js";

process.env.MCP_API_KEY ??= "unit-test";
process.env.DOLIBARR_URL = "http://localhost/api/index.php";
process.env.DOLIBARR_API_KEY ??= "unit-test";
process.env.DOLIBARR_TIMEZONE = "Europe/Brussels";
const { registerTools } = await import("../../src/server.js");
const { unixTimestampFromIsoDate: ts } = await import("../../src/tools/shared/normalization.js");
const server = new McpServer({ name: "recurring-test", version: "0.0.0" });
registerTools(server);
type Registered = Record<string, {
  inputSchema: { parseAsync(value: unknown): Promise<Record<string, unknown>> };
  handler(args: Record<string, unknown>, extra: unknown): Promise<{ content: Array<{ text: string }> }>;
}>;
const registered = (server as unknown as { _registeredTools: Registered })._registeredTools;
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = registered[name];
  assert.ok(tool, `${name} registered`);
  const result = await tool.handler(await tool.inputSchema.parseAsync(args), {});
  return JSON.parse(result.content[0].text);
}

const template = (id: number, extra: Record<string, unknown> = {}) => ({
  id, title: `Hosting ${id}`, socid: "7", total_ht: "100", total_ttc: "121",
  frequency: "1", unit_frequency: "m", date_when: ts("2026-11-01"), nb_gen_done: "3", nb_gen_max: "0", suspended: "0",
  lines: [
    { id: 1, fk_product: "55", desc: "Hosting", qty: "1", subprice: "100", tva_tx: "21", product_type: "1", remise_percent: "0" },
    { id: 2, fk_product: "0", desc: "Setup", qty: "2", subprice: "50", tva_tx: "21", product_type: "0", remise_percent: "10" },
  ],
  ...extra,
});
const templates = (existing: Record<number, unknown>): StubRoute => (request) =>
  get(/^\/invoices\/templates\/(\d+)$/, (m) =>
    existing[Number(m[1])] ?? new StubError(404, { error: { code: 404, message: "Not Found" } }))(request)
  ?? get(/^\/invoices\/templates$/, (_m, r) => {
    const rows = Object.values(existing);
    const start = Number(r.params.get("page")) * Number(r.params.get("limit"));
    return rows.length ? rows.slice(start, start + Number(r.params.get("limit"))) : new StubError(404, { error: { code: 404, message: "Not Found" } });
  })(request);
const noPrior: StubRoute = get(/^\/invoices$/, (_m, r) => {
  assert.match(r.params.get("sqlfilters") ?? "", /note_private:like:'%\[recurring-template:\d+\]%'/);
  return new StubError(404, { error: { code: 404, message: "Not Found" } });
});
const writes: StubRoute[] = [send("POST", /^\/invoices$/, 60), send("POST", /^\/invoices\/60\/lines$/, 1), send("POST", /^\/invoices\/60\/validate$/, {})];
const posts = (requests: Array<{ method: string }>) => requests.filter((r) => r.method === "POST");

test("generate_recurring_invoice copies header and lines and marks the invoice", async () => {
  await withDolibarr([templates({ 4: template(4) }), noPrior, ...writes], async (requests) => {
    const result = await call("generate_recurring_invoice", { template_id: 4, date: "2026-11-27", validate: true });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.invoice_id, 60);
    assert.equal(result.line_count, 2);
    assert.match(result.warning, /cron/);
    const [create, line1, line2, validate] = posts(requests) as any[];
    assert.equal(create.body.socid, 7);
    assert.equal(create.body.date, ts("2026-11-27"));
    assert.match(create.body.note_private, /^\[recurring-template:4\]/);
    assert.equal(line1.body.fk_product, 55);
    assert.equal(line2.body.fk_product, undefined);
    assert.equal(line2.body.remise_percent, "10");
    assert.match(validate.path, /\/validate$/);
  });
});

test("generate_recurring_invoice refuses a repeat for the same next date unless allowed", async () => {
  const prior = get(/^\/invoices$/, [{ id: 59, ref: "FA-59" }]);
  await withDolibarr([templates({ 4: template(4) }), prior, ...writes], async (requests) => {
    const refused = await call("generate_recurring_invoice", { template_id: 4 });
    assert.equal(refused.error, "RECURRING_ALREADY_GENERATED");
    assert.equal(posts(requests).length, 0);
    const allowed = await call("generate_recurring_invoice", { template_id: 4, allow_duplicate: true });
    assert.equal(allowed.success, true);
  });
});

test("generate_recurring_invoice rejects unknown and suspended templates before writing", async () => {
  await withDolibarr([templates({ 5: template(5, { suspended: "1" }) }), noPrior, ...writes], async (requests) => {
    assert.equal((await call("generate_recurring_invoice", { template_id: 9 })).error, "INVOICE_NOT_FOUND");
    assert.equal((await call("generate_recurring_invoice", { template_id: 5 })).error, "VALIDATION_ERROR");
    assert.equal(posts(requests).length, 0);
  });
});

const dueSet = {
  1: template(1),                                              // due
  2: template(2, { date_when: ts("2999-01-01") }),             // not due
  3: template(3, { suspended: "1" }),                          // suspended
  4: template(4, { nb_gen_done: "12", nb_gen_max: "12" }),     // exhausted
};

test("generate_due_recurring_invoices defaults to a dry run that writes nothing", async () => {
  await withDolibarr([templates(dueSet), noPrior, ...writes], async (requests) => {
    const result = await call("generate_due_recurring_invoices");
    assert.equal(result.dry_run, true);
    assert.equal(result.would_generate, 1);
    assert.deepEqual(result.results.map((r: any) => [r.template_id, r.outcome]),
      [[1, "would_generate"], [2, "not_due"], [3, "suspended"], [4, "exhausted"]]);
    assert.equal(posts(requests).length, 0);
  });
});

test("generate_due_recurring_invoices creates invoices for due templates only", async () => {
  await withDolibarr([templates(dueSet), noPrior, ...writes], async (requests) => {
    const result = await call("generate_due_recurring_invoices", { dry_run: false, validate: true });
    assert.equal(result.generated, 1);
    assert.equal(result.results[0].invoice_id, 60);
    assert.equal(posts(requests).filter((r: any) => r.path === "/invoices").length, 1);
  });
});

test("generate_due_recurring_invoices skips templates that already have an invoice", async () => {
  await withDolibarr([templates({ 1: template(1) }), get(/^\/invoices$/, [{ id: 59 }]), ...writes], async (requests) => {
    const result = await call("generate_due_recurring_invoices", { dry_run: false });
    assert.equal(result.results[0].outcome, "already_generated");
    assert.equal(posts(requests).length, 0);
  });
});
