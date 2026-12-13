import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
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
  readOne,
  ref,
  refShape,
  searchAll,
  searchPage,
  Sum,
  text,
  timestamp,
  type Domain,
  type OdooRecord,
} from './records.js';

/** Leads and opportunities (crm.lead) and the pipeline. */

const LEAD_FIELDS = [
  'name',
  'type',
  'stage_id',
  'partner_id',
  'partner_name',
  'contact_name',
  'email_from',
  'phone',
  'user_id',
  'team_id',
  'expected_revenue',
  'probability',
  'company_currency',
  'date_deadline',
  'priority',
  'active',
  'create_date',
  'date_last_stage_update',
] as const;

export const leadShape = z
  .object({
    id: z.string(),
    title: z.string().nullable(),
    type: z.string().nullable().describe('lead or opportunity.'),
    stage: refShape,
    customer: refShape,
    companyName: z.string().nullable(),
    contactName: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    salesperson: refShape,
    salesTeam: refShape,
    expectedRevenue: z.string().regex(DECIMAL).nullable(),
    currency: z.string().nullable(),
    probability: z.number().nullable().describe('Percent.'),
    expectedClosing: z.string().regex(ISO_DATE).nullable(),
    priority: z.string().nullable().describe('0 (normal) to 3 (very high).'),
    active: z.boolean().describe('False when lost or archived.'),
    createdAt: z.string().nullable(),
    stageChangedAt: z.string().nullable(),
  })
  .strict();

function leadOf(r: OdooRecord): z.infer<typeof leadShape> {
  return {
    id: idOf(r),
    title: text(r.name),
    type: text(r.type),
    stage: ref(r.stage_id),
    customer: ref(r.partner_id),
    companyName: text(r.partner_name),
    contactName: text(r.contact_name),
    email: text(r.email_from),
    phone: text(r.phone),
    salesperson: ref(r.user_id),
    salesTeam: ref(r.team_id),
    expectedRevenue: amount(r.expected_revenue),
    currency: currencyCode(r.company_currency),
    probability: num(r.probability),
    expectedClosing: date(r.date_deadline),
    priority: text(r.priority),
    active: r.active !== false,
    createdAt: timestamp(r.create_date),
    stageChangedAt: timestamp(r.date_last_stage_update),
  };
}

export const leadListShape = { leads: z.array(leadShape), more: z.boolean() };

export async function listLeads(
  client: UpstreamClient,
  input: {
    type?: 'lead' | 'opportunity';
    stageId?: number;
    salespersonId?: number;
    mine?: boolean;
    customerId?: number;
    query?: string;
    closingBefore?: string;
    includeLost?: boolean;
    uid?: number;
    limit?: number;
    offset?: number;
  },
) {
  const domain: Domain = [];
  if (input.type) domain.push(['type', '=', input.type]);
  if (input.stageId) domain.push(['stage_id', '=', input.stageId]);
  if (input.salespersonId) domain.push(['user_id', '=', input.salespersonId]);
  if (input.mine && input.uid) domain.push(['user_id', '=', input.uid]);
  if (input.customerId) domain.push(['partner_id', 'child_of', input.customerId]);
  if (input.query) {
    domain.push('|', '|', '|', ['name', 'ilike', input.query], ['partner_name', 'ilike', input.query], ['contact_name', 'ilike', input.query], ['email_from', 'ilike', input.query]);
  }
  if (input.closingBefore) domain.push(['date_deadline', '<=', input.closingBefore]);
  const context = input.includeLost ? { active_test: false } : undefined;
  const { rows, more } = await searchPage(client, 'crm.lead', domain, LEAD_FIELDS, {
    ...input,
    order: 'priority desc, id desc',
    ...(context ? { context } : {}),
  });
  return { leads: rows.map(leadOf), more };
}

export async function getLead(client: UpstreamClient, input: { leadId: number }) {
  return leadOf(await readOne(client, 'crm.lead', input.leadId, LEAD_FIELDS));
}

export const pipelineShape = {
  stages: z.array(
    z
      .object({
        stage: refShape,
        currency: z.string().nullable(),
        opportunities: z.number().int(),
        expectedRevenue: z.string().regex(DECIMAL),
        weightedRevenue: z.string().regex(DECIMAL).describe('Expected revenue times probability.'),
      })
      .strict(),
  ),
  currency: z.string().nullable().describe('The one currency of every stage; null when the companies have more than one.'),
  truncated: z.boolean(),
};

/** Open opportunities by stage: how many, the expected revenue and the weighted revenue. */
export async function pipelineSummary(client: UpstreamClient, input: { salespersonId?: number; teamId?: number }) {
  // Open only: a won opportunity stays active in Odoo, in a stage marked as won; a lost one is archived.
  const domain: Domain = [
    ['type', '=', 'opportunity'],
    ['stage_id.is_won', '=', false],
  ];
  if (input.salespersonId) domain.push(['user_id', '=', input.salespersonId]);
  if (input.teamId) domain.push(['team_id', '=', input.teamId]);
  // Ordered by stage, which Odoo sorts in the pipeline's own order.
  const { rows, truncated } = await searchAll(client, 'crm.lead', domain, ['stage_id', 'expected_revenue', 'probability', 'company_currency'], 'stage_id asc');
  const stages = new Map<string, { stage: ReturnType<typeof ref>; currency: string | null; count: number; expected: Sum; weighted: Sum }>();
  const currencies = new Set<string | null>();
  for (const r of rows) {
    const stage = ref(r.stage_id);
    const rowCurrency = currencyCode(r.company_currency);
    currencies.add(rowCurrency);
    // A stage is summed per company currency, so two companies' currencies are never added together.
    const key = `${stage?.id ?? 'none'}|${rowCurrency}`;
    const group = stages.get(key) ?? { stage, currency: rowCurrency, count: 0, expected: new Sum(), weighted: new Sum() };
    group.count += 1;
    group.expected.add(r.expected_revenue);
    if (typeof r.expected_revenue === 'number' && typeof r.probability === 'number') {
      group.weighted.add(Math.round(r.expected_revenue * r.probability) / 100);
    }
    stages.set(key, group);
  }
  return {
    stages: [...stages.values()].map(g => ({
      stage: g.stage,
      currency: g.currency,
      opportunities: g.count,
      expectedRevenue: g.expected.toString(),
      weightedRevenue: g.weighted.toString(),
    })),
    currency: currencies.size === 1 ? [...currencies][0]! : null,
    truncated,
  };
}

export const leadValues = {
  title: z.string().trim().min(1).max(300),
  type: z.enum(['lead', 'opportunity']).optional().describe('Default: opportunity when the company does not use leads.'),
  customerId: z.number().int().positive().optional(),
  companyName: z.string().trim().max(200).optional(),
  contactName: z.string().trim().max(200).optional(),
  email: z.string().trim().max(254).optional(),
  phone: z.string().trim().max(64).optional(),
  salespersonId: z.number().int().positive().optional(),
  teamId: z.number().int().positive().optional(),
  stageId: z.number().int().positive().optional(),
  expectedRevenue: z.number().finite().min(0).max(1e12).optional(),
  probability: z.number().finite().min(0).max(100).optional(),
  expectedClosing: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  priority: z.enum(['0', '1', '2', '3']).optional(),
  description: z.string().trim().max(10_000).optional(),
};

type LeadInput = { [K in keyof typeof leadValues]?: z.infer<(typeof leadValues)[K]> };

function leadVals(input: LeadInput): Record<string, unknown> {
  return given({
    name: input.title,
    type: input.type,
    partner_id: input.customerId,
    partner_name: input.companyName,
    contact_name: input.contactName,
    email_from: input.email,
    phone: input.phone,
    user_id: input.salespersonId,
    team_id: input.teamId,
    stage_id: input.stageId,
    expected_revenue: input.expectedRevenue,
    probability: input.probability,
    date_deadline: input.expectedClosing,
    priority: input.priority,
    description: input.description,
  });
}

export async function createLead(client: UpstreamClient, input: LeadInput & { title: string }) {
  const id = await createOne(client, 'crm.lead', leadVals(input));
  return getLead(client, { leadId: id });
}

export async function updateLead(client: UpstreamClient, input: LeadInput & { leadId: number }) {
  const { leadId, ...rest } = input;
  const vals = leadVals(rest);
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await client.call('crm.lead', 'write', { ids: [leadId], vals });
  return getLead(client, { leadId });
}

export async function markLeadWon(client: UpstreamClient, input: { leadId: number }) {
  await client.call('crm.lead', 'action_set_won', { ids: [input.leadId] });
  return getLead(client, { leadId: input.leadId });
}

export async function markLeadLost(client: UpstreamClient, input: { leadId: number; lostReasonId?: number }) {
  await client.call('crm.lead', 'action_set_lost', { ids: [input.leadId], ...(input.lostReasonId ? { lost_reason_id: input.lostReasonId } : {}) });
  const lead = await readOne(client, 'crm.lead', input.leadId, LEAD_FIELDS);
  return leadOf(lead);
}

/** The pipeline's stages and lost reasons, so a lead can be moved or lost with the right one. */
export async function listCrmStages(client: UpstreamClient) {
  const [stages, reasons] = await Promise.all([
    searchPage(client, 'crm.stage', [], ['name', 'sequence', 'is_won', 'team_id'], { limit: 100, order: 'sequence asc' }),
    searchPage(client, 'crm.lost.reason', [], ['name'], { limit: 100 }),
  ]);
  return {
    stages: stages.rows.map(r => ({ id: idOf(r), name: text(r.name), won: r.is_won === true, team: ref(r.team_id) })),
    lostReasons: reasons.rows.map(r => ({ id: idOf(r), name: text(r.name) })),
  };
}

export const crmStagesShape = {
  stages: z.array(z.object({ id: z.string(), name: z.string().nullable(), won: z.boolean(), team: refShape }).strict()),
  lostReasons: z.array(z.object({ id: z.string(), name: z.string().nullable() }).strict()),
};
