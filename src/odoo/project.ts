import { z } from 'zod/v4';
import { rowWrite, runBatch, BatchRowNotSentError, type BatchOutcome } from '../batch.js';
import { formatUnknownError } from '../errors.js';
import { ActAsRefusedError } from '../act-as.js';
import type { UpstreamClient } from './client.js';
import { redactInScope } from './policy.js';
import {
  createOne,
  date,
  given,
  idList,
  idOf,
  ISO_DATE,
  num,
  readIds,
  readOne,
  ref,
  refShape,
  searchAll,
  searchPage,
  text,
  timestamp,
  type Domain,
  type OdooRecord,
} from './records.js';

/** Projects (project.project), tasks (project.task) and timesheets (account.analytic.line with a project). */

export const projectShape = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    manager: refShape,
    customer: refShape,
    start: z.string().regex(ISO_DATE).nullable(),
    end: z.string().regex(ISO_DATE).nullable(),
    openTasks: z.number().nullable(),
    active: z.boolean(),
  })
  .strict();

export const projectListShape = { projects: z.array(projectShape), more: z.boolean() };

export async function listProjects(client: UpstreamClient, input: { query?: string; customerId?: number; managerId?: number; limit?: number; offset?: number }) {
  const domain: Domain = [];
  if (input.query) domain.push(['name', 'ilike', input.query]);
  if (input.customerId) domain.push(['partner_id', 'child_of', input.customerId]);
  if (input.managerId) domain.push(['user_id', '=', input.managerId]);
  const { rows, more } = await searchPage(client, 'project.project', domain, ['name', 'user_id', 'partner_id', 'date_start', 'date', 'task_count', 'active'], {
    ...input,
    order: 'name asc',
  });
  return {
    projects: rows.map(r => ({
      id: idOf(r),
      name: text(r.name),
      manager: ref(r.user_id),
      customer: ref(r.partner_id),
      start: date(r.date_start),
      end: date(r.date),
      openTasks: num(r.task_count),
      active: r.active !== false,
    })),
    more,
  };
}

const TASK_FIELDS = ['name', 'project_id', 'stage_id', 'state', 'user_ids', 'partner_id', 'date_deadline', 'priority', 'parent_id', 'tag_ids', 'create_date', 'active'] as const;

export const taskShape = z
  .object({
    id: z.string(),
    title: z.string().nullable(),
    project: refShape,
    stage: refShape,
    state: z.string().nullable().describe('01_in_progress, 02_changes_requested, 03_approved, 1_done, 1_canceled, 04_waiting_normal.'),
    assigneeIds: z.array(z.string()),
    customer: refShape,
    deadline: z.string().nullable(),
    priority: z.string().nullable().describe('0 normal, 1 high.'),
    parentTask: refShape,
    tagIds: z.array(z.string()),
    createdAt: z.string().nullable(),
    active: z.boolean(),
  })
  .strict();

function taskOf(r: OdooRecord): z.infer<typeof taskShape> {
  return {
    id: idOf(r),
    title: text(r.name),
    project: ref(r.project_id),
    stage: ref(r.stage_id),
    state: text(r.state),
    assigneeIds: idList(r.user_ids),
    customer: ref(r.partner_id),
    deadline: date(r.date_deadline),
    priority: text(r.priority),
    parentTask: ref(r.parent_id),
    tagIds: idList(r.tag_ids),
    createdAt: timestamp(r.create_date),
    active: r.active !== false,
  };
}

export const taskListShape = { tasks: z.array(taskShape), more: z.boolean() };

export async function listTasks(
  client: UpstreamClient,
  input: {
    projectId?: number;
    assigneeId?: number;
    mine?: boolean;
    uid?: number;
    open?: boolean;
    overdue?: boolean;
    query?: string;
    limit?: number;
    offset?: number;
  },
) {
  const domain: Domain = [];
  if (input.projectId) domain.push(['project_id', '=', input.projectId]);
  if (input.assigneeId) domain.push(['user_ids', 'in', [input.assigneeId]]);
  if (input.mine && input.uid) domain.push(['user_ids', 'in', [input.uid]]);
  if (input.open || input.overdue) domain.push(['state', 'not in', ['1_done', '1_canceled']]);
  if (input.overdue) domain.push(['date_deadline', '<', new Date().toISOString().slice(0, 10)]);
  if (input.query) domain.push(['name', 'ilike', input.query]);
  const { rows, more } = await searchPage(client, 'project.task', domain, TASK_FIELDS, { ...input, order: 'priority desc, date_deadline asc, id desc' });
  return { tasks: rows.map(taskOf), more };
}

export async function getTask(client: UpstreamClient, input: { taskId: number }) {
  const task = await readOne(client, 'project.task', input.taskId, [...TASK_FIELDS, 'description']);
  return { task: taskOf(task), description: text(task.description) };
}

export const taskDetailShape = { task: taskShape, description: z.string().nullable().describe('HTML as Odoo keeps it.') };

export const taskValues = {
  title: z.string().trim().min(1).max(300),
  projectId: z.number().int().positive().optional(),
  stageId: z.number().int().positive().optional(),
  assigneeIds: z.array(z.number().int().positive()).max(20).optional().describe('The users to assign (replaces the assignees).'),
  customerId: z.number().int().positive().optional(),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  priority: z.enum(['0', '1']).optional(),
  parentTaskId: z.number().int().positive().optional(),
  description: z.string().trim().max(20_000).optional(),
  done: z.boolean().optional().describe('Mark the task done (true) or in progress again (false).'),
};

type TaskInput = { [K in keyof typeof taskValues]?: z.infer<(typeof taskValues)[K]> };

function taskVals(input: TaskInput): Record<string, unknown> {
  return given({
    name: input.title,
    project_id: input.projectId,
    stage_id: input.stageId,
    user_ids: input.assigneeIds ? [[6, 0, input.assigneeIds]] : undefined,
    partner_id: input.customerId,
    date_deadline: input.deadline,
    priority: input.priority,
    parent_id: input.parentTaskId,
    description: input.description,
    // The task's own state is set through Odoo's state field, which the task form also writes (Odoo 17 and later).
    state: input.done === undefined ? undefined : input.done ? '1_done' : '01_in_progress',
  });
}

export async function createTask(client: UpstreamClient, input: TaskInput & { title: string; projectId: number }) {
  const id = await createOne(client, 'project.task', taskVals(input));
  return getTask(client, { taskId: id });
}

export async function updateTask(client: UpstreamClient, input: TaskInput & { taskId: number }) {
  const { taskId, ...rest } = input;
  const vals = taskVals(rest);
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await client.call('project.task', 'write', { ids: [taskId], vals });
  return getTask(client, { taskId });
}

export async function listTaskStages(client: UpstreamClient, input: { projectId?: number }) {
  const domain: Domain = input.projectId ? [['project_ids', 'in', [input.projectId]]] : [];
  const { rows } = await searchPage(client, 'project.task.type', domain, ['name', 'sequence', 'fold'], { limit: 100, order: 'sequence asc' });
  return { stages: rows.map(r => ({ id: idOf(r), name: text(r.name), folded: r.fold === true })) };
}

export const taskStagesShape = { stages: z.array(z.object({ id: z.string(), name: z.string().nullable(), folded: z.boolean() }).strict()) };

const TIMESHEET_FIELDS = ['date', 'name', 'unit_amount', 'project_id', 'task_id', 'employee_id', 'user_id'] as const;

export const timesheetShape = z
  .object({
    id: z.string(),
    date: z.string().regex(ISO_DATE).nullable(),
    description: z.string().nullable(),
    hours: z.number().nullable(),
    project: refShape,
    task: refShape,
    employee: refShape,
  })
  .strict();

function timesheetOf(r: OdooRecord): z.infer<typeof timesheetShape> {
  return {
    id: idOf(r),
    date: date(r.date),
    description: text(r.name) === '/' ? null : text(r.name),
    hours: num(r.unit_amount),
    project: ref(r.project_id),
    task: ref(r.task_id),
    employee: ref(r.employee_id),
  };
}

export const timesheetListShape = {
  timesheets: z.array(timesheetShape),
  totalHours: z.number().describe('The hours of the timesheets returned.'),
  more: z.boolean(),
};

export async function listTimesheets(
  client: UpstreamClient,
  input: { from?: string; to?: string; projectId?: number; taskId?: number; employeeId?: number; mine?: boolean; uid?: number; limit?: number; offset?: number },
) {
  const domain: Domain = [['project_id', '!=', false]];
  if (input.from) domain.push(['date', '>=', input.from]);
  if (input.to) domain.push(['date', '<=', input.to]);
  if (input.projectId) domain.push(['project_id', '=', input.projectId]);
  if (input.taskId) domain.push(['task_id', '=', input.taskId]);
  if (input.employeeId) domain.push(['employee_id', '=', input.employeeId]);
  if (input.mine && input.uid) domain.push(['user_id', '=', input.uid]);
  const { rows, more } = await searchPage(client, 'account.analytic.line', domain, TIMESHEET_FIELDS, { ...input, order: 'date desc, id desc' });
  const timesheets = rows.map(timesheetOf);
  return { timesheets, totalHours: Math.round(timesheets.reduce((sum, t) => sum + (t.hours ?? 0), 0) * 100) / 100, more };
}

export const hoursSummaryShape = {
  rows: z.array(z.object({ project: refShape, employee: refShape, hours: z.number() }).strict()),
  totalHours: z.number(),
  truncated: z.boolean(),
};

/** Hours per project and employee in a period. */
export async function hoursSummary(client: UpstreamClient, input: { from: string; to: string; projectId?: number }) {
  const domain: Domain = [['project_id', '!=', false], ['date', '>=', input.from], ['date', '<=', input.to]];
  if (input.projectId) domain.push(['project_id', '=', input.projectId]);
  const { rows, truncated } = await searchAll(client, 'account.analytic.line', domain, ['project_id', 'employee_id', 'unit_amount']);
  const groups = new Map<string, { project: ReturnType<typeof ref>; employee: ReturnType<typeof ref>; hours: number }>();
  let total = 0;
  for (const r of rows) {
    const project = ref(r.project_id);
    const employee = ref(r.employee_id);
    const key = `${project?.id}|${employee?.id}`;
    const group = groups.get(key) ?? { project, employee, hours: 0 };
    const hours = num(r.unit_amount) ?? 0;
    group.hours += hours;
    total += hours;
    groups.set(key, group);
  }
  return {
    rows: [...groups.values()].map(g => ({ ...g, hours: Math.round(g.hours * 100) / 100 })),
    totalHours: Math.round(total * 100) / 100,
    truncated,
  };
}

export const timesheetRow = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD.'),
  hours: z.number().finite().positive().max(24),
  projectId: z.number().int().positive(),
  taskId: z.number().int().positive().optional(),
  description: z.string().trim().min(1).max(1000).optional(),
});
export type TimesheetRow = z.infer<typeof timesheetRow>;

function timesheetVals(row: TimesheetRow): Record<string, unknown> {
  // The employee is left out: Odoo takes the key's own user's employee.
  return given({ date: row.date, unit_amount: row.hours, project_id: row.projectId, task_id: row.taskId, name: row.description ?? '/' });
}

/** Log the key's own user's time. */
export async function logTimesheet(client: UpstreamClient, input: TimesheetRow) {
  const id = await createOne(client, 'account.analytic.line', timesheetVals(input));
  return timesheetOf(await readOne(client, 'account.analytic.line', id, TIMESHEET_FIELDS));
}

const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));
const actAsRefused = (error: unknown): boolean => error instanceof ActAsRefusedError;

/** Log many timesheet lines (a week of time) at once, one row per line. */
export async function logTimesheets(client: UpstreamClient, input: { items: TimesheetRow[] }): Promise<BatchOutcome> {
  return runBatch(input.items, {
    // Two identical lines in one call are almost always the same time twice.
    check: (row, index) =>
      input.items.findIndex(other => JSON.stringify(other) === JSON.stringify(row)) !== index ? 'the same line as an earlier row' : undefined,
    sendOne: async row => {
      const ids = await rowWrite(client.call('account.analytic.line', 'create', { vals_list: [timesheetVals(row)] }));
      if (!Array.isArray(ids) || typeof ids[0] !== 'number') throw new BatchRowNotSentError('Odoo did not give the id of the new line.');
      return { id: String(ids[0]) };
    },
    describeError,
    notSent: actAsRefused,
    stopOn: actAsRefused,
  });
}

/**
 * Throws unless the line is a timesheet line that is not invoiced and not validated (approved). Odoo's own fields for
 * that exist only with the apps that use them (Sales timesheets, validation in Odoo Enterprise); a field that exists
 * must say not invoiced and not validated. Called right before the line is changed or deleted.
 */
async function assertTimesheetOpen(client: UpstreamClient, timesheetId: number, change: 'changed' | 'deleted'): Promise<void> {
  const fields = (await client.call<Record<string, unknown> | null>('account.analytic.line', 'fields_get', {
    allfields: ['timesheet_invoice_id', 'validated'],
    attributes: ['type'],
  })) ?? {};
  const extra = ['timesheet_invoice_id', 'validated'].filter(f => Object.hasOwn(fields, f));
  const [line] = await readIds(client, 'account.analytic.line', [timesheetId], ['project_id', ...extra]);
  if (!line || line.project_id === false) throw new Error('No timesheet line with that id was found.');
  if ((extra.includes('timesheet_invoice_id') && line.timesheet_invoice_id) || (extra.includes('validated') && line.validated !== false)) {
    throw new Error(`The line is invoiced or validated and cannot be ${change}.`);
  }
}

/** Correct a timesheet line that is not invoiced and not validated, checked right before the change. */
export async function updateTimesheet(client: UpstreamClient, input: Partial<TimesheetRow> & { timesheetId: number }) {
  const { timesheetId, ...rest } = input;
  const vals = given({ date: rest.date, unit_amount: rest.hours, project_id: rest.projectId, task_id: rest.taskId, name: rest.description });
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await assertTimesheetOpen(client, timesheetId, 'changed');
  await client.call('account.analytic.line', 'write', { ids: [timesheetId], vals });
  return timesheetOf(await readOne(client, 'account.analytic.line', timesheetId, TIMESHEET_FIELDS));
}

/** Delete a timesheet line that is not invoiced and not validated, checked right before deleting. */
export async function deleteTimesheet(client: UpstreamClient, input: { timesheetId: number }) {
  await assertTimesheetOpen(client, input.timesheetId, 'deleted');
  await client.call('account.analytic.line', 'unlink', { ids: [input.timesheetId] });
  return { deleted: true, id: String(input.timesheetId) };
}
