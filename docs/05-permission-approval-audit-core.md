# 05 — Permission, Approval & Audit Core Logic

> **This is the actual point of the assignment.** Everything else in this repo — schema,
> auth, routes, CLI — exists to let this logic run on every single external-service call.
> Requires `02-data-model.md` (schema) and ideally `03-catalog-and-seed.md` (so there's real
> data to test against) and `04-auth-and-middleware.md` (so `req.agent` is populated). Feeds
> directly into `06-rest-api-routes.md`, which is a thin wrapper around the functions below.

## Shared conventions (restated here so this doc stands alone)

- All functions below live in `backend/src/services/permissions.ts` and import `prisma` from
  `../lib/prisma` and the Zod schemas from `../catalog/items`.
- "Executing" an action means real reads/writes against the `items` table — not a call to a
  live external API (per `../DECISIONS.md`, "Execution model").
- The audit log is append-only: **there is no update path anywhere in this file.** Every
  outcome, including the eventual resolution of an approval ticket, is a *new* `INSERT`.

## The four shared functions

### `resolveEffectivePermission`

```typescript
async function resolveEffectivePermission(agentId: string, actionId: string): Promise<PermissionValue> {
  const override = await prisma.permissionOverride.findUnique({
    where: { agentId_actionId: { agentId, actionId } },
  });
  if (override) return override.permission;

  const action = await prisma.action.findUniqueOrThrow({ where: { id: actionId } });
  return action.defaultPermission;
}
```

This is the entire "is there an override row for this (agent, action)? If yes, use it; if no,
fall back to the action's default" rule from the brief, in one function. Nothing else in the
codebase should re-implement this lookup — every place that needs an effective permission
(the `call/` handler below, and the `actions/` listing route in `06`) calls this.

### `executeAction`

```typescript
type ExecutionResult = Record<string, unknown>;

async function executeAction(actionSlug: string, params: any): Promise<ExecutionResult> {
  switch (actionSlug) {
    case "read_item": {
      const item = await prisma.item.findUnique({ where: { id: params.id } });
      return { found: !!item, item: item ?? null };
    }
    case "create_item": {
      const item = await prisma.item.create({ data: { name: params.name, content: params.content } });
      return { item };
    }
    case "update_item": {
      const existing = await prisma.item.findUnique({ where: { id: params.id } });
      if (!existing) return { found: false, item: null };
      const item = await prisma.item.update({
        where: { id: params.id },
        data: { ...(params.name !== undefined && { name: params.name }), ...(params.content !== undefined && { content: params.content }) },
      });
      return { found: true, item };
    }
    case "delete_item": {
      const existing = await prisma.item.findUnique({ where: { id: params.id } });
      if (!existing) return { found: false };
      await prisma.item.delete({ where: { id: params.id } });
      return { found: true };
    }
    default:
      throw new Error(`No executor registered for action "${actionSlug}"`);
  }
}
```

**Business-level "not found" (e.g. `read_item` on a missing id) is not an error** — it's
opaque action output. The `call/` route still responds `200 {"status":"executed", "result":
{"found":false,"item":null}}`. Only an *unexpected* thrown exception should produce a `500`
and skip writing an `executed` audit row, since nothing actually executed in that case.

### `writeAuditRow`

```typescript
interface AuditRowInput {
  agentId: string;
  agentName: string;
  toolkitSlug: string;
  actionSlug: string;
  params: unknown;
  outcome: "executed" | "denied" | "pending_approval" | "rejected" | "expired";
  ticketId?: string | null;
  message?: string | null;
}

async function writeAuditRow(input: AuditRowInput) {
  return prisma.auditLog.create({
    data: {
      agentId: input.agentId,
      agentName: input.agentName,
      toolkitSlug: input.toolkitSlug,
      actionSlug: input.actionSlug,
      params: input.params as any,
      outcome: input.outcome,
      ticketId: input.ticketId ?? null,
      message: input.message ?? null,
    },
  });
}
```

Never call `prisma.auditLog.update(...)` or `.delete(...)` anywhere in the codebase — if you
find yourself wanting to, the fix is always "write a new row instead."

### `resolveExpiryIfNeeded`

Shared by both `GET status/` and `PATCH resolve/` in `06`, so the "flip a stale ticket to
expired and log it" behavior can't drift between the two call sites.

```typescript
async function resolveExpiryIfNeeded(ticket: ApprovalTicket & { action: Action; agent: Agent }) {
  if (ticket.status !== "pending" || new Date() <= ticket.expiresAt) {
    return ticket; // idempotent: once status isn't "pending" this never re-fires
  }

  const [updated] = await prisma.$transaction([
    prisma.approvalTicket.update({ where: { id: ticket.id }, data: { status: "expired" } }),
    prisma.auditLog.create({
      data: {
        agentId: ticket.agentId,
        agentName: ticket.agent.name,
        toolkitSlug: ticket.action.toolkitId, // see note below — resolve to slug via the loaded toolkit relation, not the id
        actionSlug: ticket.action.slug,
        params: ticket.params as any,
        outcome: "expired",
        ticketId: ticket.id,
        message: "Ticket expired before resolution.",
      },
    }),
  ]);
  return { ...ticket, status: "expired" as const };
}
```

> Implementation note: `ticket.action.toolkitId` above is the toolkit's *id*, not its *slug* —
> when wiring this up in `06`, make sure the Prisma query that loads `ticket` includes
> `action: { include: { toolkit: true } }` and use `ticket.action.toolkit.slug` for
> `toolkitSlug`, not `ticket.action.toolkitId`. Called out explicitly here because it's an easy
> off-by-one-relation mistake.

## `POST .../call/` — full flow

This is what `06-rest-api-routes.md`'s `call/` route handler does, end to end:

```
1. toolkit = prisma.toolkit.findUnique({ slug: params.toolkit })      → 404 toolkit_not_found if missing
2. action  = prisma.action.findUnique({ toolkitId_slug: {...} })       → 404 action_not_found if missing
3. schema  = itemsActionSchemas[action.slug].input                     (from 03-catalog-and-seed.md)
4. parsed  = schema.safeParse(req.body.params ?? {})
   → if !parsed.success:
       writeAuditRow({ agentId: req.agent.id, agentName: req.agent.name, toolkitSlug: toolkit.slug,
                        actionSlug: action.slug, params: req.body.params ?? {}, outcome: "invalid_params" })
       → 400 {"status":"invalid_params","errors": parsed.error.issues}
     (BEFORE the permission check — a malformed request is a 400 regardless of what's allowed,
      but it's still an "attempt" and gets its own audit row, same as every other outcome)
5. permission = resolveEffectivePermission(req.agent.id, action.id)
6. switch (permission):

   "always_deny":
       writeAuditRow({ agentId: req.agent.id, agentName: req.agent.name, toolkitSlug: toolkit.slug,
                        actionSlug: action.slug, params: parsed.data, outcome: "denied" })
       → 403 {"status":"denied","message":"This action is not permitted for this agent."}

   "always_allow":
       result = await executeAction(action.slug, parsed.data)
       writeAuditRow({ ..., outcome: "executed" })
       → 200 {"status":"executed","result":result}

   "requires_approval":
       ticket = prisma.approvalTicket.create({
         data: { agentId: req.agent.id, actionId: action.id, params: parsed.data,
                  status: "pending", expiresAt: new Date(Date.now() + 24*60*60*1000) }
       })
       writeAuditRow({ ..., outcome: "pending_approval", ticketId: ticket.id })
       → 202 {"status":"pending_approval","ticket_id":ticket.id,"message":"Awaiting human approval."}
```

Every branch writes exactly one audit row, unconditionally — "successful, denied, or pending"
per the brief, all three land here.

## `GET .../status/` — full flow

```
1. ticket = prisma.approvalTicket.findUnique({ id }, { include: { action: { include: { toolkit: true } }, agent: true } })
   → 404 ticket_not_found if missing
2. if ticket.agentId !== req.agent.id → 403 (agents may only poll their own tickets)
3. ticket = await resolveExpiryIfNeeded(ticket)
4. switch (ticket.status):
     "pending"  → 200 {"status":"pending"}
     "approved" → 200 {"status":"approved","result": ticket.result}
     "rejected" → 200 {"status":"rejected","reason": ticket.rejectionReason}
     "expired"  → 200 {"status":"expired"}
```

No audit row is written here — polling is a read, not an attempt. Audit rows only come from
`call/` (the initial attempt) and `resolve/`/expiry (the final outcome).

## `PATCH .../resolve/` — full flow

**Guarded by `requireAdminBasicAuth` (from `04-auth-and-middleware.md`), not JWT.**

```
1. ticket = prisma.approvalTicket.findUnique({ id }, { include: { action: { include: { toolkit: true } }, agent: true } })
   → 404 ticket_not_found if missing
2. ticket = await resolveExpiryIfNeeded(ticket)
3. if ticket.status !== "pending":
     → 409 {"status": ticket.status, "message": `Ticket already ${ticket.status}; cannot resolve again.`}
     (prevents a double-click or duplicate curl from double-executing a mutating action —
      not explicitly required by the brief, but a direct consequence of "the layer must be
      the only thing standing between the agent and the real world": a resolve/ call that
      re-executes on a second call would silently violate that.)
4. body = ResolveDecisionSchema.safeParse(req.body)   // zod: { decision: "approved" | "rejected", reason: z.string().optional() }
   → 400 if invalid
5. if body.data.decision === "approved":
       result = await executeAction(ticket.action.slug, ticket.params)
       await prisma.$transaction([
         prisma.approvalTicket.update({ where: { id: ticket.id },
                                          data: { status: "approved", result, resolvedAt: new Date() } }),
         prisma.auditLog.create({ data: { agentId: ticket.agentId, agentName: ticket.agent.name,
                                            toolkitSlug: ticket.action.toolkit.slug, actionSlug: ticket.action.slug,
                                            params: ticket.params, outcome: "executed",
                                            ticketId: ticket.id, message: "Approved and executed." } }),
       ])
       → 200 {"status":"approved","result":result}
   else:
       await prisma.$transaction([
         prisma.approvalTicket.update({ where: { id: ticket.id },
                                          data: { status: "rejected", rejectionReason: body.data.reason ?? null, resolvedAt: new Date() } }),
         prisma.auditLog.create({ data: { agentId: ticket.agentId, agentName: ticket.agent.name,
                                            toolkitSlug: ticket.action.toolkit.slug, actionSlug: ticket.action.slug,
                                            params: ticket.params, outcome: "rejected",
                                            ticketId: ticket.id, message: body.data.reason ?? null } }),
       ])
       → 200 {"status":"rejected","reason": body.data.reason ?? null}
```

## The lifecycle fact that matters most for the demo

**One full approval flow produces exactly two audit rows, never one edited row:**

1. At `call/` time → one row, `outcome: "pending_approval"`.
2. At `resolve/` time (or lazy-expiry time) → a **second** row, same `ticket_id`, with
   `outcome: "executed"` / `"rejected"` / `"expired"`.

This is the direct, deliberate consequence of the audit log being append-only with no update
path. When recording the demo (`08-demo-and-verification.md`), point this out explicitly in
Prisma Studio — two rows sharing a `ticket_id`, never a single row whose `outcome` changed.

## Definition of done

- [ ] Calling `always_allow` `read_item` on the seeded sample item returns `200` and produces
      exactly one `audit_log` row (`outcome: "executed"`).
- [ ] Calling `requires_approval` `create_item` returns `202` + `ticket_id`, produces one
      `pending_approval` audit row and one `pending` row in `approval_tickets`.
- [ ] Resolving that ticket as `approved` actually creates a new `Item` row, flips the ticket to
      `approved` with a populated `result`, and adds a second audit row with the same
      `ticket_id` and `outcome: "executed"`.
- [ ] Calling `always_deny` `delete_item` returns `403` immediately (no `Item` row touched) and
      produces one `denied` audit row.
- [ ] Manually backdating a ticket's `expiresAt` (via Prisma Studio) to the past, then hitting
      `GET status/`, flips it to `expired` and adds the corresponding audit row exactly once —
      polling it again afterward does not add a second `expired` row.
