import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { refuseWithHistory } from './generic.js';
import {
  amount,
  createOne,
  currencyCode,
  date,
  DECIMAL,
  given,
  idOf,
  ISO_DATE,
  num,
  ownEmployeeId,
  readOne,
  ref,
  refShape,
  searchPage,
  text,
  timestamp,
  type Domain,
  type OdooRecord,
} from './records.js';

/**
 * Employees (work details only, from hr.employee.public, which every internal user may read), time off (hr.leave)
 * and expenses (hr.expense). Private details (home address, identification, bank account, birthday, emergency
 * contact) are never read. A leave's type and description can be health data: they are given only for the person's
 * own leaves.
 */

const EMPLOYEE_FIELDS = ['name', 'job_title', 'department_id', 'parent_id', 'work_email', 'work_phone', 'mobile_phone', 'work_location_id', 'company_id'] as const;

export const employeeShape = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    jobTitle: z.string().nullable(),
    department: refShape,
    manager: refShape,
    workEmail: z.string().nullable(),
    workPhone: z.string().nullable(),
    workMobile: z.string().nullable(),
    workLocation: refShape,
    company: refShape,
  })
  .strict();

export const employeeListShape = { employees: z.array(employeeShape), more: z.boolean() };

export async function listEmployees(client: UpstreamClient, input: { query?: string; departmentId?: number; managerId?: number; limit?: number; offset?: number }) {
  const domain: Domain = [];
  if (input.query) domain.push('|', '|', ['name', 'ilike', input.query], ['job_title', 'ilike', input.query], ['work_email', 'ilike', input.query]);
  if (input.departmentId) domain.push(['department_id', 'child_of', input.departmentId]);
  if (input.managerId) domain.push(['parent_id', '=', input.managerId]);
  const { rows, more } = await searchPage(client, 'hr.employee.public', domain, EMPLOYEE_FIELDS, { ...input, order: 'name asc' });
  return {
    employees: rows.map(r => ({
      id: idOf(r),
      name: text(r.name),
      jobTitle: text(r.job_title),
      department: ref(r.department_id),
      manager: ref(r.parent_id),
      workEmail: text(r.work_email),
      workPhone: text(r.work_phone),
      workMobile: text(r.mobile_phone),
      workLocation: ref(r.work_location_id),
      company: ref(r.company_id),
    })),
    more,
  };
}

export const departmentListShape = {
  departments: z.array(z.object({ id: z.string(), name: z.string().nullable(), manager: refShape, parent: refShape, employees: z.number().nullable() }).strict()),
};

export async function listDepartments(client: UpstreamClient) {
  const { rows } = await searchPage(client, 'hr.department', [], ['complete_name', 'manager_id', 'parent_id', 'total_employee'], { limit: 200, order: 'complete_name asc' });
  return {
    departments: rows.map(r => ({ id: idOf(r), name: text(r.complete_name), manager: ref(r.manager_id), parent: ref(r.parent_id), employees: num(r.total_employee) })),
  };
}

export const leaveShape = z
  .object({
    id: z.string(),
    employee: refShape,
    from: z.string().nullable().describe('ISO 8601 timestamp in UTC.'),
    to: z.string().nullable(),
    days: z.number().nullable(),
    state: z.string().nullable().describe('draft, confirm (to approve), validate1 (second approval), validate (approved), refuse, cancel.'),
    type: refShape.describe("The leave type; only on the person's own leaves (it can be health data)."),
  })
  .strict();

function leaveOf(r: OdooRecord, own: boolean): z.infer<typeof leaveShape> {
  return {
    id: idOf(r),
    employee: ref(r.employee_id),
    from: timestamp(r.date_from),
    to: timestamp(r.date_to),
    days: num(r.number_of_days),
    state: text(r.state),
    type: own ? ref(r.holiday_status_id) : null,
  };
}

export const leaveListShape = { leaves: z.array(leaveShape), more: z.boolean() };

const LEAVE_FIELDS = ['employee_id', 'date_from', 'date_to', 'number_of_days', 'state'] as const;

/** The person's own leaves, with their types. */
export async function listMyTimeOff(client: UpstreamClient, input: { uid: number; from?: string; limit?: number; offset?: number }) {
  const domain: Domain = [['employee_id.user_id', '=', input.uid]];
  if (input.from) domain.push(['date_to', '>=', `${input.from} 00:00:00`]);
  const { rows, more } = await searchPage(client, 'hr.leave', domain, [...LEAVE_FIELDS, 'holiday_status_id'], { ...input, order: 'date_from desc' });
  return { leaves: rows.map(r => leaveOf(r, true)), more };
}

/** Leaves of others the user may see in Odoo (a team lead's team, or everyone for a time-off officer), without types. */
export async function listTimeOff(
  client: UpstreamClient,
  input: { toApprove?: boolean; from?: string; to?: string; employeeId?: number; departmentId?: number; limit?: number; offset?: number },
) {
  const domain: Domain = [];
  // Refused and cancelled requests are not absence; by default only requests waiting and leave approved are listed.
  domain.push(['state', 'in', input.toApprove ? ['confirm', 'validate1'] : ['confirm', 'validate1', 'validate']]);
  if (input.from) domain.push(['date_to', '>=', `${input.from} 00:00:00`]);
  if (input.to) domain.push(['date_from', '<=', `${input.to} 23:59:59`]);
  if (input.employeeId) domain.push(['employee_id', '=', input.employeeId]);
  if (input.departmentId) domain.push(['department_id', 'child_of', input.departmentId]);
  const { rows, more } = await searchPage(client, 'hr.leave', domain, LEAVE_FIELDS, { ...input, order: 'date_from asc' });
  return { leaves: rows.map(r => leaveOf(r, false)), more };
}

export const leaveTypesShape = { types: z.array(z.object({ id: z.string(), name: z.string().nullable(), requiresAllocation: z.boolean() }).strict()) };

export async function listLeaveTypes(client: UpstreamClient) {
  const { rows } = await searchPage(client, 'hr.leave.type', [], ['name', 'requires_allocation'], { limit: 100 });
  return { types: rows.map(r => ({ id: idOf(r), name: text(r.name), requiresAllocation: r.requires_allocation === 'yes' || r.requires_allocation === true })) };
}

export const timeOffBalanceShape = {
  balances: z.array(
    z
      .object({
        type: refShape,
        unit: z.string().nullable().describe('day or hour.'),
        allocated: z.number().nullable(),
        taken: z.number().nullable(),
        remaining: z.number().nullable().describe('What is left, counting requests that wait for approval.'),
      })
      .strict(),
  ),
};

/**
 * The key's own user's balance per kind of time off (allocated, taken, left), as Odoo computes it for the employee on
 * the leave types. Only types that need an allocation have a balance.
 */
export async function myTimeOffBalance(client: UpstreamClient, input: { uid: number }) {
  const employeeId = await ownEmployeeId(client, input.uid);
  const { rows } = await searchPage(
    client,
    'hr.leave.type',
    [['requires_allocation', '=', 'yes']],
    ['name', 'request_unit', 'max_leaves', 'leaves_taken', 'virtual_remaining_leaves'],
    { limit: 100, context: { employee_id: employeeId } },
  );
  return {
    balances: rows.map(r => ({
      type: { id: idOf(r), name: text(r.name) },
      unit: text(r.request_unit) === 'hour' ? 'hour' : text(r.request_unit) ? 'day' : null,
      allocated: num(r.max_leaves),
      taken: num(r.leaves_taken),
      remaining: num(r.virtual_remaining_leaves),
    })),
  };
}

/** Ask for time off for the key's own user. Odoo takes the user's own employee and sends it for approval. */
export async function requestTimeOff(client: UpstreamClient, input: { uid: number; typeId: number; from: string; to: string; note?: string }) {
  const id = await createOne(
    client,
    'hr.leave',
    given({ holiday_status_id: input.typeId, request_date_from: input.from, request_date_to: input.to, name: input.note }),
  );
  const leave = await readOne(client, 'hr.leave', id, [...LEAVE_FIELDS, 'holiday_status_id']);
  return leaveOf(leave, true);
}

async function leaveForDecision(client: UpstreamClient, id: number, uid: number): Promise<OdooRecord> {
  // hr.leave's user_id is its employee's user.
  const leave = await readOne(client, 'hr.leave', id, [...LEAVE_FIELDS, 'user_id']);
  if (ref(leave.user_id)?.id === String(uid)) {
    throw new Error('Nobody decides their own time off through this server; another approver does it.');
  }
  if (leave.state !== 'confirm' && leave.state !== 'validate1') {
    throw new Error('Only a request waiting for approval can be decided.');
  }
  return leave;
}

export async function approveTimeOff(client: UpstreamClient, input: { uid: number; leaveId: number }) {
  const leave = await leaveForDecision(client, input.leaveId, input.uid);
  // A second approval (validate1) is action_validate in Odoo 17 and 18; action_approve does both from 18.
  await client.call('hr.leave', leave.state === 'validate1' ? 'action_validate' : 'action_approve', { ids: [input.leaveId] });
  return leaveOf(await readOne(client, 'hr.leave', input.leaveId, LEAVE_FIELDS), false);
}

export async function refuseTimeOff(client: UpstreamClient, input: { uid: number; leaveId: number }) {
  await leaveForDecision(client, input.leaveId, input.uid);
  await client.call('hr.leave', 'action_refuse', { ids: [input.leaveId] });
  return leaveOf(await readOne(client, 'hr.leave', input.leaveId, LEAVE_FIELDS), false);
}

/** Withdraw the person's own request while it is not yet approved: it is deleted, as Odoo does for its own button. */
export async function withdrawMyTimeOff(client: UpstreamClient, input: { uid: number; leaveId: number }) {
  const leave = await readOne(client, 'hr.leave', input.leaveId, ['state', 'employee_id', 'user_id']);
  if (ref(leave.user_id)?.id !== String(input.uid)) throw new Error('Only your own request can be withdrawn here.');
  if (leave.state !== 'draft' && leave.state !== 'confirm') throw new Error('Only a request that is not yet approved can be withdrawn.');
  await refuseWithHistory(client, 'hr.leave', [input.leaveId]);
  await client.call('hr.leave', 'unlink', { ids: [input.leaveId] });
  return { deleted: true, id: String(input.leaveId) };
}

const EXPENSE_FIELDS = ['name', 'employee_id', 'product_id', 'date', 'total_amount_currency', 'currency_id', 'state', 'payment_mode'] as const;

export const expenseShape = z
  .object({
    id: z.string(),
    description: z.string().nullable(),
    employee: refShape,
    category: refShape,
    date: z.string().regex(ISO_DATE).nullable(),
    total: z.string().regex(DECIMAL).nullable(),
    currency: z.string().nullable(),
    state: z.string().nullable().describe('draft, reported, submitted, approved, done (paid), refused.'),
    paidBy: z.string().nullable().describe('own_account (to reimburse) or company_account.'),
  })
  .strict();

function expenseOf(r: OdooRecord): z.infer<typeof expenseShape> {
  return {
    id: idOf(r),
    description: text(r.name),
    employee: ref(r.employee_id),
    category: ref(r.product_id),
    date: date(r.date),
    total: amount(r.total_amount_currency),
    currency: currencyCode(r.currency_id),
    state: text(r.state),
    paidBy: text(r.payment_mode),
  };
}

export const expenseListShape = { expenses: z.array(expenseShape), more: z.boolean() };

export async function listExpenses(
  client: UpstreamClient,
  input: { mine?: boolean; uid?: number; state?: string[]; employeeId?: number; from?: string; to?: string; limit?: number; offset?: number },
) {
  const domain: Domain = [];
  if (input.mine && input.uid) domain.push(['employee_id.user_id', '=', input.uid]);
  if (input.state?.length) domain.push(['state', 'in', input.state]);
  if (input.employeeId) domain.push(['employee_id', '=', input.employeeId]);
  if (input.from) domain.push(['date', '>=', input.from]);
  if (input.to) domain.push(['date', '<=', input.to]);
  const { rows, more } = await searchPage(client, 'hr.expense', domain, EXPENSE_FIELDS, { ...input, order: 'date desc' });
  return { expenses: rows.map(expenseOf), more };
}

/** Record an expense for the key's own user, as a draft. It is not submitted, approved or paid. */
export async function createMyExpense(
  client: UpstreamClient,
  input: { description: string; categoryId: number; total: number; date?: string; paidByCompany?: boolean },
) {
  const id = await createOne(
    client,
    'hr.expense',
    given({
      name: input.description,
      product_id: input.categoryId,
      total_amount_currency: input.total,
      date: input.date,
      payment_mode: input.paidByCompany ? 'company_account' : 'own_account',
    }),
  );
  return expenseOf(await readOne(client, 'hr.expense', id, EXPENSE_FIELDS));
}

export async function listExpenseCategories(client: UpstreamClient) {
  const { rows } = await searchPage(client, 'product.product', [['can_be_expensed', '=', true]], ['name', 'default_code'], { limit: 100 });
  return { categories: rows.map(r => ({ id: idOf(r), name: text(r.name), reference: text(r.default_code) })) };
}

export const expenseCategoriesShape = {
  categories: z.array(z.object({ id: z.string(), name: z.string().nullable(), reference: z.string().nullable() }).strict()),
};

export async function deleteMyDraftExpense(client: UpstreamClient, input: { uid: number; expenseId: number }) {
  const expense = await readOne(client, 'hr.expense', input.expenseId, ['state', 'employee_id']);
  const employeeId = ref(expense.employee_id)?.id;
  const [employee] = employeeId
    ? await client.call<OdooRecord[]>('hr.employee.public', 'read', { ids: [Number(employeeId)], fields: ['user_id'] }).then(v => (Array.isArray(v) ? v : []))
    : [];
  if (!employee || ref(employee.user_id)?.id !== String(input.uid)) throw new Error('Only your own expense can be deleted here.');
  if (expense.state !== 'draft') throw new Error('Only an expense that is still a draft can be deleted.');
  await refuseWithHistory(client, 'hr.expense', [input.expenseId]);
  await client.call('hr.expense', 'unlink', { ids: [input.expenseId] });
  return { deleted: true, id: String(input.expenseId) };
}
