# Changelog

## 0.1.4

- `register_payment` always uses Odoo's manual payment method, a registration in the books: a method through a payment provider (Stripe, Adyen and the like) could charge the customer's saved card. The wizard is read right before the payment is created; the manual method is chosen, a saved card (`payment_token_id`) is cleared, and the call is refused, with nothing registered, when the journal has only a provider's method, when Odoo would still use a saved card or another method, or when Odoo does not say which method it would use. Money in and money out (an invoice with a credit note, say) are registered in separate calls: Odoo would pick the journal's first method for the other direction, so a call with both is refused before anything is made.

## 0.1.3

- `update_timesheet` corrects only a line that is not invoiced and not validated (approved), as `delete_timesheet` deletes only such a line: the line is read right before the change, and a line that is validated or on an invoice is refused before anything is written. Where Odoo has the validation field, a line that does not say it is not validated is refused too, for both tools.

## 0.1.2

- `list_customer_invoices` and `get_customer_invoice`: customer invoices and credit notes only. A vendor bill is refused before any of it is returned, so a sales role can be given these without seeing what suppliers bill.
- Activities and notes per area (`sales`, `accounting`, `purchase`, `project`, `hr`): `schedule_<area>_activity`, `mark_<area>_activity_done` and `log_<area>_note` take only the area's own models (no model is in two areas; contacts have none), and an activity is marked done only when it is on one of them (read first, refused before anything is changed). A role given its own area's tools can never plan, finish or note anything on another area's records. The broad `schedule_activity`, `mark_activity_done` and `log_note` stay for a host that gives them to no narrow role.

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
