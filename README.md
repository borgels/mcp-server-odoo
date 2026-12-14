# mcp-server-odoo

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Odoo](https://www.odoo.com): sales, invoicing and accounting, purchase, inventory, CRM, projects and timesheets, employees, time off and expenses, plus careful generic access to any Odoo model. It lets an MCP client (Claude or any other MCP-capable assistant) do everyday work in Odoo: find what is open, draft and confirm, post and register, log and approve, with the rights of the Odoo user behind the API key.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Odoo S.A. "Odoo" is a trademark of Odoo S.A.

- Works with Odoo Online, Odoo.sh and your own server, Odoo 17 to 20. Odoo 19 and later are reached through the JSON-2 API; Odoo 17 and 18 through the older JSON-RPC API (set `ODOO_DATABASE` and `ODOO_LOGIN`).
- Odoo's own access rights always apply: the API key acts as its user, and the server can do nothing that user cannot do in Odoo.
- Read-only by default; writes are opt-in per instance.
- A few things are never done, whatever the user may do in Odoo: bank details, the chart of accounts, journals and taxes, users, groups, rights and settings are never changed, keys and passwords are never read, nothing posted or sent is ever deleted, and no tool chooses who receives money (see [Fixed limits](#fixed-limits)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Tools

Every tool is prefixed `odoo_` over MCP. Reads return fixed, documented shapes (amounts as decimal strings, dates ISO 8601, links as `{ id, name }`); the summaries add up in exact decimal arithmetic.

| Area | Read | Change *(write)* |
|---|---|---|
| Connection | `check_connection` (who the key is, company, Odoo version), `find_users` | |
| Contacts | `find_partners`, `get_partner` | `create_partner`, `update_partner` (never bank details) |
| Sales | `list_sale_orders`, `get_sale_order`, `sales_summary` (order intake by month, customer or salesperson), `invoice_summary` (invoiced revenue or spend by month, partner, salesperson, product or category) | `create_quotation`, `add_sale_order_lines`, `update_quotation`, `confirm_sale_order`, `cancel_sale_order`, `invoice_sale_orders`, `delete_draft_quotation` |
| Invoicing | `list_invoices`, `get_invoice`, `list_customer_invoices`, `get_customer_invoice` (customer side only, never a vendor bill), `receivables`, `payables` (aged, per partner), `list_taxes`, `list_payment_journals` | `create_invoice` (customer invoice, credit note, vendor bill or refund, as a draft), `add_invoice_lines`, `update_draft_invoice`, `post_invoices`, `credit_invoice` (draft credit note with Odoo's button), `register_payment`, `delete_draft_invoice` |
| Purchase | `list_purchase_orders`, `get_purchase_order` | `create_rfq`, `add_purchase_lines`, `confirm_purchase_order`, `cancel_purchase_order`, `bill_purchase_order`, `delete_draft_purchase_order` |
| Inventory | `find_products`, `stock_on_hand`, `list_transfers`, `get_transfer` | `create_product`, `update_product`, `set_transfer_quantities`, `validate_transfer`, `cancel_transfer` |
| CRM | `list_leads`, `get_lead`, `pipeline_summary`, `list_crm_stages` | `create_lead`, `update_lead`, `mark_lead_won`, `mark_lead_lost` |
| Projects | `list_projects`, `list_tasks`, `get_task`, `list_task_stages`, `list_timesheets`, `hours_summary` | `create_task`, `update_task`, `log_timesheet`, `log_timesheets` *(batch, up to 100)*, `update_timesheet`, `delete_timesheet` |
| Employees | `list_employees` (public work details only), `list_departments`, `list_my_time_off`, `list_time_off` (without the type of leave), `list_leave_types`, `my_time_off_balance`, `list_expenses`, `list_expense_categories` | `request_time_off`, `withdraw_my_time_off`, `approve_time_off`, `refuse_time_off` (never one's own), `create_my_expense`, `delete_my_draft_expense` |
| Activities | `list_my_activities` | `schedule_activity`, `mark_activity_done`, `log_note` (an internal note: never to the customer or other outside followers; internal followers are told as each has chosen in Odoo), and the same per area, limited to that area's own records (no model is in two areas, and contacts have none): `schedule_<area>_activity`, `mark_<area>_activity_done`, `log_<area>_note` for `sales`, `accounting`, `purchase`, `project` and `hr` |
| Any model | `list_models`, `describe_model`, `search_records`, `count_records`, `read_records` | `create_record`, `update_records`, `archive_records`, `delete_records` |

The generic tools reach any model the user can see, with an Odoo domain as the filter, so a host that grants tools per role marks the generic reads `broad`. They are checked against the same fixed limits as everything else.

### Fixed limits

These hold for every tool, also the generic ones, and cannot be turned off:

- **Never read:** API keys, passwords, two-factor secrets and their setup, tokens, system parameters, technical models (`ir.*`, but for the list of models and fields), mail, payment and sign-in provider settings, uploaded certificates and their keys, the private employee record (colleagues are read from the public one), any field whose name says it holds a secret, token, key or PIN, and on users anything but the plain fields (`src/odoo/guard.ts`). Also not as a search filter or a sort order, and not through a linked model: a dotted filter is followed through Odoo's description of the fields, and one that reaches such a model or field is refused.
- **Never changed:** bank accounts (`res.partner.bank`, and any bank, IBAN or account-number field on any record), the chart of accounts, journals, taxes, fiscal positions, currencies, users, groups, access rules, companies, settings and anything under `ir.*`, payments and reconciliation records directly, payroll and contracts, the settings of leave approval and accrual, and mail, activities and followers directly. A workflow state is never written as a field: a record moves on only through Odoo's own buttons (`action_confirm`, `action_post` and so on), which run Odoo's own checks. The generic create, update and archive change only reviewed business records (contacts, products, leads, projects, tasks, orders and the records of common apps such as fleet, maintenance, helpdesk, repairs, manufacturing, events and recruitment) and the company's own models (`x_...`); on any other model they set only the company's own fields (`x_...`, from Odoo Studio). A record's visibility, collaborators and company are never set. They take plain values only (text, numbers, dates, a link by id, a list of ids for a many2many field): no line commands, no lines, no read-only or related fields, no field Odoo does not have and no link to a bank account or a group, checked against Odoo's own description of the model before anything is written.
- **Deleted only while it has had no effect:** a quotation or request for quotation still in draft, an invoice or bill in draft that was never posted or sent, a draft transfer or expense, an own leave request not yet approved, an unvalidated timesheet line. Odoo's state is read right before the deletion, and a record that has history in its chatter (a mail sent from it, a message or note someone wrote, a completed activity, or a tracked change such as its state) is kept even if it is a draft again. Anything about mail, activities, followers and notes is changed only through the tools for activities and notes, which send no mail to anyone outside the company (a note reaches internal followers as each has chosen in Odoo, as Odoo's own Log note button does). Anything else is archived instead.
- **No tool chooses who receives money.** `register_payment` records a payment against posted invoices for their own partner, in a bank or cash journal; it never takes a bank account, and an invoice is created without one (Odoo uses the company's own).
- **Leave stays private.** Other people's time off is listed without its type (it can be health data), a manager never approves or refuses their own request, and colleagues are read from Odoo's public employee records only.

## Quick start

Requires Node.js 22 or later and an Odoo API key.

1. In Odoo, open your profile (*My Profile* → *Account Security*) and create an API key. From Odoo 18 a key must have an expiry date; create a new one before it runs out.
2. On Odoo Online the external API needs the *Custom* plan. Odoo.sh and your own server have it on every edition.

```bash
npx mcp-server-odoo
```

Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-odoo.git
cd mcp-server-odoo
npm ci
npm run build
```

Claude Code:

```bash
claude mcp add odoo \
  --env ODOO_API_KEY=<key> --env ODOO_BASE_URL=https://<your-company>.odoo.com \
  -- npx -y mcp-server-odoo
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "odoo": {
      "command": "npx",
      "args": ["-y", "mcp-server-odoo"],
      "env": {
        "ODOO_API_KEY": "<key>",
        "ODOO_BASE_URL": "https://<your-company>.odoo.com"
      }
    }
  }
}
```

For Odoo 17 or 18, add `ODOO_DATABASE` (the database name) and `ODOO_LOGIN` (the login of the key's user).

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-odoo`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name odoo-mcp -p 127.0.0.1:3000:3000 \
  -e ODOO_API_KEY=<key> \
  -e ODOO_BASE_URL=https://<your-company>.odoo.com \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-odoo:latest

claude mcp add --transport http odoo http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `ODOO_AUDIT_LOG` into it (e.g. `-v odoo-audit:/audit -e ODOO_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Odoo

| Variable | Default | Description |
|---|---|---|
| `ODOO_API_KEY` | – | **Required.** The API key of the Odoo user the server acts as. |
| `ODOO_BASE_URL` | – | **Required.** Your Odoo address: `https://<your-company>.odoo.com` on Odoo Online, your Odoo.sh address, or your own server. Must be `https` (loopback `http` is allowed for local mocks). |
| `ODOO_DATABASE` | – | The database name. Needed for JSON-RPC (Odoo 17 and 18), and on a server with more than one database. |
| `ODOO_LOGIN` | – | The login of the key's user. Needed for JSON-RPC (Odoo 17 and 18). |
| `ODOO_PROTOCOL` | `auto` | `json2` (Odoo 19 and later), `jsonrpc` (Odoo 17 and 18) or `auto`: JSON-2 first, and JSON-RPC when the server has no JSON-2 and `ODOO_DATABASE` and `ODOO_LOGIN` are set. |
| `ODOO_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `ODOO_MAX_CONCURRENCY` | `1` | Maximum concurrent requests to Odoo. Odoo Online's acceptable use policy asks for about one call at a time; raise it only for your own server. |
| `ODOO_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

Reads are retried on a timeout, 429 or 5xx; a change is never retried, because Odoo may have carried it out.

### Access control

| Variable | Default | Description |
|---|---|---|
| `ODOO_ENABLE_WRITES` | `false` | Enable the write tools. |
| `ODOO_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `odoo_` prefix. |
| `ODOO_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createOdooGateway, odooToolCatalog } from 'mcp-server-odoo/gateway';

const gateway = createOdooGateway({ apiKey: person.odooKey, baseUrl: 'https://<company>.odoo.com', policy: { enableWrites: true } });
const result = await gateway.callTool('receivables', { overdueOnly: true }, { caller: 'person-1' });
```

- **Explicit credentials.** `apiKey` and `baseUrl` are required (`database` and `login` are optional, for JSON-RPC); the address is normalised and checked with `normalizeOdooBaseUrl` (https only, no credentials, query or fragment), and every request goes only to the public addresses the name resolves to, never to a private or loopback one; a missing value throws when the gateway is created. A gateway never reads `ODOO_API_KEY` or `ODOO_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createOdooGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `ODOO_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `ODOO_ENABLE_WRITES`, `ODOO_DISABLED_TOOLS`, `ODOO_AUDIT_LOG` or `ODOO_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`ODOO_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). A tool without a form passes the vendor's data on as before.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). An Odoo API key always acts as its own user, so the server cannot switch to another user: with `actAs`, every call first checks that the key's user is that person (the user's login or email, compared without regard to case), and otherwise refuses with `actAsRefused: 'not_permitted'` and a fixed text before anything is read or changed. A host that gives each person their own key therefore gets every change made as that person in Odoo, with Odoo's own rights and history. A malformed `actAs` refuses the call (`invalid`) before anything is sent; only an absent `actAs` means no person (`null` is refused). The server adds the email to no audit record, text or field of its own. Tools about "my" records (`list_my_time_off`, `create_my_expense`, `list_my_activities` and the like) use the key's user.
- **Changes in batch.** A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].price`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `odooToolCatalog` is a frozen list of every tool: `name` (without the `odoo_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `odooGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]`, with a comment saying so. In this server `create_partner` and `create_record` carry `supplier.create` (a contact can be paid as a supplier), `post_invoices` carries `ledger.post`, `invoice.issue` and `credit_note.issue`, and `register_payment` carries `payment.register`. A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `odooServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`: `json-2`), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One identity per key.** Every caller acts with the rights of the Odoo user behind the configured API key, and Odoo's own access rights and record rules apply. Give that user the least rights that work. Keys expire (from Odoo 18 at most three months for an ordinary user), so plan to replace them.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the API key can see. To separate data, run several instances with different keys.
- **Writes are off by default.** Write tools are annotated as destructive so clients can ask for confirmation. Read-only tools get a client that refuses every Odoo method that is not a read (`search_read`, `read`, `search_count`, `fields_get` and the like). When `ODOO_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The API key stays on the Odoo origin.** Redirects are never followed, the base URL must use `https`, the gateway connects only to public addresses, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/odoo.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/odoo/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests, packs and publishes the tarball to npm through trusted publishing (no stored token; npm adds provenance when the repository is public), then publishes `server.json` to the MCP Registry. Versions already on npm or in the registry are skipped, so a failed run can be re-run. Pre-release tags (`vX.Y.Z-rc.1`) go to the npm dist-tag `next` and not to the registry. `publish.yml` pushes the `vX.Y.Z` image.

The first version of a new package is published by hand; see the header of `.github/workflows/release.yml`.

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
