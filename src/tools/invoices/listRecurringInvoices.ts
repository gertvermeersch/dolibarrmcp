import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getInvoiceTemplate } from "../../dolibarr/invoices.js";
import { isDolibarrNotFoundError } from "../../dolibarr/errors.js";
import { registerJsonTool } from "../shared/registerJsonTool.js";
import { serializeLineItem } from "../shared/serializers.js";
import { resolveMissingThirdpartyNames } from "../shared/thirdpartyNames.js";
import { cleanString, compactObject, dolibarrId, isoDateFromTimestamp, money, numberOrUndefined } from "../shared/normalization.js";
import type { DolibarrInvoiceTemplate } from "../../types/dolibarr.js";

// Dolibarr's REST API only reads a template by ID (GET /invoices/templates/{id}); it has no
// list route. Listing therefore walks IDs in batches and stops after a run of unused IDs.
const BATCH_SIZE = 10;
const EMPTY_BATCHES_TO_STOP = 2;
const MAX_ID = 500;

const unitLabels: Record<string, string> = { d: "day", w: "week", m: "month", y: "year" };

async function fetchTemplate(id: number): Promise<DolibarrInvoiceTemplate | undefined> {
  try {
    return await getInvoiceTemplate(id);
  } catch (err) {
    if (isDolibarrNotFoundError(err)) return undefined;
    throw err;
  }
}

async function scanTemplates(): Promise<DolibarrInvoiceTemplate[]> {
  const found: DolibarrInvoiceTemplate[] = [];
  let emptyBatches = 0;
  for (let start = 1; start <= MAX_ID && emptyBatches < EMPTY_BATCHES_TO_STOP; start += BATCH_SIZE) {
    const ids = Array.from({ length: Math.min(BATCH_SIZE, MAX_ID - start + 1) }, (_, i) => start + i);
    const batch = (await Promise.all(ids.map(fetchTemplate))).filter((t): t is DolibarrInvoiceTemplate => t !== undefined);
    emptyBatches = batch.length === 0 ? emptyBatches + 1 : 0;
    found.push(...batch);
  }
  return found;
}

export function serializeInvoiceTemplate(
  template: DolibarrInvoiceTemplate,
  names: Map<number, string>,
  withLines: boolean,
): Record<string, unknown> {
  const frequency = numberOrUndefined(template.frequency);
  const unit = cleanString(template.unit_frequency);
  const generated = numberOrUndefined(template.nb_gen_done) ?? 0;
  const maxGenerations = numberOrUndefined(template.nb_gen_max);
  const socid = dolibarrId(template.socid);
  const suspended = numberOrUndefined(template.suspended) === 1;

  return compactObject({
    id: dolibarrId(template.id),
    title: cleanString(template.title),
    thirdparty_id: socid,
    client_name: names.get(socid),
    active: !suspended,
    frequency: frequency && unit ? { every: frequency, unit: unitLabels[unit] ?? unit } : undefined,
    next_invoice_date: isoDateFromTimestamp(template.date_when),
    last_generated_date: isoDateFromTimestamp(template.date_last_gen),
    invoices_generated: generated,
    max_invoices: maxGenerations && maxGenerations > 0 ? maxGenerations : undefined,
    auto_validate: numberOrUndefined(template.auto_validate) === 1,
    total_excluding_tax: money(template.total_ht),
    total_including_tax: money(template.total_ttc),
    ...(withLines ? { lines: (template.lines ?? []).map(serializeLineItem) } : {}),
  });
}

export function registerListRecurringInvoices(server: McpServer): void {
  registerJsonTool(server, "list_recurring_invoices", {
    description: "List recurring invoice templates (Dolibarr 'template invoices') with customer, frequency, next generation date and totals. Pass template_id to get one template with its line items. Read-only; does not generate invoices.",
    annotations: { readOnlyHint: true },
    pretty: true,
    inputSchema: {
      template_id: z.number().int().positive().optional().describe("Return only this template, including its lines"),
      thirdparty_id: z.number().int().positive().optional().describe("Only templates of this customer"),
      active_only: z.boolean().default(false).describe("Leave out suspended templates"),
    },
  }, async ({ template_id, thirdparty_id, active_only }) => {
    let templates: DolibarrInvoiceTemplate[];
    if (template_id !== undefined) {
      const template = await fetchTemplate(template_id);
      if (!template) {
        return { error: "INVOICE_NOT_FOUND", message: `No recurring invoice template found with ID ${template_id}.` };
      }
      templates = [template];
    } else {
      templates = await scanTemplates();
    }

    const rows = templates
      .filter((t) => thirdparty_id === undefined || dolibarrId(t.socid) === thirdparty_id)
      .filter((t) => !active_only || numberOrUndefined(t.suspended) !== 1);
    const names = await resolveMissingThirdpartyNames(rows.map((t) => dolibarrId(t.socid)));
    const withLines = template_id !== undefined;

    return {
      recurring_invoices: rows.map((t) => serializeInvoiceTemplate(t, names, withLines)),
      count: rows.length,
    };
  });
}
