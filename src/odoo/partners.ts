import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import {
  createOne,
  given,
  idOf,
  readOne,
  ref,
  refShape,
  searchPage,
  text,
  type Domain,
  type OdooRecord,
} from './records.js';

/** Contacts (res.partner): customers, suppliers and their people. Bank accounts are never read or written here. */

const PARTNER_FIELDS = [
  'name',
  'is_company',
  'parent_id',
  'email',
  'phone',
  'vat',
  'ref',
  'street',
  'zip',
  'city',
  'country_id',
  'website',
  'customer_rank',
  'supplier_rank',
  'user_id',
  'active',
] as const;

export const partnerShape = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    isCompany: z.boolean(),
    parent: refShape,
    email: z.string().nullable(),
    phone: z.string().nullable(),
    vat: z.string().nullable().describe('VAT or company registration number.'),
    reference: z.string().nullable().describe("The company's own reference for the contact."),
    street: z.string().nullable(),
    zip: z.string().nullable(),
    city: z.string().nullable(),
    country: refShape,
    website: z.string().nullable(),
    isCustomer: z.boolean().describe('Has been a customer (customer rank above 0).'),
    isSupplier: z.boolean().describe('Has been a supplier (supplier rank above 0).'),
    salesperson: refShape,
    active: z.boolean(),
  })
  .strict();

export function partnerOf(r: OdooRecord): z.infer<typeof partnerShape> {
  return {
    id: idOf(r),
    name: text(r.name),
    isCompany: r.is_company === true,
    parent: ref(r.parent_id),
    email: text(r.email),
    phone: text(r.phone),
    vat: text(r.vat),
    reference: text(r.ref),
    street: text(r.street),
    zip: text(r.zip),
    city: text(r.city),
    country: ref(r.country_id),
    website: text(r.website),
    isCustomer: typeof r.customer_rank === 'number' && r.customer_rank > 0,
    isSupplier: typeof r.supplier_rank === 'number' && r.supplier_rank > 0,
    salesperson: ref(r.user_id),
    active: r.active !== false,
  };
}

export const partnerListShape = {
  partners: z.array(partnerShape),
  more: z.boolean().describe('True when there are more matches than returned; ask with a higher offset.'),
};

export async function findPartners(
  client: UpstreamClient,
  input: { query?: string; kind?: 'customer' | 'supplier' | 'any'; companiesOnly?: boolean; limit?: number; offset?: number },
) {
  const domain: Domain = [];
  if (input.query) {
    domain.push('|', '|', '|', ['name', 'ilike', input.query], ['email', 'ilike', input.query], ['vat', 'ilike', input.query], ['ref', '=', input.query]);
  }
  if (input.kind === 'customer') domain.push(['customer_rank', '>', 0]);
  if (input.kind === 'supplier') domain.push(['supplier_rank', '>', 0]);
  if (input.companiesOnly) domain.push(['is_company', '=', true]);
  const { rows, more } = await searchPage(client, 'res.partner', domain, PARTNER_FIELDS, { ...input, order: 'name asc' });
  return { partners: rows.map(partnerOf), more };
}

export async function getPartner(client: UpstreamClient, input: { partnerId: number }) {
  return partnerOf(await readOne(client, 'res.partner', input.partnerId, PARTNER_FIELDS));
}

export const partnerValues = {
  name: z.string().trim().min(1).max(200).describe('Name of the company or person.'),
  isCompany: z.boolean().optional().describe('True for a company, false for a person.'),
  parentId: z.number().int().positive().optional().describe('The company a person works for (its contact id).'),
  email: z.string().trim().max(254).optional(),
  phone: z.string().trim().max(64).optional(),
  vat: z.string().trim().max(32).optional().describe('VAT number.'),
  reference: z.string().trim().max(64).optional().describe("The company's own reference."),
  street: z.string().trim().max(200).optional(),
  zip: z.string().trim().max(24).optional(),
  city: z.string().trim().max(128).optional(),
  countryCode: z
    .string()
    .regex(/^[A-Za-z]{2}$/)
    .optional()
    .describe('Country as an ISO 3166 two-letter code (DK, ES, DE).'),
  website: z.string().trim().max(256).optional(),
  customer: z.boolean().optional().describe('Mark as a customer.'),
  supplier: z.boolean().optional().describe('Mark as a supplier.'),
};

type PartnerInput = { [K in keyof typeof partnerValues]?: z.infer<(typeof partnerValues)[K]> };

async function partnerVals(client: UpstreamClient, input: PartnerInput): Promise<Record<string, unknown>> {
  let countryId: number | undefined;
  if (input.countryCode) {
    const rows = await client.call<OdooRecord[]>('res.country', 'search_read', {
      domain: [['code', '=', input.countryCode.toUpperCase()]],
      fields: ['id'],
      limit: 1,
    });
    const found = Array.isArray(rows) ? rows[0] : undefined;
    if (typeof found?.id !== 'number') throw new Error('No country with that code was found in Odoo.');
    countryId = found.id;
  }
  return given({
    name: input.name,
    is_company: input.isCompany,
    parent_id: input.parentId,
    email: input.email,
    phone: input.phone,
    vat: input.vat,
    ref: input.reference,
    street: input.street,
    zip: input.zip,
    city: input.city,
    country_id: countryId,
    website: input.website,
    // Odoo counts the rank up itself on each sale or purchase; 1 marks the contact without changing a higher count.
    customer_rank: input.customer === true ? 1 : undefined,
    supplier_rank: input.supplier === true ? 1 : undefined,
  });
}

export async function createPartner(client: UpstreamClient, input: PartnerInput & { name: string }) {
  const id = await createOne(client, 'res.partner', await partnerVals(client, input));
  return getPartner(client, { partnerId: id });
}

export async function updatePartner(client: UpstreamClient, input: PartnerInput & { partnerId: number }) {
  const { partnerId, ...rest } = input;
  const vals = await partnerVals(client, rest);
  // A rank is never lowered through this tool: a contact stays a customer or supplier once it has been one.
  if (rest.customer === false) delete vals.customer_rank;
  if (rest.supplier === false) delete vals.supplier_rank;
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await client.call('res.partner', 'write', { ids: [partnerId], vals });
  return getPartner(client, { partnerId });
}
