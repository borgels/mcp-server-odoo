# Changelog

## 0.1.1

- Embedded with the host's own fetch, the gateway resolves the Odoo address before every request and sends nothing to a private or local network (the pinned lookup only applies to its own fetch). The lookup counts against the attempt's timeout. A host that must stop DNS rebinding pins its own fetch, or gives none.

## 0.1.0

The first version of the Odoo server, built on the shared server template
(0.8.1: gateway, key admission, sink check, batch, business functions).

- Odoo 17 to 20 on Odoo Online, Odoo.sh and your own server: JSON-2
  (`/json/2/<model>/<method>`, bearer key) for Odoo 19 and later, and
  JSON-RPC (`/jsonrpc`, database and login) for Odoo 17 and 18, chosen with
  `ODOO_PROTOCOL` (`auto` by default). One call at a time by default, as
  Odoo Online asks.
- 92 tools: contacts, sales (quotations to invoices, order intake), invoicing
  and accounting (drafts, posting, credit notes, payments against posted
  invoices, revenue and spend from the invoice analysis, aged receivables and
  payables), purchase, inventory (stock and transfers), CRM,
  projects and timesheets (one line or up to 100 in a batch), employees,
  time off (with one's own balance) and expenses, activities and internal notes, and generic access to
  any model (list, describe, search, count, read, create, update, archive,
  delete).
- Fixed limits in `src/odoo/guard.ts`: keys, passwords, tokens and system
  settings are never read; bank details, the chart of accounts, journals,
  taxes, users, groups, rights, settings, payments directly, payroll and
  outgoing mail are never changed; a workflow state is never written as a
  field; only drafts without effect outside Odoo are deleted, checked right
  before; no tool takes a bank account or chooses who receives money.
- Summaries read page by page (up to 50,000 records) and say when they are
  not complete. The connection check gives each company's currency and the
  end of its fiscal year.
- The generic create and update take plain values only, checked against
  Odoo's own description of each field; a dotted filter is followed through
  the linked models.
- Errors are our own texts: Odoo's exception class is matched against a
  fixed list; its message is never passed on.
- The gateway connects only to the public addresses the Odoo name resolves
  to, and normalises the address (`normalizeOdooBaseUrl`).
- With `actAs`, every call checks that the key's user is the person.
