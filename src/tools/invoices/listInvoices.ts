import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { listInvoices } from "../../dolibarr/invoices.js";
import { listSupplierInvoices } from "../../dolibarr/supplierInvoices.js";
import { invoiceStatusLabel } from "../../dolibarr/statusLabels.js";
import { registerJsonTool } from "../shared/registerJsonTool.js";
import { serializeInvoiceSearchSummary, serializeSupplierInvoiceSearchSummary } from "../shared/serializers.js";
import { dolibarrId } from "../shared/normalization.js";
import { resolveMissingThirdpartyNames } from "../shared/thirdpartyNames.js";
import { paginationSchema, thirdpartyFilterSchema, dateRangeSchema, dateRangeError, dateFilters, listWindow, listResponse } from "../shared/listing.js";

const statuses = { draft: 0, validated: 1, paid: 2, cancelled: 3 };

const clientInvoiceList = {
  collection: "invoices",
  fetch: listInvoices,
  serialize: serializeInvoiceSearchSummary,
  params: { withLines: "false" },
};

const supplierInvoiceList = {
  collection: "supplier_invoices",
  fetch: listSupplierInvoices,
  serialize: serializeSupplierInvoiceSearchSummary,
  params: {},
};

function registerInvoiceList(
  server: McpServer,
  name: string,
  description: string,
  options: typeof clientInvoiceList | typeof supplierInvoiceList,
): void {
  registerJsonTool(server, name, {
    description,
    annotations: { readOnlyHint: true },
    pretty: true,
    inputSchema: {
      ...thirdpartyFilterSchema, ...dateRangeSchema, ...paginationSchema,
      status: z.enum(["draft", "validated", "paid", "cancelled"]).optional(),
    },
  }, async (args) => {
    const error = dateRangeError(args);
    if (error) return error;
    const filters = dateFilters("t.datef", args);
    if (args.status) filters.push(`(t.fk_statut:=:${statuses[args.status]})`);
    const { rows, hasMore } = await listWindow(options.fetch, {
      ...options.params,
      ...(args.thirdparty_id !== undefined ? { thirdparty_ids: String(args.thirdparty_id) } : {}),
      ...(filters.length ? { sqlfilters: filters.join(" AND ") } : {}),
    }, args.limit, args.offset);
    const names = await resolveMissingThirdpartyNames(rows.map((row) => dolibarrId(row.socid)));
    return listResponse(options.collection, rows.map((row) => ({
      ...options.serialize(row, invoiceStatusLabel(row.statut) ?? "unknown", names),
      thirdparty_id: dolibarrId(row.socid),
    })), args.limit, args.offset, hasMore);
  });
}

export function registerListClientInvoices(server: McpServer): void {
  registerInvoiceList(
    server, "list_client_invoices",
    "List sales invoices issued to clients. Filter by client ID, status, or inclusive invoice dates.",
    clientInvoiceList,
  );
  registerInvoiceList(
    server, "list_invoices",
    "Legacy alias for list_client_invoices, which lists sales invoices issued to clients. Prefer list_client_invoices.",
    clientInvoiceList,
  );
}

export function registerListSupplierInvoices(server: McpServer): void {
  registerInvoiceList(
    server, "list_supplier_invoices",
    "List purchase invoices received from suppliers. Filter by supplier ID, status, or inclusive invoice dates.",
    supplierInvoiceList,
  );
}
