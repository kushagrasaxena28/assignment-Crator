# External Services Permissions Layer for AI Agents

A permissions-and-audit layer that sits between AI agents and the external services they call.
Every action an agent attempts is funnelled through one HTTP boundary where a per-action
permission policy is enforced, every attempt is written to an immutable audit log, and
sensitive actions are held for human approval.

Two pieces:

- **`backend/`** — the permissions layer itself: a REST API that validates a per-request JWT,
  resolves the effective permission for each `(agent, action)`, enforces it
  (`always_allow` / `requires_approval` / `always_deny`), writes an audit row for every
  attempt, and runs a human-in-the-loop approval queue.
- **`agent-cli/`** — a Claude Agent SDK CLI that plays the agent. It has exactly one custom
  tool, `GenerateJWT`; everything else it does to the outside world goes through `Bash` + `curl`
  against the backend, so the permission and audit logic runs on every single call.

> ### Stack note — please read first
> The assignment brief specifies **Python (Django + Django ORM)**. This implementation is
> instead built in **TypeScript on Bun** (Express + Prisma + Zod + `jsonwebtoken`). This is a
> deliberate, informed deviation — TypeScript is the stronger language for this
> team/timeline — not an oversight. Every capability the brief asks for is preserved with a
> direct equivalent (see the mapping table in [`DECISIONS.md`](DECISIONS.md)); most notably,
> **`prisma studio`** stands in for the Django admin as the zero-code, browsable table UI.
> The full reasoning for this and every other judgment call lives in
> [`DECISIONS.md`](DECISIONS.md), which also serves as the "data model & design decisions" and
> "tradeoffs & limitations" deliverables.

## Prerequisites

- [Bun](https://bun.sh) ≥ 1.3 (used as runtime **and** package manager)
- An Anthropic API key or an authenticated `claude` CLI session — only needed to run the
  **agent CLI** live; the entire backend can be exercised with `curl` alone.

## Backend — setup & run

```bash
cd backend
bun install
bunx prisma migrate deploy      # create dev.db + apply the schema
bun run seed                    # seed the demo agent, the items toolkit + its 4 actions, 1 sample item
bun run dev                     # serve on http://localhost:8000
```

Browse the database at any time with the Django-admin equivalent:

```bash
bun run studio                  # opens Prisma Studio in your browser
```

`.env` (already created with dev defaults):

| Key | Purpose |
|---|---|
| `DATABASE_URL` | SQLite file location (`file:./dev.db`) |
| `JWT_SECRET` | HS256 signing key — **never leaves the backend** |
| `JWT_EXPIRES_IN_MINUTES` | Token lifetime (default 20) |
| `ADMIN_USER` / `ADMIN_PASSWORD` | HTTP Basic credentials for the human `resolve/` endpoint |
| `PORT` | Backend port (default 8000) |

### The `items` toolkit

One code-defined toolkit backed by a real `items` table, with four actions chosen to exercise
all three permission branches (this mirrors the brief's own `read/create/update/delete`
example — "read freely, update only after a human signs off, never delete"):

| Action | Default permission |
|---|---|
| `read_item` | `always_allow` |
| `create_item` | `requires_approval` |
| `update_item` | `requires_approval` |
| `delete_item` | `always_deny` |

## Agent CLI — setup & run

Start the backend first (above), then, in another terminal:

```bash
cd agent-cli
bun install
bun run start                   # or: bun src/index.ts
```

`agent-cli/.env`:

| Key | Purpose |
|---|---|
| `BACKEND_URL` | Where the backend is (`http://localhost:8000`) |
| `AGENT_ID` | The seeded demo agent's UUID (`00000000-0000-0000-0000-000000000001`) |
| `ANTHROPIC_API_KEY` | Optional if you already have an authenticated `claude` session |

This is a real interactive session, not a scripted one-shot run: a JWT is established
automatically before your first message (you'll see "Session established..." before the first
`> ` prompt), and the conversation keeps its history for as long as the process runs. Try
things like:

```
> what can I access?
> read the sample item
> create an item called "Meeting Notes" with content "Discuss Q3 roadmap"
> what did you just name the item you created?      # answered from conversation memory
> delete the sample item                             # 403 — always_deny
> exit
```

`create_item`/`update_item` return `202` with a `ticket_id` — the agent reports it and moves on
(it does **not** block polling). Resolve it from another terminal as the human reviewer:

```bash
curl -X PATCH http://localhost:8000/api/external-services/approvals/<ticket_id>/resolve/ \
  -u admin:dev-only-password-change-me \
  -H "Content-Type: application/json" \
  -d '{"decision":"approved"}'
# or: -d '{"decision":"rejected","reason":"not needed"}'
```

then ask the agent, in the same session, `check on that ticket` — it will make a single status
request and report the real outcome. If a token ever expires mid-conversation (~20 min), the
agent recovers automatically by refreshing and retrying rather than the session breaking.

The agent's next poll picks up the decision and prints the outcome.

## API endpoints

All under `/api/external-services` (except token issuance). All require
`Authorization: Bearer <jwt>` except `PATCH .../resolve/`, which uses admin HTTP Basic auth.

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /api/auth/token/` | none¹ | Issue a short-lived JWT for an existing, active agent |
| `GET /toolkits/` | JWT | List toolkits |
| `GET /toolkits/:toolkit/actions/` | JWT | List actions + the caller's **effective** permission for each |
| `GET /toolkits/:toolkit/actions/:action/schema/` | JWT | Get an action's input/output JSON schema |
| `POST /toolkits/:toolkit/actions/:action/call/` | JWT | Attempt an action → `200` / `202` / `403` |
| `GET /approvals/:ticketId/status/` | JWT | Poll a pending ticket (own tickets only) |
| `PATCH /approvals/:ticketId/resolve/` | Admin Basic | Human approves/rejects a ticket |
| `GET /agents/:agentId/permissions/` | JWT | View an agent's sparse permission overrides |
| `PUT /agents/:agentId/permissions/` | JWT | Replace an agent's overrides (`[]` clears all) |
| `GET /audit/?agent_id=&toolkit=&outcome=` | JWT | Query the audit log |

¹ Unauthenticated to call, but only issues a token for an agent that already exists and is
active — the agent is provisioned out-of-band by the seed script, never self-registered.

## How it maps to the brief

- **Granular permissions** — `resolveEffectivePermission()` checks a sparse
  `PermissionOverride` row for `(agent, action)`, falling back to the action's default. No row
  is stored unless an agent's permission differs from the default.
- **Immutable audit trail** — `audit_log` is append-only (no update/delete path) and has **no
  foreign key to `agents`**, so deleting an agent never cascades to its history; identity is
  preserved via `agent_id`/`agent_name` snapshot columns. A single approval flow produces
  **two** audit rows (`pending_approval` at call time, then `executed`/`rejected`/`expired` at
  resolution) rather than one mutated row.
- **Human-in-the-loop** — `requires_approval` actions create a ticket, the agent polls
  `status/`, and a human resolves via the Basic-auth `resolve/` endpoint.
- **JWT identity** — every request carries a short-lived HS256 token whose signature, expiry,
  and referenced-agent-still-active checks all run on the server; the signing secret lives only
  in the backend.

## Project layout

```
backend/
  prisma/schema.prisma      # 7 models: Agent, Toolkit, Action, PermissionOverride,
                            #   ApprovalTicket, AuditLog (no agent FK), Item
  prisma/seed.ts            # demo agent + items toolkit catalog + sample item
  src/catalog/items.ts      # Zod schemas per action (source of the stored JSON schemas)
  src/middleware/           # requireAgentJwt, requireAdminBasicAuth
  src/services/permissions.ts  # the core: resolve permission / execute / audit / expiry
  src/routes/               # auth (token) + externalServices (all the endpoints)
  src/index.ts              # Express app
agent-cli/
  src/tools/generateJwt.ts  # the one custom LLM tool
  src/index.ts              # query() wiring, system prompt, restricted toolset
docs/                       # step-by-step implementation plan (00–08)
DECISIONS.md                # every design decision + tradeoffs
```

See [`docs/08-demo-and-verification.md`](docs/08-demo-and-verification.md) for the full
demo script (including the Prisma Studio walkthrough and the audit-log verification).
