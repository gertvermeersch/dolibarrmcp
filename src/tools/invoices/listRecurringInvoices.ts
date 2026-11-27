import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { findInvoiceTemplate, scanInvoiceTemplates } from "../../dolibarr/invoices.js";
import { registerJsonTool } from "../shared/registerJsonTool.js";
import { serializeLineItem } from "../shared/serializers.js";
import { resolveMissingThirdpartyNames } from "../shared/thirdpartyNames.js";
import { cleanString, compactObject, dolibarrId, isoDateFromTimestamp, money, numberOrUndefined } from "../shared/normalization.js";
import type { DolibarrInvoiceTemplate } from "../../types/dolibarr.js";

const unitLabels: Record<string, string> = { d: "day", w: "week", m: "month", y: "year" };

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
      const template = await findInvoiceTemplate(template_id);
      if (!template) {
        return { error: "INVOICE_NOT_FOUND", message: `No recurring invoice template found with ID ${template_id}.` };
      }
      templates = [template];
    } else {
      templates = await scanInvoiceTemplates();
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
