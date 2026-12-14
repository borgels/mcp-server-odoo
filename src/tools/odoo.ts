import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  CREATE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../odoo/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../odoo/audit.js';
import { READ_METHODS, readOnlyClient, type UpstreamClient } from '../odoo/client.js';
import type { ActAs } from '../act-as.js';
import { formatUnknownError, type SecretRedactor } from '../errors.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, type BatchOutcome } from '../batch.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  currentActAs,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  validatePolicyConfig,
} from '../odoo/policy.js';
import { dateInput, idInput, idsInput, limitInput, offsetInput, personUid, shortText } from '../odoo/records.js';
import { domainInput, fieldName, modelName, valuesInput } from '../odoo/guard.js';
import {
  checkConnection,
  connectionShape,
  countRecords,
  createRecord,
  deleteRecords,
  describeModel,
  describeModelShape,
  findUsers,
  listModels,
  listMyActivities,
  ACTIVITY_AREAS,
  logAreaNote,
  logNote,
  markActivityDone,
  markAreaActivityDone,
  scheduleAreaActivity,
  type ActivityArea,
  modelListShape,
  readRecords,
  scheduleActivity,
  searchRecords,
  archiveRecords,
  activityListShape,
  updateRecords,
  userListShape,
} from '../odoo/generic.js';
import { createPartner, findPartners, getPartner, partnerListShape, partnerShape, partnerValues, updatePartner } from '../odoo/partners.js';
import {
  addSaleOrderLines,
  cancelSaleOrder,
  confirmSaleOrder,
  createQuotation,
  deleteDraftQuotation,
  getSaleOrder,
  invoiceSaleOrders,
  listSaleOrders,
  orderLineInput,
  saleOrderDetailShape,
  saleOrderListShape,
  saleStateInput,
  salesSummary,
  salesSummaryShape,
  updateQuotation,
} from '../odoo/sales.js';
import {
  addInvoiceLines,
  agedBalance,
  creditInvoice,
  invoiceSummary,
  invoiceSummaryShape,
  agedShape,
  createInvoice,
  deleteDraftInvoice,
  getInvoice,
  invoiceDetailShape,
  invoiceLineInput,
  invoiceListShape,
  invoiceShape,
  journalListShape,
  listInvoices,
  listPaymentJournals,
  listTaxes,
  moveTypeInput,
  CUSTOMER_MOVE_TYPES,
  customerMoveTypeInput,
  postInvoices,
  registerPayment,
  taxListShape,
  updateDraftInvoice,
} from '../odoo/accounting.js';
import {
  addPurchaseLines,
  billPurchaseOrder,
  cancelPurchaseOrder,
  confirmPurchaseOrder,
  createRfq,
  deleteDraftPurchaseOrder,
  getPurchaseOrder,
  listPurchaseOrders,
  purchaseDetailShape,
  purchaseLineInput,
  purchaseListShape,
  purchaseStateInput,
} from '../odoo/purchase.js';
import {
  cancelTransfer,
  createProduct,
  findProducts,
  getTransfer,
  listTransfers,
  productListShape,
  productShape,
  productValues,
  setTransferQuantities,
  stockOnHand,
  stockShape,
  transferDetailShape,
  transferListShape,
  updateProduct,
  validateTransfer,
} from '../odoo/inventory.js';
import {
  createLead,
  crmStagesShape,
  getLead,
  leadListShape,
  leadShape,
  leadValues,
  listCrmStages,
  listLeads,
  markLeadLost,
  markLeadWon,
  pipelineShape,
  pipelineSummary,
  updateLead,
} from '../odoo/crm.js';
import {
  createTask,
  deleteTimesheet,
  getTask,
  hoursSummary,
  hoursSummaryShape,
  listProjects,
  listTaskStages,
  listTasks,
  listTimesheets,
  logTimesheet,
  logTimesheets,
  projectListShape,
  taskDetailShape,
  taskListShape,
  taskStagesShape,
  taskValues,
  timesheetListShape,
  timesheetRow,
  timesheetShape,
  updateTask,
  updateTimesheet,
} from '../odoo/project.js';
import {
  approveTimeOff,
  createMyExpense,
  deleteMyDraftExpense,
  departmentListShape,
  employeeListShape,
  expenseCategoriesShape,
  expenseListShape,
  expenseShape,
  leaveListShape,
  leaveShape,
  leaveTypesShape,
  listDepartments,
  listEmployees,
  listExpenseCategories,
  listExpenses,
  listLeaveTypes,
  myTimeOffBalance,
  timeOffBalanceShape,
  listMyTimeOff,
  listTimeOff,
  refuseTimeOff,
  requestTimeOff,
  withdrawMyTimeOff,
} from '../odoo/hr.js';
import { refShape } from '../odoo/records.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof CREATE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (OdooClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`odoo_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps the vendor's response
   * into exactly this shape (src/odoo/invoices.ts has the conventions for amounts and dates). Declared on the MCP
   * server's tool and in the gateway catalog; an answer that does not fit is never refused, it goes on as text only
   * (mcpToolResult). Leave it out for a tool that passes the vendor's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input (a generic get-by-path, a raw query).
   * Published as `broad` in the gateway catalog, so a host that grants tools
   * per role gives it only to roles that may read everything. Default false.
   */
  broad?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids and numbers, never
   * free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /**
   * The business functions the tool carries out against the vendor's API (src/functions.ts), published as `functions`
   * in the gateway catalog so a host can warn about segregation of duties. A read tool has `[]`. A write tool that
   * carries out none of them also has `[]`, with a comment saying so. A tool that does two (creates a supplier and sets
   * its bank details) names both.
   */
  functions: readonly FunctionId[];
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  /**
   * True when the handler needs the person's own Odoo user (their own leave, tasks, activities): the call then reads
   * the key's user first and passes its id as `ctx.uid`. With the host's `actAs`, every call checks that the key is
   * the person's own (an Odoo key always acts as its own user).
   */
  person?: boolean;
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>, ctx: { uid: number | undefined }) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  // Every tool may also go through the older JSON-RPC (Odoo 17 and 18), which has one path for every method.
  const jsonRpc: UpstreamOperation = {
    access: definition.upstream.some(operation => operation.access === 'write') ? 'write' : 'read',
    method: 'POST',
    path: '/jsonrpc',
  };
  const upstream = definition.upstream.some(operation => operation.path.startsWith('/json/2/'))
    ? [...definition.upstream, jsonRpc]
    : definition.upstream;
  return {
    ...definition,
    upstream,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

/** One Odoo method as an upstream operation: JSON-2's path (the older JSON-RPC goes to /jsonrpc, added to every tool). */
function op(model: string, method: string): UpstreamOperation {
  return { access: READ_METHODS.has(method) ? 'read' : 'write', method: 'POST', path: `/json/2/${model}/${method}` };
}
const reads = (model: string, ...methods: string[]) => methods.map(method => op(model, method));
const USER = op('res.users', 'context_get');

const READ = READ_TOOL_ANNOTATIONS;
const CREATE = CREATE_TOOL_ANNOTATIONS;
const WRITE = WRITE_TOOL_ANNOTATIONS;

const listInput = { limit: limitInput, offset: offsetInput };
const lines = <T extends z.ZodType>(row: T, max = 100) => z.array(row).min(1).max(max);

const AREA_WORDS: Record<ActivityArea, { word: string; title: string; records: string }> = {
  sales: { word: 'sales', title: 'sales', records: 'a quotation, a sales order or a lead' },
  accounting: { word: 'accounting', title: 'accounting', records: 'an invoice, credit note or bill' },
  purchase: { word: 'purchase', title: 'purchase and inventory', records: 'a purchase order, a transfer or a product' },
  project: { word: 'project', title: 'project', records: 'a project or a task' },
  hr: { word: 'hr', title: 'HR', records: 'a time off request or an expense' },
};

/**
 * The activity and note tools of one area: the model is one of the area's own, and an activity is marked done only when
 * it is on a record of the area. A role gets the tools of its own area, so no narrow role can plan, finish or note
 * anything on another area's records.
 */
function areaTools(area: ActivityArea): ToolDefinition[] {
  const { word, title, records: what } = AREA_WORDS[area];
  const models = ACTIVITY_AREAS[area];
  const areaModel = z.enum(models as unknown as [string, ...string[]]).describe(`One of ${models.join(', ')}.`);
  return [
    defineTool({
      name: `odoo_schedule_${word}_activity`,
      title: `Plan ${title} activity (Odoo)`,
      description: `Plan a to-do or call on ${what}, for yourself or a colleague.`,
      inputShape: {
        model: areaModel,
        recordId: idInput('record'),
        summary: shortText(300),
        deadline: dateInput.optional(),
        note: shortText(5000).optional(),
        assignToUserId: idInput('user').optional(),
        activityTypeId: idInput('activity type').optional(),
      },
      outputShape: { id: z.string() },
      annotations: CREATE,
      returnsUpstreamContent: false,
      summary: 'Planned the activity.',
      upstream: [op('ir.model', 'search_read'), op('mail.activity', 'create')],
      functions: [],
      handler: (client, input) => scheduleAreaActivity(client, area, input),
    }),
    defineTool({
      name: `odoo_mark_${word}_activity_done`,
      title: `Mark ${title} activity done (Odoo)`,
      description: `Mark a planned activity on ${what} done, with optional feedback. An activity on anything else is refused.`,
      inputShape: { activityId: idInput('activity'), feedback: shortText(2000).optional() },
      annotations: WRITE,
      returnsUpstreamContent: false,
      summary: 'Marked the activity done.',
      upstream: [op('mail.activity', 'read'), op('mail.activity', 'action_feedback')],
      functions: [],
      handler: (client, input) => markAreaActivityDone(client, area, input),
    }),
    defineTool({
      name: `odoo_log_${word}_note`,
      title: `Write ${title} note (Odoo)`,
      description: `Write an internal note in the chatter of ${what}. A note never goes to the customer or other outside followers; internal followers are told as each has chosen in Odoo.`,
      inputShape: { model: areaModel, recordId: idInput('record'), note: shortText(10_000) },
      outputShape: { id: z.string().nullable() },
      annotations: CREATE,
      returnsUpstreamContent: false,
      summary: 'Wrote the note.',
      upstream: models.map(model => op(model, 'message_post')),
      functions: [],
      handler: (client, input) => logAreaNote(client, area, input),
    }),
  ];
}

export const ODOO_TOOLS: ToolDefinition[] = [
  // --- Connection ---
  defineTool({
    name: 'odoo_check_connection',
    title: 'Check connection (Odoo)',
    description: "Check the key: who it belongs to, the user's companies and the Odoo version.",
    inputShape: {},
    outputShape: connectionShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Checked the connection.',
    upstream: [USER, op('res.users', 'read'), op('res.company', 'read'), { access: 'read', method: 'POST', path: '/web/webclient/version_info' }],
    functions: [],
    handler: client => checkConnection(client),
  }),
  defineTool({
    name: 'odoo_find_users',
    title: 'Find users (Odoo)',
    description: 'Find internal users by name, for assigning a task, a lead or an activity. Name and id only.',
    inputShape: { query: shortText(200).optional(), limit: limitInput },
    outputShape: userListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Found users.',
    upstream: [op('res.users', 'search_read')],
    functions: [],
    handler: (client, input) => findUsers(client, input),
  }),

  // --- Contacts ---
  defineTool({
    name: 'odoo_find_partners',
    title: 'Find customers and suppliers (Odoo)',
    description: 'Find contacts (customers, suppliers and their people) by name, email, VAT number or reference.',
    inputShape: {
      query: shortText(200).optional().describe('Name, email, VAT number or reference.'),
      kind: z.enum(['customer', 'supplier', 'any']).optional(),
      companiesOnly: z.boolean().optional(),
      ...listInput,
    },
    outputShape: partnerListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Found contacts.',
    upstream: [op('res.partner', 'search_read')],
    functions: [],
    handler: (client, input) => findPartners(client, input),
  }),
  defineTool({
    name: 'odoo_get_partner',
    title: 'Get contact (Odoo)',
    description: 'One contact with address, VAT number and whether it is a customer or supplier. Bank accounts are not shown.',
    inputShape: { partnerId: idInput('contact') },
    outputShape: { ...partnerShape.shape },
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the contact.',
    upstream: [op('res.partner', 'read')],
    functions: [],
    handler: (client, input) => getPartner(client, input),
  }),
  defineTool({
    name: 'odoo_create_partner',
    title: 'Create contact (Odoo)',
    description: 'Create a customer, supplier or person. Bank accounts are added in Odoo itself.',
    inputShape: partnerValues,
    outputShape: { ...partnerShape.shape },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the contact.',
    upstream: [op('res.country', 'search_read'), op('res.partner', 'create'), op('res.partner', 'read')],
    functions: ['supplier.create'],
    handler: (client, input) => createPartner(client, input),
  }),
  defineTool({
    name: 'odoo_update_partner',
    title: 'Update contact (Odoo)',
    description: "Change a contact's name, email, phone, address, VAT number or reference. Never bank accounts.",
    inputShape: { partnerId: idInput('contact'), ...partialOf(partnerValues) },
    outputShape: { ...partnerShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Updated the contact.',
    upstream: [op('res.country', 'search_read'), op('res.partner', 'write'), op('res.partner', 'read')],
    // Changing contact details is none of the business functions; bank details are never changed here.
    functions: [],
    handler: (client, input) => updatePartner(client, input),
  }),

  // --- Sales ---
  defineTool({
    name: 'odoo_list_sale_orders',
    title: 'List quotations and sales orders (Odoo)',
    description: 'Quotations and sales orders by state, customer, salesperson, period or number; also orders waiting to be invoiced.',
    inputShape: {
      state: z.array(saleStateInput).max(5).optional(),
      customerId: idInput('customer').optional(),
      salespersonId: idInput('salesperson user').optional(),
      from: dateInput.optional(),
      to: dateInput.optional(),
      query: shortText(200).optional().describe("Order number or the customer's reference."),
      toInvoice: z.boolean().optional().describe('Only orders with something to invoice.'),
      ...listInput,
    },
    outputShape: saleOrderListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed sales orders.',
    upstream: [op('sale.order', 'search_read')],
    functions: [],
    handler: (client, input) => listSaleOrders(client, input),
  }),
  defineTool({
    name: 'odoo_get_sale_order',
    title: 'Get sales order (Odoo)',
    description: 'One quotation or sales order with its lines: quantities ordered, delivered and invoiced.',
    inputShape: { orderId: idInput('sales order') },
    outputShape: saleOrderDetailShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the sales order.',
    upstream: [op('sale.order', 'read'), op('sale.order.line', 'read')],
    functions: [],
    handler: (client, input) => getSaleOrder(client, input),
  }),
  defineTool({
    name: 'odoo_sales_summary',
    title: 'Sales summary (Odoo)',
    description:
      'Order intake: confirmed sales orders (untaxed, in the order currency) in a period by month, customer or salesperson. For invoiced revenue use invoice_summary.',
    inputShape: { from: dateInput, to: dateInput, groupBy: z.enum(['month', 'customer', 'salesperson']).optional() },
    outputShape: salesSummaryShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Summed up sales.',
    upstream: [op('sale.order', 'search_read')],
    functions: [],
    handler: (client, input) => salesSummary(client, input),
  }),
  defineTool({
    name: 'odoo_invoice_summary',
    title: 'Revenue and spend (Odoo)',
    description:
      "Invoiced revenue (side: sales) or spend (side: purchases) in a period, from Odoo's invoice analysis: posted invoices, untaxed, in the company's currency, credit notes subtracted, by month, partner, salesperson, product or category. Mind the company's fiscal year (check_connection).",
    inputShape: {
      side: z.enum(['sales', 'purchases']),
      from: dateInput,
      to: dateInput,
      groupBy: z.enum(['month', 'partner', 'salesperson', 'product', 'category']).optional(),
    },
    outputShape: invoiceSummaryShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Summed up invoices.',
    upstream: [op('account.invoice.report', 'search_read')],
    functions: [],
    handler: (client, input) => invoiceSummary(client, input),
  }),
  defineTool({
    name: 'odoo_create_quotation',
    title: 'Create quotation (Odoo)',
    description: 'Create a quotation for a customer with product lines. It is not sent or confirmed.',
    inputShape: {
      customerId: idInput('customer'),
      lines: lines(orderLineInput),
      validUntil: dateInput.optional(),
      customerReference: shortText(200).optional(),
      note: shortText(5000).optional().describe('Terms and conditions on the quotation.'),
    },
    outputShape: saleOrderDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the quotation.',
    upstream: [op('sale.order', 'create'), op('sale.order', 'read'), op('sale.order.line', 'read')],
    // A quotation is none of the business functions.
    functions: [],
    handler: (client, input) => createQuotation(client, input),
  }),
  defineTool({
    name: 'odoo_add_sale_order_lines',
    title: 'Add lines to sales order (Odoo)',
    description: 'Add product lines to a quotation or sales order that is not cancelled or locked.',
    inputShape: { orderId: idInput('sales order'), lines: lines(orderLineInput) },
    outputShape: saleOrderDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Added the lines.',
    upstream: [op('sale.order', 'read'), op('sale.order', 'write'), op('sale.order.line', 'read')],
    // Adding lines is none of the business functions.
    functions: [],
    handler: (client, input) => addSaleOrderLines(client, input),
  }),
  defineTool({
    name: 'odoo_update_quotation',
    title: 'Update quotation (Odoo)',
    description: "Change a quotation's or order's validity date, the customer's reference, the promised delivery date or the terms.",
    inputShape: {
      orderId: idInput('sales order'),
      validUntil: dateInput.optional(),
      customerReference: shortText(200).optional(),
      deliveryDate: dateInput.optional(),
      note: shortText(5000).optional(),
    },
    outputShape: saleOrderDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Updated the order.',
    upstream: [op('sale.order', 'write'), op('sale.order', 'read'), op('sale.order.line', 'read')],
    // Changing an order is none of the business functions.
    functions: [],
    handler: (client, input) => updateQuotation(client, input),
  }),
  defineTool({
    name: 'odoo_confirm_sale_order',
    title: 'Confirm quotation (Odoo)',
    description: 'Confirm a quotation so it becomes a sales order (deliveries and invoicing follow in Odoo).',
    inputShape: { orderId: idInput('quotation') },
    outputShape: saleOrderDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Confirmed the order.',
    upstream: [op('sale.order', 'read'), op('sale.order', 'action_confirm'), op('sale.order.line', 'read')],
    // Confirming an order is none of the business functions.
    functions: [],
    handler: (client, input) => confirmSaleOrder(client, input),
  }),
  defineTool({
    name: 'odoo_cancel_sale_order',
    title: 'Cancel sales order (Odoo)',
    description: 'Cancel a quotation or sales order. Nothing is sent to the customer.',
    inputShape: { orderId: idInput('sales order') },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Cancelled the order.',
    upstream: [op('sale.order', 'read'), op('sale.order', 'action_cancel'), op('sale.order.line', 'read')],
    // Cancelling an order is none of the business functions.
    functions: [],
    handler: (client, input) => cancelSaleOrder(client, input),
  }),
  defineTool({
    name: 'odoo_invoice_sale_orders',
    title: 'Invoice sales orders (Odoo)',
    description: 'Create draft invoices for what is ready to invoice on confirmed sales orders. The invoices are not posted or sent.',
    inputShape: { orderIds: idsInput('sales order', 50) },
    outputShape: {
      invoices: z.array(
        z.object({ id: z.string(), number: z.string().nullable(), state: z.string().nullable(), customer: refShape, currency: z.string().nullable(), total: z.string().nullable() }).strict(),
      ),
    },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the draft invoices.',
    upstream: [op('sale.advance.payment.inv', 'create'), op('sale.advance.payment.inv', 'create_invoices'), op('sale.order', 'read'), op('account.move', 'read')],
    // Draft invoices are not issued: posting them is odoo_post_invoices.
    functions: [],
    handler: (client, input) => invoiceSaleOrders(client, input),
  }),
  defineTool({
    name: 'odoo_delete_draft_quotation',
    title: 'Delete draft quotation (Odoo)',
    description: 'Delete a quotation that was never sent or confirmed. Checked right before deleting; otherwise cancel it.',
    inputShape: { orderId: idInput('quotation') },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Deleted the quotation.',
    upstream: [op('sale.order', 'read'), op('mail.message', 'search_count'), op('sale.order', 'unlink')],
    // Deleting a draft is none of the business functions.
    functions: [],
    handler: (client, input) => deleteDraftQuotation(client, input),
  }),

  // --- Invoicing and accounting ---
  defineTool({
    name: 'odoo_list_invoices',
    title: 'List invoices and bills (Odoo)',
    description:
      'Customer invoices and credit notes (default), or vendor bills, by state (default posted), payment, partner, invoice date, due date or number; overdue ones with overdue: true.',
    inputShape: {
      types: z.array(moveTypeInput).max(4).optional().describe('Default out_invoice and out_refund. in_invoice and in_refund are vendor bills and refunds.'),
      state: z.array(z.enum(['draft', 'posted', 'cancel'])).max(3).optional().describe('Default posted.'),
      paymentState: z.array(z.enum(['not_paid', 'in_payment', 'paid', 'partial', 'reversed'])).max(5).optional(),
      partnerId: idInput('customer or supplier').optional(),
      overdue: z.boolean().optional(),
      from: dateInput.optional().describe('Invoice date from.'),
      to: dateInput.optional(),
      dueFrom: dateInput.optional().describe('Due date from, such as what falls due in the coming week.'),
      dueTo: dateInput.optional(),
      query: shortText(200).optional().describe('Number, reference or payment reference.'),
      ...listInput,
    },
    outputShape: invoiceListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed invoices.',
    upstream: [op('account.move', 'search_read')],
    functions: [],
    handler: (client, input) => listInvoices(client, input),
  }),
  defineTool({
    name: 'odoo_get_invoice',
    title: 'Get invoice or bill (Odoo)',
    description: 'One invoice, credit note or vendor bill with its lines, totals, due date and what is still unpaid.',
    inputShape: { invoiceId: idInput('invoice') },
    outputShape: invoiceDetailShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the invoice.',
    upstream: [op('account.move', 'read'), op('account.move.line', 'read')],
    functions: [],
    handler: (client, input) => getInvoice(client, input),
  }),
  defineTool({
    name: 'odoo_list_customer_invoices',
    title: 'List customer invoices (Odoo)',
    description:
      'Customer invoices and credit notes only, never vendor bills, by state (default posted), payment, customer, invoice date, due date or number; overdue ones with overdue: true.',
    inputShape: {
      types: z.array(customerMoveTypeInput).max(2).optional().describe('Default out_invoice and out_refund.'),
      state: z.array(z.enum(['draft', 'posted', 'cancel'])).max(3).optional().describe('Default posted.'),
      paymentState: z.array(z.enum(['not_paid', 'in_payment', 'paid', 'partial', 'reversed'])).max(5).optional(),
      partnerId: idInput('customer').optional(),
      overdue: z.boolean().optional(),
      from: dateInput.optional().describe('Invoice date from.'),
      to: dateInput.optional(),
      dueFrom: dateInput.optional().describe('Due date from.'),
      dueTo: dateInput.optional(),
      query: shortText(200).optional().describe('Number, reference or payment reference.'),
      ...listInput,
    },
    outputShape: invoiceListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed customer invoices.',
    upstream: [op('account.move', 'search_read')],
    functions: [],
    handler: (client, input) => listInvoices(client, { ...input, types: input.types?.length ? input.types : [...CUSTOMER_MOVE_TYPES] }),
  }),
  defineTool({
    name: 'odoo_get_customer_invoice',
    title: 'Get customer invoice (Odoo)',
    description: 'One customer invoice or credit note with its lines, totals, due date and what is still unpaid. A vendor bill is refused.',
    inputShape: { invoiceId: idInput('invoice') },
    outputShape: invoiceDetailShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the invoice.',
    upstream: [op('account.move', 'read'), op('account.move.line', 'read')],
    functions: [],
    handler: (client, input) => getInvoice(client, input, true),
  }),
  defineTool({
    name: 'odoo_receivables',
    title: 'Who owes us money (Odoo)',
    description: "Open customer invoices by customer and by days past due (not due, 1-30, 31-60, 61-90, over 90), in the company's currency.",
    inputShape: { partnerId: idInput('customer').optional(), overdueOnly: z.boolean().optional() },
    outputShape: agedShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Summed up receivables.',
    upstream: [op('account.move', 'search_read')],
    functions: [],
    handler: (client, input) => agedBalance(client, { ...input, side: 'receivable' }),
  }),
  defineTool({
    name: 'odoo_payables',
    title: 'What we owe suppliers (Odoo)',
    description: "Open vendor bills by supplier and by days past due, in the company's currency.",
    inputShape: { partnerId: idInput('supplier').optional(), overdueOnly: z.boolean().optional() },
    outputShape: agedShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Summed up payables.',
    upstream: [op('account.move', 'search_read')],
    functions: [],
    handler: (client, input) => agedBalance(client, { ...input, side: 'payable' }),
  }),
  defineTool({
    name: 'odoo_list_taxes',
    title: 'List taxes (Odoo)',
    description: 'The taxes for sales or purchases, so an invoice line can name its tax.',
    inputShape: { use: z.enum(['sale', 'purchase']).optional() },
    outputShape: taxListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed taxes.',
    upstream: [op('account.tax', 'search_read')],
    functions: [],
    handler: (client, input) => listTaxes(client, input),
  }),
  defineTool({
    name: 'odoo_list_payment_journals',
    title: 'List bank and cash journals (Odoo)',
    description: 'The bank and cash journals a payment can be registered in. Names only, no account numbers.',
    inputShape: {},
    outputShape: journalListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed journals.',
    upstream: [op('account.journal', 'search_read')],
    functions: [],
    handler: client => listPaymentJournals(client),
  }),
  defineTool({
    name: 'odoo_create_invoice',
    title: 'Create draft invoice or bill (Odoo)',
    description:
      'Create a draft customer invoice, credit note, vendor bill or vendor refund with lines. Nothing is posted or sent; the bank account of a bill is never set here.',
    inputShape: {
      type: moveTypeInput,
      partnerId: idInput('customer or supplier'),
      lines: lines(invoiceLineInput),
      invoiceDate: dateInput.optional(),
      dueDate: dateInput.optional(),
      reference: shortText(200).optional().describe("The supplier's bill number, or the customer's reference."),
      paymentReference: shortText(200).optional(),
      currencyCode: z.string().regex(/^[A-Za-z]{3}$/).optional(),
    },
    outputShape: invoiceDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the draft.',
    upstream: [op('res.currency', 'search_read'), op('account.move', 'create'), op('account.move', 'read'), op('account.move.line', 'read')],
    // A draft is not issued or posted: that is odoo_post_invoices.
    functions: [],
    handler: (client, input) => createInvoice(client, input),
  }),
  defineTool({
    name: 'odoo_add_invoice_lines',
    title: 'Add lines to draft invoice (Odoo)',
    description: 'Add lines to a draft invoice, credit note or bill.',
    inputShape: { invoiceId: idInput('draft invoice'), lines: lines(invoiceLineInput) },
    outputShape: invoiceDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Added the lines.',
    upstream: [op('account.move', 'read'), op('account.move', 'write'), op('account.move.line', 'read')],
    // Changing a draft is none of the business functions.
    functions: [],
    handler: (client, input) => addInvoiceLines(client, input),
  }),
  defineTool({
    name: 'odoo_update_draft_invoice',
    title: 'Update draft invoice (Odoo)',
    description: "Change a draft's dates, references or partner. A posted invoice is corrected with a credit note.",
    inputShape: {
      invoiceId: idInput('draft invoice'),
      invoiceDate: dateInput.optional(),
      dueDate: dateInput.optional(),
      reference: shortText(200).optional(),
      paymentReference: shortText(200).optional(),
      partnerId: idInput('customer or supplier').optional(),
    },
    outputShape: invoiceDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Updated the draft.',
    upstream: [op('account.move', 'read'), op('account.move', 'write'), op('account.move.line', 'read')],
    // Changing a draft is none of the business functions.
    functions: [],
    handler: (client, input) => updateDraftInvoice(client, input),
  }),
  defineTool({
    name: 'odoo_post_invoices',
    title: 'Post invoices and bills (Odoo)',
    description: 'Post (confirm) draft invoices, credit notes or bills: they get their number and are booked. Nothing is sent.',
    inputShape: { invoiceIds: idsInput('draft invoice', 50) },
    outputShape: { invoices: z.array(invoiceShape) },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Posted.',
    upstream: [op('account.move', 'read'), op('account.move', 'action_post')],
    functions: ['ledger.post', 'invoice.issue', 'credit_note.issue'],
    handler: (client, input) => postInvoices(client, input),
  }),
  defineTool({
    name: 'odoo_credit_invoice',
    title: 'Credit an invoice (Odoo)',
    description:
      'Make a draft credit note for a whole posted invoice or bill with a reason, as the Credit Note button in Odoo. Change it and post it afterwards; nothing is sent and no money moves.',
    inputShape: { invoiceId: idInput('posted invoice or bill'), reason: shortText(500), date: dateInput.optional().describe('Credit note date; default today.') },
    outputShape: { creditNotes: z.array(invoiceShape) },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Made a credit note.',
    upstream: [op('account.move', 'read'), op('account.move.reversal', 'create'), op('account.move.reversal', 'refund_moves'), op('account.move', 'write')],
    functions: [],
    handler: (client, input) => creditInvoice(client, input),
  }),
  defineTool({
    name: 'odoo_register_payment',
    title: 'Register payment (Odoo)',
    description:
      "Register in the books that posted invoices or bills are paid (fully, or the amount given), as the Register Payment button. Always with Odoo's manual payment method: no money is moved, no saved card is charged, and the receiving bank account is never chosen. Refused when the journal has only a payment provider's method.",
    inputShape: {
      invoiceIds: idsInput('posted invoice', 50),
      paymentDate: dateInput.optional(),
      amount: z.number().finite().positive().max(1e12).optional().describe('Left out: the full amount due.'),
      journalId: idInput('bank or cash journal').optional().describe('From list_payment_journals; left out, Odoo picks the default.'),
      memo: shortText(200).optional(),
    },
    outputShape: { invoices: z.array(invoiceShape) },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Registered the payment.',
    upstream: [
      op('account.move', 'read'),
      op('account.payment.register', 'fields_get'),
      op('account.payment.register', 'create'),
      op('account.payment.register', 'read'),
      op('account.payment.method.line', 'read'),
      op('account.payment.register', 'write'),
      op('account.payment.register', 'action_create_payments'),
    ],
    functions: ['payment.register'],
    handler: (client, input) => registerPayment(client, input),
  }),
  defineTool({
    name: 'odoo_delete_draft_invoice',
    title: 'Delete draft invoice (Odoo)',
    description: 'Delete a draft invoice or bill that was never posted or sent. Checked right before deleting.',
    inputShape: { invoiceId: idInput('draft invoice') },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Deleted the draft.',
    upstream: [op('account.move', 'read'), op('mail.message', 'search_count'), op('account.move', 'unlink')],
    // Deleting a draft is none of the business functions.
    functions: [],
    handler: (client, input) => deleteDraftInvoice(client, input),
  }),

  // --- Purchase ---
  defineTool({
    name: 'odoo_list_purchase_orders',
    title: 'List purchase orders (Odoo)',
    description: 'Requests for quotation and purchase orders by state, supplier, period or number; also orders waiting for bills.',
    inputShape: {
      state: z.array(purchaseStateInput).max(6).optional(),
      supplierId: idInput('supplier').optional(),
      from: dateInput.optional(),
      to: dateInput.optional(),
      query: shortText(200).optional(),
      toBill: z.boolean().optional(),
      ...listInput,
    },
    outputShape: purchaseListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed purchase orders.',
    upstream: [op('purchase.order', 'fields_get'), op('purchase.order', 'search_read')],
    functions: [],
    handler: (client, input) => listPurchaseOrders(client, input),
  }),
  defineTool({
    name: 'odoo_get_purchase_order',
    title: 'Get purchase order (Odoo)',
    description: 'One purchase order with its lines: quantities ordered, received and billed.',
    inputShape: { orderId: idInput('purchase order') },
    outputShape: purchaseDetailShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the purchase order.',
    upstream: [op('purchase.order', 'fields_get'), op('purchase.order', 'read'), op('purchase.order.line', 'read')],
    functions: [],
    handler: (client, input) => getPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'odoo_create_rfq',
    title: 'Create request for quotation (Odoo)',
    description: 'Create a request for quotation to a supplier with product lines. It is not sent or confirmed.',
    inputShape: { supplierId: idInput('supplier'), lines: lines(purchaseLineInput), supplierReference: shortText(200).optional(), note: shortText(5000).optional() },
    outputShape: purchaseDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the request for quotation.',
    upstream: [op('purchase.order', 'create'), op('purchase.order', 'fields_get'), op('purchase.order', 'read'), op('purchase.order.line', 'read')],
    // A request for quotation is none of the business functions.
    functions: [],
    handler: (client, input) => createRfq(client, input),
  }),
  defineTool({
    name: 'odoo_add_purchase_lines',
    title: 'Add lines to purchase order (Odoo)',
    description: 'Add product lines to a request for quotation or purchase order that is not cancelled or locked.',
    inputShape: { orderId: idInput('purchase order'), lines: lines(purchaseLineInput) },
    outputShape: purchaseDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Added the lines.',
    upstream: [op('purchase.order', 'read'), op('purchase.order', 'write'), op('purchase.order', 'fields_get'), op('purchase.order.line', 'read')],
    // Adding lines is none of the business functions.
    functions: [],
    handler: (client, input) => addPurchaseLines(client, input),
  }),
  defineTool({
    name: 'odoo_confirm_purchase_order',
    title: 'Confirm purchase order (Odoo)',
    description: "Confirm a request for quotation as a purchase order. Above the company's approval limit it waits for a manager in Odoo.",
    inputShape: { orderId: idInput('request for quotation') },
    outputShape: purchaseDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Confirmed the purchase order.',
    upstream: [op('purchase.order', 'read'), op('purchase.order', 'button_confirm'), op('purchase.order', 'fields_get'), op('purchase.order.line', 'read')],
    // Ordering from a supplier is none of the business functions (paying the bill is).
    functions: [],
    handler: (client, input) => confirmPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'odoo_cancel_purchase_order',
    title: 'Cancel purchase order (Odoo)',
    description: 'Cancel a request for quotation or purchase order. Nothing is sent to the supplier.',
    inputShape: { orderId: idInput('purchase order') },
    outputShape: purchaseDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Cancelled the purchase order.',
    upstream: [op('purchase.order', 'button_cancel'), op('purchase.order', 'fields_get'), op('purchase.order', 'read'), op('purchase.order.line', 'read')],
    // Cancelling an order is none of the business functions.
    functions: [],
    handler: (client, input) => cancelPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'odoo_bill_purchase_order',
    title: 'Create bill from purchase order (Odoo)',
    description: 'Create the draft vendor bill for a confirmed purchase order, as the Create Bill button. It is not posted.',
    inputShape: { orderId: idInput('purchase order') },
    outputShape: {
      bills: z.array(z.object({ id: z.string(), number: z.string().nullable(), state: z.string().nullable(), currency: z.string().nullable(), total: z.string().nullable() }).strict()),
    },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the draft bill.',
    upstream: [op('purchase.order', 'read'), op('purchase.order', 'action_create_invoice'), op('account.move', 'read')],
    // A draft bill is not posted or approved.
    functions: [],
    handler: (client, input) => billPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'odoo_delete_draft_purchase_order',
    title: 'Delete draft request for quotation (Odoo)',
    description: 'Delete a request for quotation that was never sent. Checked right before deleting; otherwise cancel it.',
    inputShape: { orderId: idInput('request for quotation') },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Deleted the request for quotation.',
    upstream: [op('purchase.order', 'read'), op('mail.message', 'search_count'), op('purchase.order', 'unlink')],
    // Deleting a draft is none of the business functions.
    functions: [],
    handler: (client, input) => deleteDraftPurchaseOrder(client, input),
  }),

  // --- Products and inventory ---
  defineTool({
    name: 'odoo_find_products',
    title: 'Find products (Odoo)',
    description: 'Find products by name, internal reference or barcode, with sales price and cost.',
    inputShape: { query: shortText(200).optional(), saleable: z.boolean().optional(), purchasable: z.boolean().optional(), ...listInput },
    outputShape: productListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Found products.',
    upstream: [op('product.product', 'search_read')],
    functions: [],
    handler: (client, input) => findProducts(client, input),
  }),
  defineTool({
    name: 'odoo_create_product',
    title: 'Create product (Odoo)',
    description: 'Create a product with reference, barcode, sales price and cost.',
    inputShape: productValues,
    outputShape: { ...productShape.shape },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the product.',
    upstream: [op('product.product', 'create'), op('product.product', 'read')],
    // Creating a product is none of the business functions.
    functions: [],
    handler: (client, input) => createProduct(client, input),
  }),
  defineTool({
    name: 'odoo_update_product',
    title: 'Update product (Odoo)',
    description: "Change a product's name, reference, barcode, sales price, cost, or whether it can be sold or purchased.",
    inputShape: { productId: idInput('product'), ...partialOf(productValues) },
    outputShape: { ...productShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Updated the product.',
    upstream: [op('product.product', 'write'), op('product.product', 'read')],
    // Changing a product is none of the business functions.
    functions: [],
    handler: (client, input) => updateProduct(client, input),
  }),
  defineTool({
    name: 'odoo_stock_on_hand',
    title: 'Stock on hand (Odoo)',
    description: 'What is in stock per product, location and lot: on hand, reserved and available.',
    inputShape: { productId: idInput('product').optional(), query: shortText(200).optional(), locationId: idInput('location').optional() },
    outputShape: stockShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Read the stock.',
    upstream: [op('stock.quant', 'search_read')],
    functions: [],
    handler: (client, input) => stockOnHand(client, input),
  }),
  defineTool({
    name: 'odoo_list_transfers',
    title: 'List receipts and deliveries (Odoo)',
    description: 'Receipts, deliveries and internal transfers by kind, state, partner or source document; late ones with late: true.',
    inputShape: {
      kind: z.enum(['incoming', 'outgoing', 'internal']).optional(),
      state: z.array(z.enum(['draft', 'waiting', 'confirmed', 'assigned', 'done', 'cancel'])).max(6).optional(),
      partnerId: idInput('partner').optional(),
      source: shortText(200).optional().describe('The source document, such as a sales order number.'),
      late: z.boolean().optional(),
      ...listInput,
    },
    outputShape: transferListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed transfers.',
    upstream: [op('stock.picking', 'search_read')],
    functions: [],
    handler: (client, input) => listTransfers(client, input),
  }),
  defineTool({
    name: 'odoo_get_transfer',
    title: 'Get transfer (Odoo)',
    description: 'One receipt, delivery or internal transfer with its products and quantities.',
    inputShape: { transferId: idInput('transfer') },
    outputShape: transferDetailShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the transfer.',
    upstream: [op('stock.picking', 'read'), op('stock.move', 'read')],
    functions: [],
    handler: (client, input) => getTransfer(client, input),
  }),
  defineTool({
    name: 'odoo_set_transfer_quantities',
    title: 'Set picked quantities (Odoo)',
    description: 'Set the quantity actually picked or received on the moves of a transfer, before validating it.',
    inputShape: {
      transferId: idInput('transfer'),
      lines: lines(z.strictObject({ moveId: idInput('move (from get_transfer)'), quantity: z.number().finite().min(0).max(1e9) }), 200),
    },
    outputShape: transferDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Set the quantities.',
    upstream: [op('stock.picking', 'read'), op('stock.move', 'write'), op('stock.move', 'read')],
    // Stock quantities are none of the business functions.
    functions: [],
    handler: (client, input) => setTransferQuantities(client, input),
  }),
  defineTool({
    name: 'odoo_validate_transfer',
    title: 'Validate receipt or delivery (Odoo)',
    description:
      'Validate a transfer, as the Validate button. backorder true makes what is missing a new transfer, false drops it. When Odoo needs another step (lots, serial numbers), the answer says so.',
    inputShape: { transferId: idInput('transfer'), backorder: z.boolean().optional() },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Validated the transfer.',
    upstream: [op('stock.picking', 'read'), op('stock.picking', 'button_validate'), op('stock.move', 'read')],
    // Moving stock is none of the business functions.
    functions: [],
    handler: (client, input) => validateTransfer(client, input),
  }),
  defineTool({
    name: 'odoo_cancel_transfer',
    title: 'Cancel transfer (Odoo)',
    description: 'Cancel a receipt, delivery or internal transfer that is not done.',
    inputShape: { transferId: idInput('transfer') },
    outputShape: transferDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Cancelled the transfer.',
    upstream: [op('stock.picking', 'read'), op('stock.picking', 'action_cancel'), op('stock.move', 'read')],
    // Cancelling a transfer is none of the business functions.
    functions: [],
    handler: (client, input) => cancelTransfer(client, input),
  }),

  // --- CRM ---
  defineTool({
    name: 'odoo_list_leads',
    title: 'List leads and opportunities (Odoo)',
    description: 'Leads and opportunities by stage, salesperson (mine: true for your own), customer, text or expected closing.',
    inputShape: {
      type: z.enum(['lead', 'opportunity']).optional(),
      stageId: idInput('stage').optional(),
      salespersonId: idInput('salesperson user').optional(),
      mine: z.boolean().optional(),
      customerId: idInput('customer').optional(),
      query: shortText(200).optional(),
      closingBefore: dateInput.optional(),
      includeLost: z.boolean().optional(),
      ...listInput,
    },
    outputShape: leadListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Listed leads.',
    upstream: [USER, op('crm.lead', 'search_read')],
    functions: [],
    handler: (client, input, ctx) => listLeads(client, { ...input, uid: ctx.uid }),
  }),
  defineTool({
    name: 'odoo_get_lead',
    title: 'Get lead (Odoo)',
    description: 'One lead or opportunity.',
    inputShape: { leadId: idInput('lead') },
    outputShape: { ...leadShape.shape },
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the lead.',
    upstream: [op('crm.lead', 'read')],
    functions: [],
    handler: (client, input) => getLead(client, input),
  }),
  defineTool({
    name: 'odoo_pipeline_summary',
    title: 'Pipeline summary (Odoo)',
    description: 'Open opportunities by stage: how many, expected revenue and weighted revenue.',
    inputShape: { salespersonId: idInput('salesperson user').optional(), teamId: idInput('sales team').optional() },
    outputShape: pipelineShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Summed up the pipeline.',
    upstream: [op('crm.lead', 'search_read')],
    functions: [],
    handler: (client, input) => pipelineSummary(client, input),
  }),
  defineTool({
    name: 'odoo_list_crm_stages',
    title: 'List pipeline stages (Odoo)',
    description: "The pipeline's stages and the reasons a lead can be lost for.",
    inputShape: {},
    outputShape: crmStagesShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed stages.',
    upstream: [op('crm.stage', 'search_read'), op('crm.lost.reason', 'search_read')],
    functions: [],
    handler: client => listCrmStages(client),
  }),
  defineTool({
    name: 'odoo_create_lead',
    title: 'Create lead (Odoo)',
    description: 'Create a lead or opportunity.',
    inputShape: leadValues,
    outputShape: { ...leadShape.shape },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the lead.',
    upstream: [op('crm.lead', 'create'), op('crm.lead', 'read')],
    // A lead is none of the business functions.
    functions: [],
    handler: (client, input) => createLead(client, input),
  }),
  defineTool({
    name: 'odoo_update_lead',
    title: 'Update lead (Odoo)',
    description: 'Change a lead: stage, salesperson, expected revenue, probability, expected closing, contact details.',
    inputShape: { leadId: idInput('lead'), ...partialOf(leadValues) },
    outputShape: { ...leadShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Updated the lead.',
    upstream: [op('crm.lead', 'write'), op('crm.lead', 'read')],
    // Changing a lead is none of the business functions.
    functions: [],
    handler: (client, input) => updateLead(client, input),
  }),
  defineTool({
    name: 'odoo_mark_lead_won',
    title: 'Mark opportunity won (Odoo)',
    description: 'Mark an opportunity as won.',
    inputShape: { leadId: idInput('opportunity') },
    outputShape: { ...leadShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Marked won.',
    upstream: [op('crm.lead', 'action_set_won'), op('crm.lead', 'read')],
    // Winning a deal is none of the business functions.
    functions: [],
    handler: (client, input) => markLeadWon(client, input),
  }),
  defineTool({
    name: 'odoo_mark_lead_lost',
    title: 'Mark lead lost (Odoo)',
    description: 'Mark a lead or opportunity as lost, with a lost reason from list_crm_stages.',
    inputShape: { leadId: idInput('lead'), lostReasonId: idInput('lost reason').optional() },
    outputShape: { ...leadShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Marked lost.',
    upstream: [op('crm.lead', 'action_set_lost'), op('crm.lead', 'read')],
    // Losing a deal is none of the business functions.
    functions: [],
    handler: (client, input) => markLeadLost(client, input),
  }),

  // --- Projects and timesheets ---
  defineTool({
    name: 'odoo_list_projects',
    title: 'List projects (Odoo)',
    description: 'Projects by name, customer or manager.',
    inputShape: { query: shortText(200).optional(), customerId: idInput('customer').optional(), managerId: idInput('manager user').optional(), ...listInput },
    outputShape: projectListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed projects.',
    upstream: [op('project.project', 'search_read')],
    functions: [],
    handler: (client, input) => listProjects(client, input),
  }),
  defineTool({
    name: 'odoo_list_tasks',
    title: 'List tasks (Odoo)',
    description: 'Tasks by project, assignee (mine: true for your own), open or overdue.',
    inputShape: {
      projectId: idInput('project').optional(),
      assigneeId: idInput('user').optional(),
      mine: z.boolean().optional(),
      open: z.boolean().optional(),
      overdue: z.boolean().optional(),
      query: shortText(200).optional(),
      ...listInput,
    },
    outputShape: taskListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Listed tasks.',
    upstream: [USER, op('project.task', 'search_read')],
    functions: [],
    handler: (client, input, ctx) => listTasks(client, { ...input, uid: ctx.uid }),
  }),
  defineTool({
    name: 'odoo_get_task',
    title: 'Get task (Odoo)',
    description: 'One task with its description.',
    inputShape: { taskId: idInput('task') },
    outputShape: taskDetailShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Fetched the task.',
    upstream: [op('project.task', 'read')],
    functions: [],
    handler: (client, input) => getTask(client, input),
  }),
  defineTool({
    name: 'odoo_list_task_stages',
    title: 'List task stages (Odoo)',
    description: "The stages a project's tasks move through.",
    inputShape: { projectId: idInput('project').optional() },
    outputShape: taskStagesShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed stages.',
    upstream: [op('project.task.type', 'search_read')],
    functions: [],
    handler: (client, input) => listTaskStages(client, input),
  }),
  defineTool({
    name: 'odoo_create_task',
    title: 'Create task (Odoo)',
    description: 'Create a task in a project, with assignees, deadline and description.',
    inputShape: { ...taskValues, projectId: idInput('project') },
    outputShape: taskDetailShape,
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the task.',
    upstream: [op('project.task', 'create'), op('project.task', 'read')],
    // A task is none of the business functions.
    functions: [],
    handler: (client, input) => createTask(client, input),
  }),
  defineTool({
    name: 'odoo_update_task',
    title: 'Update task (Odoo)',
    description: 'Change a task: stage, assignees, deadline, priority, description, or mark it done.',
    inputShape: { taskId: idInput('task'), ...partialOf(taskValues) },
    outputShape: taskDetailShape,
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Updated the task.',
    upstream: [op('project.task', 'write'), op('project.task', 'read')],
    // Changing a task is none of the business functions.
    functions: [],
    handler: (client, input) => updateTask(client, input),
  }),
  defineTool({
    name: 'odoo_list_timesheets',
    title: 'List timesheets (Odoo)',
    description: 'Timesheet lines by period, project, task or employee (mine: true for your own), with the total hours.',
    inputShape: {
      from: dateInput.optional(),
      to: dateInput.optional(),
      projectId: idInput('project').optional(),
      taskId: idInput('task').optional(),
      employeeId: idInput('employee').optional(),
      mine: z.boolean().optional(),
      ...listInput,
    },
    outputShape: timesheetListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Listed timesheets.',
    upstream: [USER, op('account.analytic.line', 'search_read')],
    functions: [],
    handler: (client, input, ctx) => listTimesheets(client, { ...input, uid: ctx.uid }),
  }),
  defineTool({
    name: 'odoo_hours_summary',
    title: 'Hours per project (Odoo)',
    description: 'Hours logged in a period by project and employee.',
    inputShape: { from: dateInput, to: dateInput, projectId: idInput('project').optional() },
    outputShape: hoursSummaryShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Summed up hours.',
    upstream: [op('account.analytic.line', 'search_read')],
    functions: [],
    handler: (client, input) => hoursSummary(client, input),
  }),
  defineTool({
    name: 'odoo_log_timesheet',
    title: 'Log time (Odoo)',
    description: 'Log your own time on a project or task.',
    inputShape: timesheetRow.shape,
    outputShape: { ...timesheetShape.shape },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Logged the time.',
    upstream: [op('account.analytic.line', 'create'), op('account.analytic.line', 'read')],
    // Logging time is none of the business functions.
    functions: [],
    handler: (client, input) => logTimesheet(client, input),
  }),
  defineTool({
    name: 'odoo_log_timesheets',
    title: 'Log time in batch (Odoo)',
    description:
      'Log up to 100 lines of your own time in one call (a week, say). Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been logged). Repeat only rows that failed.',
    inputShape: { items: batchItems(timesheetRow, 100) },
    outputShape: batchOutputShape(),
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Logged the time.',
    upstream: [op('account.analytic.line', 'create')],
    batch: { maxItems: 100, itemLogFields: ['date', 'hours', 'projectId', 'taskId'] },
    // Logging time is none of the business functions.
    functions: [],
    handler: (client, input) => logTimesheets(client, input),
  }),
  defineTool({
    name: 'odoo_update_timesheet',
    title: 'Correct timesheet line (Odoo)',
    description: "Correct a timesheet line's date, hours, project, task or description. Only a line that is not invoiced or validated (approved); checked right before the change.",
    inputShape: { timesheetId: idInput('timesheet line'), ...partialOf(timesheetRow.shape) },
    outputShape: { ...timesheetShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    summary: 'Corrected the line.',
    upstream: [op('account.analytic.line', 'fields_get'), op('account.analytic.line', 'read'), op('account.analytic.line', 'write')],
    // Correcting time is none of the business functions.
    functions: [],
    handler: (client, input) => updateTimesheet(client, input),
  }),
  defineTool({
    name: 'odoo_delete_timesheet',
    title: 'Delete timesheet line (Odoo)',
    description: 'Delete a timesheet line that is not invoiced or validated. Checked right before deleting.',
    inputShape: { timesheetId: idInput('timesheet line') },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Deleted the line.',
    upstream: [op('account.analytic.line', 'fields_get'), op('account.analytic.line', 'read'), op('account.analytic.line', 'unlink')],
    // Deleting time is none of the business functions.
    functions: [],
    handler: (client, input) => deleteTimesheet(client, input),
  }),

  // --- Employees, time off and expenses ---
  defineTool({
    name: 'odoo_list_employees',
    title: 'List employees (Odoo)',
    description: 'Colleagues with job title, department, manager and work contact details. No private details.',
    inputShape: { query: shortText(200).optional(), departmentId: idInput('department').optional(), managerId: idInput('manager employee').optional(), ...listInput },
    outputShape: employeeListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed employees.',
    upstream: [op('hr.employee.public', 'search_read')],
    functions: [],
    handler: (client, input) => listEmployees(client, input),
  }),
  defineTool({
    name: 'odoo_list_departments',
    title: 'List departments (Odoo)',
    description: 'The departments with their manager and number of employees.',
    inputShape: {},
    outputShape: departmentListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed departments.',
    upstream: [op('hr.department', 'search_read')],
    functions: [],
    handler: client => listDepartments(client),
  }),
  defineTool({
    name: 'odoo_list_my_time_off',
    title: 'My time off (Odoo)',
    description: 'Your own time-off requests and approved leave, with their types.',
    inputShape: { from: dateInput.optional(), ...listInput },
    outputShape: leaveListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Listed your time off.',
    upstream: [USER, op('hr.leave', 'search_read')],
    functions: [],
    handler: (client, input, ctx) => listMyTimeOff(client, { ...input, uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_list_time_off',
    title: "Team's time off (Odoo)",
    description: "Leave of the colleagues you may see in Odoo (your team, or everyone for a time-off officer), and requests waiting for approval. The leave type is not shown.",
    inputShape: {
      toApprove: z.boolean().optional(),
      from: dateInput.optional(),
      to: dateInput.optional(),
      employeeId: idInput('employee').optional(),
      departmentId: idInput('department').optional(),
      ...listInput,
    },
    outputShape: leaveListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed time off.',
    upstream: [op('hr.leave', 'search_read')],
    functions: [],
    handler: (client, input) => listTimeOff(client, input),
  }),
  defineTool({
    name: 'odoo_list_leave_types',
    title: 'List leave types (Odoo)',
    description: 'The kinds of time off you can ask for.',
    inputShape: {},
    outputShape: leaveTypesShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed leave types.',
    upstream: [op('hr.leave.type', 'search_read')],
    functions: [],
    handler: client => listLeaveTypes(client),
  }),
  defineTool({
    name: 'odoo_my_time_off_balance',
    title: 'My time off balance (Odoo)',
    description: 'How much of each kind of time off you have left: allocated, taken and remaining, as Odoo counts it for you.',
    inputShape: {},
    outputShape: timeOffBalanceShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Read the time off balance.',
    upstream: [USER, op('hr.employee.public', 'search_read'), op('hr.leave.type', 'search_read')],
    functions: [],
    handler: (client, _input, ctx) => myTimeOffBalance(client, { uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_request_time_off',
    title: 'Ask for time off (Odoo)',
    description: 'Ask for time off for yourself. It goes to your approver in Odoo.',
    inputShape: { typeId: idInput('leave type'), from: dateInput, to: dateInput, note: shortText(500).optional() },
    outputShape: { ...leaveShape.shape },
    annotations: CREATE,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Asked for time off.',
    upstream: [USER, op('hr.leave', 'create'), op('hr.leave', 'read')],
    // Asking for time off is none of the business functions.
    functions: [],
    handler: (client, input, ctx) => requestTimeOff(client, { ...input, uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_withdraw_my_time_off',
    title: 'Withdraw time-off request (Odoo)',
    description: 'Withdraw your own time-off request while it is not yet approved.',
    inputShape: { leaveId: idInput('time-off request') },
    annotations: WRITE,
    returnsUpstreamContent: false,
    person: true,
    summary: 'Withdrew the request.',
    upstream: [USER, op('hr.leave', 'read'), op('mail.message', 'search_count'), op('hr.leave', 'unlink')],
    // Withdrawing a request is none of the business functions.
    functions: [],
    handler: (client, input, ctx) => withdrawMyTimeOff(client, { ...input, uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_approve_time_off',
    title: 'Approve time off (Odoo)',
    description: "Approve a colleague's time-off request. Never your own.",
    inputShape: { leaveId: idInput('time-off request') },
    outputShape: { ...leaveShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Approved the time off.',
    upstream: [USER, op('hr.leave', 'read'), op('hr.leave', 'action_approve'), op('hr.leave', 'action_validate')],
    // Approving leave is none of the business functions.
    functions: [],
    handler: (client, input, ctx) => approveTimeOff(client, { ...input, uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_refuse_time_off',
    title: 'Refuse time off (Odoo)',
    description: "Refuse a colleague's time-off request. Never your own.",
    inputShape: { leaveId: idInput('time-off request') },
    outputShape: { ...leaveShape.shape },
    annotations: WRITE,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Refused the time off.',
    upstream: [USER, op('hr.leave', 'read'), op('hr.leave', 'action_refuse')],
    // Refusing leave is none of the business functions.
    functions: [],
    handler: (client, input, ctx) => refuseTimeOff(client, { ...input, uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_list_expenses',
    title: 'List expenses (Odoo)',
    description: 'Expenses by state, employee or period (mine: true for your own). Read only: approving and paying is done in Odoo.',
    inputShape: {
      mine: z.boolean().optional(),
      state: z.array(z.enum(['draft', 'reported', 'submitted', 'approved', 'done', 'refused'])).max(6).optional(),
      employeeId: idInput('employee').optional(),
      from: dateInput.optional(),
      to: dateInput.optional(),
      ...listInput,
    },
    outputShape: expenseListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Listed expenses.',
    upstream: [USER, op('hr.expense', 'search_read')],
    functions: [],
    handler: (client, input, ctx) => listExpenses(client, { ...input, uid: ctx.uid }),
  }),
  defineTool({
    name: 'odoo_list_expense_categories',
    title: 'List expense categories (Odoo)',
    description: 'The categories an expense can be recorded in.',
    inputShape: {},
    outputShape: expenseCategoriesShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed categories.',
    upstream: [op('product.product', 'search_read')],
    functions: [],
    handler: client => listExpenseCategories(client),
  }),
  defineTool({
    name: 'odoo_create_my_expense',
    title: 'Record an expense (Odoo)',
    description: 'Record one of your own expenses as a draft. It is not submitted, approved or paid.',
    inputShape: {
      description: shortText(300),
      categoryId: idInput('expense category'),
      total: z.number().finite().positive().max(1e9).describe('The total paid, tax included.'),
      date: dateInput.optional(),
      paidByCompany: z.boolean().optional().describe('True when paid with a company card; default: paid by you, to be reimbursed.'),
    },
    outputShape: { ...expenseShape.shape },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Recorded the expense.',
    upstream: [op('hr.expense', 'create'), op('hr.expense', 'read')],
    // A draft expense is none of the business functions.
    functions: [],
    handler: (client, input) => createMyExpense(client, input),
  }),
  defineTool({
    name: 'odoo_delete_my_draft_expense',
    title: 'Delete my draft expense (Odoo)',
    description: 'Delete one of your own expenses while it is a draft.',
    inputShape: { expenseId: idInput('expense') },
    annotations: WRITE,
    returnsUpstreamContent: false,
    person: true,
    summary: 'Deleted the expense.',
    upstream: [USER, op('hr.expense', 'read'), op('hr.employee.public', 'read'), op('mail.message', 'search_count'), op('hr.expense', 'unlink')],
    // Deleting a draft is none of the business functions.
    functions: [],
    handler: (client, input, ctx) => deleteMyDraftExpense(client, { ...input, uid: ctx.uid! }),
  }),

  // --- Activities and notes ---
  defineTool({
    name: 'odoo_list_my_activities',
    title: 'My activities (Odoo)',
    description: 'Your planned activities (to-dos, calls, meetings) on any record, the earliest deadline first.',
    inputShape: { overdueOnly: z.boolean().optional(), ...listInput },
    outputShape: activityListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    person: true,
    summary: 'Listed your activities.',
    upstream: [USER, op('mail.activity', 'search_read')],
    functions: [],
    handler: (client, input, ctx) => listMyActivities(client, { ...input, uid: ctx.uid! }),
  }),
  defineTool({
    name: 'odoo_schedule_activity',
    title: 'Plan activity (Odoo)',
    description: 'Plan a to-do or call on a record (an order, invoice, lead, task), for yourself or a colleague.',
    inputShape: {
      model: modelName,
      recordId: idInput('record'),
      summary: shortText(300),
      deadline: dateInput.optional(),
      note: shortText(5000).optional(),
      assignToUserId: idInput('user').optional(),
      activityTypeId: idInput('activity type').optional(),
    },
    outputShape: { id: z.string() },
    annotations: CREATE,
    returnsUpstreamContent: false,
    summary: 'Planned the activity.',
    upstream: [op('ir.model', 'search_read'), op('mail.activity', 'create')],
    // An activity is none of the business functions.
    functions: [],
    handler: (client, input) => scheduleActivity(client, input),
  }),
  defineTool({
    name: 'odoo_mark_activity_done',
    title: 'Mark activity done (Odoo)',
    description: 'Mark a planned activity done, with optional feedback.',
    inputShape: { activityId: idInput('activity'), feedback: shortText(2000).optional() },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Marked the activity done.',
    upstream: [op('mail.activity', 'action_feedback')],
    // Finishing an activity is none of the business functions.
    functions: [],
    handler: (client, input) => markActivityDone(client, input),
  }),
  defineTool({
    name: 'odoo_log_note',
    title: 'Write internal note (Odoo)',
    description: "Write an internal note in a record's chatter. A note never goes to the customer or other outside followers; internal followers are told as each has chosen in Odoo.",
    inputShape: { model: modelName, recordId: idInput('record'), note: shortText(10_000) },
    outputShape: { id: z.string().nullable() },
    annotations: CREATE,
    returnsUpstreamContent: false,
    summary: 'Wrote the note.',
    upstream: [op('{model}', 'message_post')],
    // A note is none of the business functions.
    functions: [],
    handler: (client, input) => logNote(client, input),
  }),
  ...(Object.keys(ACTIVITY_AREAS) as ActivityArea[]).flatMap(areaTools),

  // --- Any model ---
  defineTool({
    name: 'odoo_list_models',
    title: 'List models (Odoo)',
    description: "Find Odoo's models (the kinds of records) by name, including those of apps the company has added.",
    inputShape: { query: shortText(200).optional(), ...listInput },
    outputShape: modelListShape,
    annotations: READ,
    returnsUpstreamContent: true,
    summary: 'Listed models.',
    upstream: [op('ir.model', 'search_read')],
    functions: [],
    handler: (client, input) => listModels(client, input),
  }),
  defineTool({
    name: 'odoo_describe_model',
    title: 'Describe model (Odoo)',
    description: "A model's fields: name, label, type, required, read-only, links and choices. Use before search_records or create_record.",
    inputShape: { model: modelName, query: shortText(100).optional().describe('Only fields whose name or label contains this.') },
    outputShape: describeModelShape,
    annotations: READ,
    returnsUpstreamContent: true,
    broad: true,
    summary: 'Described the model.',
    upstream: [op('{model}', 'fields_get')],
    functions: [],
    handler: (client, input) => describeModel(client, input),
  }),
  defineTool({
    name: 'odoo_search_records',
    title: 'Search any records (Odoo)',
    description:
      'Search any model with an Odoo domain and get the fields asked for (default: only the name). For what the other tools do not cover. Secrets are never read.',
    inputShape: {
      model: modelName,
      domain: domainInput.optional(),
      fields: z.array(fieldName).max(50).optional(),
      order: z.string().regex(/^[a-z_][a-z0-9_]*( (asc|desc))?(, ?[a-z_][a-z0-9_]*( (asc|desc))?)*$/i).max(200).optional(),
      includeArchived: z.boolean().optional(),
      ...listInput,
    },
    annotations: READ,
    returnsUpstreamContent: true,
    broad: true,
    summary: 'Searched records.',
    // fields_get on the model and on each linked model a dotted filter passes through.
    upstream: [op('{model}', 'fields_get'), op('{model}', 'search_read')],
    functions: [],
    handler: (client, input) => searchRecords(client, input as never),
  }),
  defineTool({
    name: 'odoo_count_records',
    title: 'Count any records (Odoo)',
    description: 'Count the records of any model that match an Odoo domain.',
    inputShape: { model: modelName, domain: domainInput.optional(), includeArchived: z.boolean().optional() },
    outputShape: { model: z.string(), count: z.number().int() },
    annotations: READ,
    returnsUpstreamContent: true,
    broad: true,
    summary: 'Counted records.',
    upstream: [op('{model}', 'fields_get'), op('{model}', 'search_count')],
    functions: [],
    handler: (client, input) => countRecords(client, input as never),
  }),
  defineTool({
    name: 'odoo_read_records',
    title: 'Read any records (Odoo)',
    description: 'Read records of any model by id, with the fields asked for (default: only the name).',
    inputShape: { model: modelName, ids: idsInput('record'), fields: z.array(fieldName).max(100).optional() },
    annotations: READ,
    returnsUpstreamContent: true,
    broad: true,
    summary: 'Read records.',
    upstream: [op('{model}', 'read')],
    functions: [],
    handler: (client, input) => readRecords(client, input),
  }),
  defineTool({
    name: 'odoo_create_record',
    title: 'Create any record (Odoo)',
    description:
      'Create a record of any model that is not refused: never users, rights, settings, the chart of accounts, journals, taxes, bank details, payments or payroll, and never a state, bank or account-setting field.',
    inputShape: { model: modelName, values: valuesInput },
    outputShape: { id: z.string(), name: z.string().nullable() },
    annotations: CREATE,
    returnsUpstreamContent: true,
    summary: 'Created the record.',
    upstream: [op('{model}', 'fields_get'), op('{model}', 'create'), op('{model}', 'read')],
    // Can create a supplier contact; it never posts, pays or changes bank details (guard.ts).
    functions: ['supplier.create'],
    handler: (client, input) => createRecord(client, input),
  }),
  defineTool({
    name: 'odoo_update_records',
    title: 'Update any records (Odoo)',
    description: 'Set field values on records of any model that is not refused (same limits as create_record). States change only through the tools for each step.',
    inputShape: { model: modelName, ids: idsInput('record'), values: valuesInput },
    outputShape: { updated: z.array(z.string()) },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Updated the records.',
    upstream: [op('{model}', 'fields_get'), op('{model}', 'write')],
    // Never posts, pays, or changes bank details or rights (guard.ts).
    functions: [],
    handler: (client, input) => updateRecords(client, input),
  }),
  defineTool({
    name: 'odoo_archive_records',
    title: 'Archive any records (Odoo)',
    description: 'Archive records (or restore them with restore: true). Reversible; use it instead of deleting.',
    inputShape: { model: modelName, ids: idsInput('record'), restore: z.boolean().optional() },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Archived the records.',
    upstream: [op('{model}', 'action_archive'), op('{model}', 'action_unarchive')],
    // Archiving is none of the business functions.
    functions: [],
    handler: (client, input) => archiveRecords(client, input),
  }),
  defineTool({
    name: 'odoo_delete_records',
    title: 'Delete drafts of any kind (Odoo)',
    description:
      'Delete records that never had any effect outside Odoo: draft quotations, requests for quotation, invoices and bills never posted or sent, draft transfers and expenses, planned activities. Checked right before deleting; anything else is refused (archive it).',
    inputShape: { model: modelName, ids: idsInput('record', 50) },
    outputShape: { deleted: z.array(z.string()) },
    annotations: WRITE,
    returnsUpstreamContent: false,
    summary: 'Deleted the records.',
    upstream: [op('{model}', 'read'), op('mail.message', 'search_count'), op('{model}', 'unlink')],
    // Deleting a draft is none of the business functions.
    functions: [],
    handler: (client, input) => deleteRecords(client, input),
  }),
];

/** Every field of a value table, optional: for update tools. */
function partialOf<S extends z.ZodRawShape>(shape: S): { [K in keyof S]: z.ZodOptional<S[K]> } {
  return Object.fromEntries(Object.entries(shape).map(([key, schema]) => [key, (schema as z.ZodType).optional()])) as never;
}

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

export function findTool(name: string): ToolDefinition | undefined {
  return ODOO_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(ODOO_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (ODOO_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return ODOO_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          return mcpToolResult(tool, await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input)));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    throw new Error(inputPolicy.reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    // The person's own user, when the tool needs it or the host names the person (records.ts, personUid).
    const uid = tool.person || currentActAs() ? await personUid(handlerClient) : undefined;
    const result = await tool.handler(handlerClient, input as never, { uid });
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
