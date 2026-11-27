import {
  addInvoiceLine, createInvoice, findInvoiceTemplate, listInvoices, listAllInvoiceTemplates, validateInvoice,
} from "../invoices.js";
import { dolibarrQueryString, dolibarrStringLiteral } from "../sqlFilters.js";
import { isDolibarrNotFoundError } from "../errors.js";
import { todayIso } from "../maintenance/contractRules.js";
import {
  isIsoDateString, isoDateFromTimestamp, numberOrUndefined, unixTimestampFromIsoDate,
} from "../../tools/shared/normalization.js";
import type { DolibarrInvoiceLine, DolibarrInvoiceTemplate } from "../../types/dolibarr.js";
import type { McpError } from "../../types/tools.js";

/**
 * Generates customer invoices from recurring invoice templates through the REST API.
 *
 * Dolibarr's API cannot generate from a template or update one, so the invoice is built from the
 * template's header and lines. The template's own counters (next date, invoices generated) stay
 * as they are, and Dolibarr's recurring-invoice cron job still treats the template as due. Every
 * invoice carries a marker in its private note, which is how repeat runs are detected here.
 */
export const templateMarker = (templateId: number): string => `[recurring-template:${templateId}]`;

export interface GenerateInput {
  date?: string;
  dueDate?: string;
  validate: boolean;
  allowDuplicate: boolean;
}

export interface GeneratedInvoice {
  invoiceId: number;
  templateId: number;
  title?: string;
  thirdpartyId: number;
  date: string;
  validated: boolean;
  lines: number;
}

export type GenerateResult = ({ success: true } & GeneratedInvoice) | McpError;

export type DueSkipReason = "suspended" | "not_due" | "exhausted" | "already_generated";

export interface DueRunItem {
  templateId: number;
  title?: string;
  thirdpartyId: number;
  dueDate?: string;
  outcome: "generated" | "would_generate" | DueSkipReason | "failed";
  invoiceId?: number;
  message?: string;
}

const validationError = (message: string, action?: string): McpError => ({
  error: "VALIDATION_ERROR", message, ...(action ? { action } : {}),
});

function copiedLine(line: DolibarrInvoiceLine): Partial<DolibarrInvoiceLine> {
  const productId = numberOrUndefined(line.fk_product);
  return {
    desc: line.desc,
    qty: line.qty,
    subprice: line.subprice,
    tva_tx: line.tva_tx,
    ...(productId !== undefined && productId > 0 ? { fk_product: productId } : {}),
    ...(line.product_type !== undefined ? { product_type: line.product_type } : {}),
    ...(line.remise_percent ? { remise_percent: line.remise_percent } : {}),
  };
}

export function templateDueDate(template: DolibarrInvoiceTemplate): string | undefined {
  return isoDateFromTimestamp(template.date_when);
}

export function templateSkipReason(template: DolibarrInvoiceTemplate, today: string): DueSkipReason | undefined {
  if (numberOrUndefined(template.suspended) === 1) return "suspended";
  const max = numberOrUndefined(template.nb_gen_max) ?? 0;
  if (max > 0 && (numberOrUndefined(template.nb_gen_done) ?? 0) >= max) return "exhausted";
  const due = templateDueDate(template);
  if (!due || due > today) return "not_due";
  return undefined;
}

export class RecurringInvoiceService {
  /** True when an invoice from this template already exists on or after its next date. */
  async alreadyGenerated(template: DolibarrInvoiceTemplate): Promise<boolean> {
    const due = templateDueDate(template);
    const filters = [
      `(t.note_private:like:${dolibarrStringLiteral(`%${templateMarker(template.id)}%`)})`,
      ...(due ? [`(t.datef:>=:${dolibarrStringLiteral(due)})`] : []),
    ];
    try {
      const rows = await listInvoices(dolibarrQueryString({
        sqlfilters: filters.join(" AND "), withLines: "false", limit: "1",
        thirdparty_ids: String(template.socid),
      }));
      return rows.length > 0;
    } catch (err) {
      if (isDolibarrNotFoundError(err)) return false;
      throw err;
    }
  }

  async generate(templateId: number, input: GenerateInput): Promise<GenerateResult> {
    const template = await findInvoiceTemplate(templateId);
    if (!template) {
      return { error: "INVOICE_NOT_FOUND", message: `No recurring invoice template found with ID ${templateId}.`, action: "Run list_recurring_invoices to find the template ID." };
    }
    return this.generateFrom(template, input);
  }

  async generateFrom(template: DolibarrInvoiceTemplate, input: GenerateInput): Promise<GenerateResult> {
    const date = input.date ?? todayIso();
    if (!isIsoDateString(date)) return validationError("Date must be a valid YYYY-MM-DD calendar date.");
    if (input.dueDate !== undefined && (!isIsoDateString(input.dueDate) || input.dueDate < date)) {
      return validationError("Due date must be a valid YYYY-MM-DD date on or after the invoice date.");
    }
    if (numberOrUndefined(template.suspended) === 1) {
      return validationError(`Template ${template.id} is suspended.`, "Reactivate it in Dolibarr first.");
    }
    const lines = (template.lines ?? []).map(copiedLine);
    if (lines.length === 0) return validationError(`Template ${template.id} has no lines.`);

    if (!input.allowDuplicate && await this.alreadyGenerated(template)) {
      return {
        error: "RECURRING_ALREADY_GENERATED",
        message: `An invoice was already generated from template ${template.id} for its next date (${templateDueDate(template) ?? "none"}). Dolibarr cannot advance the template through the API, so generating again would bill the same period twice.`,
        action: "Pass allow_duplicate to generate anyway.",
      };
    }

    const invoiceId = await createInvoice({
      socid: Number(template.socid),
      date: unixTimestampFromIsoDate(date),
      note_private: `${templateMarker(template.id)} Generated from recurring template "${template.title ?? template.id}".`,
      ...(input.dueDate ? { date_lim_reglement: unixTimestampFromIsoDate(input.dueDate) } : {}),
    });

    let step = "add lines";
    try {
      for (const line of lines) await addInvoiceLine(invoiceId, line);
      if (input.validate) {
        step = "validate invoice";
        await validateInvoice(invoiceId);
      }
    } catch (err) {
      return {
        error: "DOLIBARR_API_ERROR",
        message: `Invoice ${invoiceId} was created from template ${template.id}, but the step '${step}' failed: ${err instanceof Error ? err.message : String(err)}. Nothing was deleted; inspect it with get_invoice_detail.`,
        action: "Complete or remove the draft invoice in Dolibarr, then retry.",
      };
    }

    return {
      success: true, invoiceId, templateId: template.id, title: template.title,
      thirdpartyId: Number(template.socid), date, validated: input.validate, lines: lines.length,
    };
  }

  /** Generate (or, with dryRun, preview) an invoice for every template that is due. */
  async generateDue(options: { today?: string; validate: boolean; dryRun: boolean; thirdpartyId?: number }): Promise<DueRunItem[]> {
    const today = options.today ?? todayIso();
    const templates = (await listAllInvoiceTemplates())
      .filter((t) => options.thirdpartyId === undefined || Number(t.socid) === options.thirdpartyId);
    const items: DueRunItem[] = [];

    for (const template of templates) {
      const base = { templateId: template.id, title: template.title, thirdpartyId: Number(template.socid), dueDate: templateDueDate(template) };
      const skip = templateSkipReason(template, today);
      if (skip) { items.push({ ...base, outcome: skip }); continue; }
      if (await this.alreadyGenerated(template)) { items.push({ ...base, outcome: "already_generated" }); continue; }
      if (options.dryRun) { items.push({ ...base, outcome: "would_generate" }); continue; }

      const result = await this.generateFrom(template, { date: today, validate: options.validate, allowDuplicate: true });
      items.push("success" in result
        ? { ...base, outcome: "generated", invoiceId: result.invoiceId }
        : { ...base, outcome: "failed", message: result.message });
    }
    return items;
  }
}

