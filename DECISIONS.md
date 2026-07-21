# Design Decisions & Assumptions

The assignment brief (`crator-backend-internship-assignment.pdf`) deliberately leaves several
implementation calls to us. This doc records each open question, the decision, and why —
so it doubles as the "data model and design decisions" / "tradeoffs and limitations" deliverable.

## Stack deviation: TypeScript/Bun instead of Python/Django

**Decision:** Both pieces — backend and CLI agent — are built in TypeScript on Bun, not the
brief's stated "Python (Django + Django ORM)."

**Why we're flagging this explicitly:** the brief names the stack directly, and the role
("Backend Engineering Intern (AI)") is being evaluated partly on stack-specific fluency —
Django admin, Django ORM, DRF-style views are called out by name throughout the doc, not just
suggested. This is a deliberate, informed deviation from an explicit requirement, made because
TypeScript is the stronger language for this team/timeline. **This should be called out
up front in the README and in the video** so it reads as an intentional, justified choice
rather than a missed requirement.

**Replacement stack, chosen to preserve every capability the brief actually asks for (not
just the named tools):**
| Brief asks for | Django version | TS/Bun replacement | Why it's an equivalent |
|---|---|---|---|
| Runtime / package manager | `pip`/`venv` | Bun (`bun init` to scaffold, `bun index.ts` to run) | Single tool for install + run + TS execution, no separate build step |
| Web framework | Django + DRF | [Express](https://expressjs.com) | The de facto standard Node framework; middleware model maps directly onto DRF's permission/auth classes for the JWT-verification step |
| ORM / persistence | Django ORM | [Prisma](https://www.prisma.io) 6.x | Schema-as-code (`schema.prisma`), migrations via `prisma migrate`, closest TS analogue to Django's migration-driven ORM workflow. Pinned to 6.x: SQLite enum support requires Prisma ≥ 6.2.0, and 6.x keeps the classic `@prisma/client` generator — Prisma 7's new `prisma-client` generator + `prisma.config.ts` layout is avoided to keep the build simple. |
| "Browsable from admin UI without building anything custom" | Django admin | `prisma studio` | Free, zero-code, browser-based table viewer/editor over the same SQLite file — the actual capability the brief is asking for (inspect/edit rows without a custom frontend), not tied to Django specifically |
| JWT signing/verification | PyJWT | [`jsonwebtoken`](https://github.com/auth0/node-jsonwebtoken) | The standard Node JWT library, same call shape as PyJWT (`sign`/`verify`, HS256), used inside a small Express middleware that mirrors DRF's auth-class pattern |
| Validation (request bodies, and action params against `input_schema`) | (implied, no library named) | [Zod](https://zod.dev) 4 | Schemas defined once in TS via Zod, giving both runtime validation (`.safeParse()`) and inferred types; the brief's "input schema... stored as JSON" is satisfied by generating JSON Schema from each Zod schema via Zod 4's built-in `z.toJSONSchema()` at catalog-registration time, so the DB still stores portable JSON while validation runs against the native Zod object. (The older `zod-to-json-schema` package emits an empty schema for Zod 4 objects, so the native converter is used instead.) |
| SQLite | Django's SQLite backend | SQLite via Prisma's `sqlite` provider | Native Prisma support, no extra dependency |
| Claude Agent SDK | Python SDK | `@anthropic-ai/claude-agent-sdk` (TS) | Official TS SDK, same tool-registration API (`GenerateJWT` as a custom tool, `Read`/`Write`/`Edit`/`Bash` built in) |

## Toolkit choice

**Decision:** Build one custom, code-defined toolkit called `items`, with exactly the four
actions the brief's own background section uses as its example: `read_item`, `create_item`,
`update_item`, `delete_item`. Backed by a real `items` table in the SQLite DB (not a live
third-party API).

**Why:** The brief explicitly permits this fallback ("if wiring up a live MCP server turns out
to be a hassle... it's acceptable to register the same toolkit through a small piece of Python
code that mimics what the MCP discovery step would have produced"). Mirroring the brief's own
`read/create/update/delete` example keeps the demo legible and directly demonstrates the exact
policy the brief describes: "read freely, update only after a human signs off, never delete."

**Permissions:**
| Action | Default permission | Rationale |
|---|---|---|
| `read_item` | `always_allow` | Non-destructive, safe to run freely |
| `create_item` | `requires_approval` | Mutating, but low-stakes enough to demo approval |
| `update_item` | `requires_approval` | Mutating — "only after a human signs off" |
| `delete_item` | `always_deny` | Destructive — "never delete" |

That's 4 actions total, matching the "keep the demo simple... ~4 actions" guidance, and covers
all three permission branches.

## Execution model (simulated, not a live external call)

**Decision:** "Executing" an action means actually mutating the local `items` table — real reads
and writes against our own DB — rather than calling out to a live third-party API.

**Why:** Removes any dependency on live credentials during recording (nothing to expire or
break mid-demo), while still being a *real* state change you can point to in `prisma studio`
afterward — more convincing than a canned/static JSON blob, without the fragility of a
live external dependency.

## Missing endpoint: token issuance

**Gap noticed:** The brief describes the JWT flow in prose (`GenerateJWT` "calls a token
issuance endpoint on the Django backend") but never lists that endpoint in the API Endpoints
section.

**Decision:** Add `POST /api/auth/token/`, unauthenticated, body `{"agent_id": "<uuid>"}`,
response `{"token": "<jwt>", "expires_at": "<iso8601>"}`. Looks up the `Agent` by UUID, checks
`is_active`, signs a JWT with `agent_id`, `agent_name`, `exp` (20 min from issue).

**Why:** Something has to exist for `GenerateJWT` to call. Keeping it unauthenticated but
scoped to *issuing a token for an agent that must already exist and be active* mirrors how
service-to-service token exchange typically works — the "auth" here is knowing a valid,
active agent UUID, which is itself provisioned out-of-band (see Agent bootstrap below).

## Agent bootstrap

**Decision:** One `agents` row (`demo-agent`) is pre-seeded via a small seed script (`bun run
seed`) before the demo. Its UUID is passed to the CLI via an environment variable
(`AGENT_ID`), which `GenerateJWT` reads and sends to `/api/auth/token/`.

**Why:** The endpoint list has no self-registration route, and adding an unauthenticated
"create your own identity" endpoint would itself be a permission hole — the opposite of what
this whole layer exists to prevent. Pre-seeding matches "keep the demo simple."

## Admin auth on `resolve/`

**Decision:** `PATCH .../resolve/` is guarded by an Express middleware that parses the standard
`Authorization: Basic <base64>` header and checks the decoded `username:password` against an
admin credential pair set via env vars (`ADMIN_USER` / `ADMIN_PASSWORD`).

**Why:** Curl/Postman/Bruno can hit it directly with `-u admin:password`, no session-cookie
extraction needed, and it still satisfies "admin auth" as specified — HTTP Basic Auth is a
protocol-level standard, not a Django-specific feature, so this carries over unchanged from
the original decision regardless of framework.

## Audit log: append-only + survives agent deletion

**Decision:** `audit_log` has **no foreign key to `agents` at all**. It stores `agent_id`
(plain UUID column) and `agent_name` (plain string column) captured at write time — a
snapshot, not a relationship.

**Why:** The brief's requirement is specifically that "deleting an agent must not
cascade-delete its log rows." An `on_delete=SET_NULL`-style FK would satisfy that but also
erase *which* agent did what the moment the row is deleted — defeating the point of an audit
trail — and it adds on-delete-behavior complexity for no benefit, since we never need to join
`audit_log` back to a live `agents` row (the query endpoint filters by `agent_id` as a plain
value, not a join). Dropping the FK entirely is both simpler and more correct: there's nothing
to cascade, and identity is preserved permanently regardless of what happens to the `agents`
table. (`agents.is_active` remains, unrelated — that's for soft-disabling an agent going
forward, not for protecting historical logs.)

**Lifecycle nuance:** because the table is append-only (no update path), resolving a ticket
does **not** edit the original `pending` audit row — it **appends a new row** with the final
outcome (`executed` / `rejected`). So a full approval-flow demo produces two audit rows for
one logical action: one at call-time (`pending_approval`), one at resolve-time (final outcome).

## Permission resolution & override semantics

**Decision:**
- Resolution order: agent-specific `PermissionOverride` row for `(agent, action)` if it
  exists → else `Action.default_permission`.
- `PUT /agents/<id>/permissions/` is a **full replace**: body is
  `{"overrides": [{"action": "<slug>", "permission": "..."}]}`, and the endpoint deletes all
  existing overrides for that agent and recreates exactly what was sent (including "send an
  empty list to clear all overrides").

**Why:** Matches PUT's idempotent/replace semantics rather than a partial-patch model, and
keeps the sparse-storage rule (brief: "do not pre-populate a row for every combination")
trivial to enforce — the override table only ever contains rows for the exact set the client
last sent.

## Input validation against schema

**Decision:** Each action's input schema is defined once as a Zod schema in the seed/catalog
code. `POST .../call/` validates `params` against that Zod schema (`.safeParse()`) *before*
the permission check runs — a violation returns `400` and is written to the audit log with
outcome `invalid_params`, distinct from the `403` a permission denial returns. The DB's
`input_schema`/`output_schema` JSON columns are populated by converting the same Zod schema via
Zod 4's built-in `z.toJSONSchema()` at registration time, so the stored schema and the runtime
validator can never drift out of sync with each other.

**Why:** The brief has us store input/output schemas per action; validating against them is
the obvious use for that data and keeps error semantics clean (400 = malformed request,
403 = well-formed but not permitted, 202 = well-formed and pending review). Deriving the
stored JSON from the Zod schema (rather than hand-writing both) removes a whole class of
"schema says X, validator checks Y" bugs. Logging the 400 too (rather than short-circuiting
before any audit write) follows the brief's "every attempt... regardless of outcome" wording
literally — a malformed call still leaves a trace, even though it never got far enough to
reach a permission decision.

**Implementation note — item ids validate as non-empty strings, not strict UUIDs.** Action
params reference items by id, and Zod 4's `z.uuid()` enforces RFC version/variant bits that the
human-friendly seed ids (e.g. `10000000-…-0001`) don't satisfy — using it would `400` the
demo's happy-path `read_item`. Since an id is just an opaque lookup key here (a nonexistent id
returns `{ found: false }`, not an error), the input schemas use `z.string().min(1)`. The
`400 invalid_params` branch is still exercised (e.g. `create_item` with a missing `name`).

## Approval ticket expiry

**Decision:** Expiry is checked lazily — `GET .../status/` and `PATCH .../resolve/` both
compare `Date.now()` against `expires_at` and flip a still-`pending` ticket to `expired`
on read, rather than running a background sweep job.

**Why:** The brief explicitly excludes "complex concurrency handling" from evaluation; a
scheduled worker (cron, a `setInterval` daemon, etc.) would be new infrastructure for a demo
that only needs correctness at the moments the ticket is actually looked at.

## CLI polling behavior

**Decision:** Fixed 2-second interval, capped at ~30 attempts (~1 minute), available as an
explicit "wait for it" mode. If still `pending` after the cap, the CLI prints a message and
gives up rather than blocking forever.

**Why:** No requirement in the brief for infinite polling, and a hard cap keeps any given wait
bounded — the presenter (or user) has a clear window to switch to curl/Postman and resolve the
ticket before the agent gives up. See "CLI architecture: interactive session, not a scripted
run" below for why this loop is no longer the *default* reaction to a `202`.

## CLI architecture: interactive session, not a scripted run

**Decision:** The CLI became a real multi-turn conversation instead of a single autonomous
script. Concretely:
- **Authentication happens before the user's first message**, via a small session module
  (`agent-cli/src/session.ts`) that caches the JWT and refreshes it transparently (including
  after a 401), not as "step 1" the model has to remember to perform.
- **The system prompt describes the environment and available actions rather than a fixed
  numbered procedure.** The agent decides what to do in response to whatever the user actually
  asks.
- **One long-lived `query()` call, fed by a persistent `AsyncIterable<SDKUserMessage>` bridged
  from stdin**, rather than a fresh `query()` per message — this is what makes the SDK retain
  conversation history across turns, so a later question ("what did you just create?") can be
  answered from context without re-querying the backend.
- **A `202 pending_approval` no longer triggers automatic 2s/30-attempt polling.** It just
  reports the `ticket_id`; the agent only checks status (a single request, not a loop) when the
  user actually asks it to.

**Why:** The original scripted design (a fixed 8-step sequence run once, autonomously) was
right for a one-shot recorded demo, but it couldn't answer a basic question like "what tools do
I have access to?" — nothing in that design responds to a real user turn at all;
`GET /toolkits/` only got called because a script step said to. Making discovery something the
*model* decides to do in response to an actual question, rather than a hardcoded step, requires
there to be a real conversation with persistent history — which is what this change is.
The auto-polling removal follows from the same shift: blocking the terminal for up to a minute
after every mutating call is fine for an unattended recording, but wrong for an interactive
session where the user might want to do something else while a ticket is pending.

**Note:** this doesn't remove anything the brief requires. `GenerateJWT` is still the one
custom LLM tool (now also callable by the model directly with `{"refresh": true}` to recover
from a 401); the agent still never gets a direct tool for any toolkit action, still never calls
`resolve/`, and the fixed-interval polling loop still exists as an explicit "wait for it" path
if the user asks the agent to wait for a decision.

## Explicitly out of scope (documented, not solved)

- **Live external API integration** — simulated against a local model instead (see above).
- **Rate limiting / JWT replay protection** — no nonce/jti tracking; a captured token is valid
  for the rest of its ~20 min window. Acceptable per the brief's "not evaluated: complex
  concurrency handling"; would matter in a real production layer.
- **Background workers for expiry sweeps** — handled lazily instead (see above).
- **Multi-agent / multi-reviewer concurrency** (two reviewers resolving the same ticket at
  once, etc.) — single demo agent, single reviewer, sequential flow only.

---

*Next step: `bun init` the backend (Express + Prisma + `jsonwebtoken` + Zod), define the
Prisma schema → JWT auth middleware → catalog seed script → `call/` / `status/` / `resolve/`
routes, run with `bun index.ts`; then the TypeScript Claude Agent SDK CLI with `GenerateJWT`.*
