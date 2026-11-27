import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RecurringInvoiceService } from "../../dolibarr/documents/recurringInvoiceService.js";
import { dolibarrId } from "../shared/normalization.js";
import { registerJsonTool } from "../shared/registerJsonTool.js";

const service = new RecurringInvoiceService();

export function registerGenerateDueRecurringInvoices(server: McpServer): void {
  registerJsonTool(server, "generate_due_recurring_invoices", {
    description: "Find recurring invoice templates whose next date is today or earlier (not suspended, not at their maximum) and generate an invoice for each, like generate_recurring_invoice. Defaults to dry_run, which only reports what would be generated. Templates that already have an invoice for their next date are skipped. Dolibarr's API cannot advance the template, so run this on one schedule only and not alongside Dolibarr's own recurring-invoice cron job.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    pretty: true,
    inputSchema: {
      dry_run: z.boolean().default(true).describe("Only report what would be generated. Set false to create the invoices."),
      validate: z.boolean().default(false).describe("Validate the generated invoices. Ignored for a dry run."),
      thirdparty_id: z.number().int().positive().optional().describe("Only templates of this customer"),
    },
  }, async ({ dry_run, validate, thirdparty_id }) => {
    const items = await service.generateDue({ dryRun: dry_run, validate, thirdpartyId: thirdparty_id });
    const results = items.map((i) => ({
      template_id: dolibarrId(i.templateId), title: i.title, thirdparty_id: dolibarrId(i.thirdpartyId), next_invoice_date: i.dueDate,
      outcome: i.outcome, ...(i.invoiceId ? { invoice_id: i.invoiceId } : {}), ...(i.message ? { message: i.message } : {}),
    }));
    const count = (o: string) => items.filter((i) => i.outcome === o).length;
    return {
      dry_run,
      generated: count("generated"),
      would_generate: count("would_generate"),
      failed: count("failed"),
      results,
    };
  });
}
