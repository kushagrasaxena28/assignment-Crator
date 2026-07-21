# 06 — REST API Routes

> Goal: wire everything from `04-auth-and-middleware.md` and `05-permission-approval-audit-core.md`
> into the actual Express routes and mount them in `src/index.ts`. Requires both of those docs
> already implemented, plus `03-catalog-and-seed.md` for real data to test against.

## Shared conventions (restated here so this doc stands alone)

- Base URL: `http://localhost:8000`.
- Agent-facing routes: `Authorization: Bearer <jwt>` → `401` if missing/invalid (via
  `requireAgentJwt` from `04`).
- `resolve/` only: `Authorization: Basic base64(user:pass)` → `401` if missing/invalid (via
  `requireAdminBasicAuth` from `04`).
- Generic error envelope where no specific shape is dictated:
  `{"error": "<snake_case_code>", "message": "<human-readable>"}`.
- All routes below are mounted under `/api/external-services`, except token issuance
  (`/api/auth/token/`, already built in `04`).

## Full endpoint table

| Method & Path | Auth | Request body | Success | Errors |
|---|---|---|---|---|
| `POST /api/auth/token/` | none | `{"agent_id"}` | see `04-auth-and-middleware.md` | see `04` |
| `GET /toolkits/` | JWT | — | `200 {"toolkits":[{"slug","name","description"}]}` | `401` |
| `GET /toolkits/:toolkit/actions/` | JWT | — | `200 {"toolkit","actions":[{"slug","name","description","permission"}]}` — `permission` is the **calling agent's effective** value (via `resolveEffectivePermission`), not the raw default | `401`, `404` |
| `GET /toolkits/:toolkit/actions/:action/schema/` | JWT | — | `200 {"toolkit","action","input_schema","output_schema"}` | `401`, `404` |
| `POST /toolkits/:toolkit/actions/:action/call/` | JWT | `{"params":{...}}` | `200`/`202` — see `05` | `400`, `401`, `403`, `404` — see `05` |
| `GET /approvals/:ticketId/status/` | JWT (must own the ticket) | — | `200` — see `05` | `401`, `403`, `404` |
| `PATCH /approvals/:ticketId/resolve/` | Admin Basic | `{"decision","reason"?}` | `200` — see `05` | `400`, `401`, `404`, `409` |
| `GET /agents/:agentId/permissions/` | JWT | — | `200 {"agent_id","overrides":[{"action","permission"}]}` | `401`, `404` |
| `PUT /agents/:agentId/permissions/` | JWT | `{"overrides":[{"action","permission"}]}` (full replace) | `200` echoes resulting `overrides` | `401`, `404`, `400` |
| `GET /audit/?agent_id=&toolkit=&outcome=` | JWT | — | `200 {"logs":[...]}`, newest first | `401` |

Two documented interpretations worth calling out (neither is spelled out verbatim in the
brief, both are direct, defensible readings of it — see `../DECISIONS.md` for the reasoning
style these follow):

1. **`actions/` listing shows effective, not default, permission.** Otherwise the endpoint
   wouldn't reflect an override and would mislead the calling agent about what will actually
   happen if it calls the action.
2. **`resolve/` on a non-`pending` ticket returns `409`, never re-executes.** Prevents a
   duplicate approval from double-running a mutating action.
3. **Permission-override endpoints require *a* valid JWT, not specifically the target agent's
   own JWT.** The brief states "all require a JWT except `resolve/`," full stop — it doesn't
   scope these two to self-service. Implemented literally as written.

## Implementation

Create `backend/src/routes/externalServices.ts`:

```typescript
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAgentJwt, type AuthedRequest } from "../middleware/auth";
import { requireAdminBasicAuth } from "../middleware/adminAuth";
import { itemsActionSchemas } from "../catalog/items";
import {
  resolveEffectivePermission,
  executeAction,
  writeAuditRow,
  resolveExpiryIfNeeded,
} from "../services/permissions";

const router = Router();

// GET /toolkits/
router.get("/toolkits", requireAgentJwt, async (_req, res) => {
  const toolkits = await prisma.toolkit.findMany();
  res.json({ toolkits: toolkits.map((t) => ({ slug: t.slug, name: t.name, description: t.description })) });
});

// GET /toolkits/:toolkit/actions/
router.get("/toolkits/:toolkit/actions", requireAgentJwt, async (req: AuthedRequest, res) => {
  const toolkit = await prisma.toolkit.findUnique({ where: { slug: req.params.toolkit } });
  if (!toolkit) return res.status(404).json({ error: "toolkit_not_found", message: "No such toolkit." });

  const actions = await prisma.action.findMany({ where: { toolkitId: toolkit.id } });
  const withPermissions = await Promise.all(
    actions.map(async (a) => ({
      slug: a.slug,
      name: a.name,
      description: a.description,
      permission: await resolveEffectivePermission(req.agent!.id, a.id),
    }))
  );
  res.json({ toolkit: toolkit.slug, actions: withPermissions });
});

// GET /toolkits/:toolkit/actions/:action/schema/
router.get("/toolkits/:toolkit/actions/:action/schema", requireAgentJwt, async (req, res) => {
  const toolkit = await prisma.toolkit.findUnique({ where: { slug: req.params.toolkit } });
  if (!toolkit) return res.status(404).json({ error: "toolkit_not_found", message: "No such toolkit." });

  const action = await prisma.action.findUnique({
    where: { toolkitId_slug: { toolkitId: toolkit.id, slug: req.params.action } },
  });
  if (!action) return res.status(404).json({ error: "action_not_found", message: "No such action." });

  res.json({
    toolkit: toolkit.slug,
    action: action.slug,
    input_schema: action.inputSchema,
    output_schema: action.outputSchema,
  });
});

// POST /toolkits/:toolkit/actions/:action/call/
router.post("/toolkits/:toolkit/actions/:action/call", requireAgentJwt, async (req: AuthedRequest, res) => {
  const toolkit = await prisma.toolkit.findUnique({ where: { slug: req.params.toolkit } });
  if (!toolkit) return res.status(404).json({ error: "toolkit_not_found", message: "No such toolkit." });

  const action = await prisma.action.findUnique({
    where: { toolkitId_slug: { toolkitId: toolkit.id, slug: req.params.action } },
  });
  if (!action) return res.status(404).json({ error: "action_not_found", message: "No such action." });

  // Logged too, not just returned — "every attempt, regardless of outcome" is read to cover
  // malformed requests as well, so this still leaves an audit trace.
  const zodSchema = itemsActionSchemas[action.slug as keyof typeof itemsActionSchemas]?.input;
  const parsed = zodSchema?.safeParse(req.body?.params ?? {});
  if (!parsed || !parsed.success) {
    await writeAuditRow({
      agentId: req.agent!.id,
      agentName: req.agent!.name,
      toolkitSlug: toolkit.slug,
      actionSlug: action.slug,
      params: req.body?.params ?? {},
      outcome: "invalid_params",
    });
    return res.status(400).json({ status: "invalid_params", errors: parsed?.error.issues ?? ["unknown action"] });
  }

  const agent = req.agent!;
  const permission = await resolveEffectivePermission(agent.id, action.id);
  const auditBase = { agentId: agent.id, agentName: agent.name, toolkitSlug: toolkit.slug, actionSlug: action.slug, params: parsed.data };

  if (permission === "always_deny") {
    await writeAuditRow({ ...auditBase, outcome: "denied" });
    return res.status(403).json({ status: "denied", message: "This action is not permitted for this agent." });
  }

  if (permission === "always_allow") {
    const result = await executeAction(action.slug, parsed.data);
    await writeAuditRow({ ...auditBase, outcome: "executed" });
    return res.status(200).json({ status: "executed", result });
  }

  // requires_approval
  const ticket = await prisma.approvalTicket.create({
    data: { agentId: agent.id, actionId: action.id, params: parsed.data as any, status: "pending", expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
  });
  await writeAuditRow({ ...auditBase, outcome: "pending_approval", ticketId: ticket.id });
  return res.status(202).json({ status: "pending_approval", ticket_id: ticket.id, message: "Awaiting human approval." });
});

// GET /approvals/:ticketId/status/
router.get("/approvals/:ticketId/status", requireAgentJwt, async (req: AuthedRequest, res) => {
  const ticket = await prisma.approvalTicket.findUnique({
    where: { id: req.params.ticketId },
    include: { action: { include: { toolkit: true } }, agent: true },
  });
  if (!ticket) return res.status(404).json({ error: "ticket_not_found", message: "No such ticket." });
  if (ticket.agentId !== req.agent!.id) return res.status(403).json({ error: "not_your_ticket", message: "This ticket belongs to a different agent." });

  const resolved = await resolveExpiryIfNeeded(ticket);
  switch (resolved.status) {
    case "pending": return res.json({ status: "pending" });
    case "approved": return res.json({ status: "approved", result: resolved.result });
    case "rejected": return res.json({ status: "rejected", reason: resolved.rejectionReason });
    case "expired": return res.json({ status: "expired" });
  }
});

// PATCH /approvals/:ticketId/resolve/  (admin, not JWT)
const ResolveDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().optional(),
});

router.patch("/approvals/:ticketId/resolve", requireAdminBasicAuth, async (req, res) => {
  const ticket = await prisma.approvalTicket.findUnique({
    where: { id: req.params.ticketId },
    include: { action: { include: { toolkit: true } }, agent: true },
  });
  if (!ticket) return res.status(404).json({ error: "ticket_not_found", message: "No such ticket." });

  const checked = await resolveExpiryIfNeeded(ticket);
  if (checked.status !== "pending") {
    return res.status(409).json({ status: checked.status, message: `Ticket already ${checked.status}; cannot resolve again.` });
  }

  const body = ResolveDecisionSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_body", message: "decision must be 'approved' or 'rejected'." });

  const auditBase = {
    agentId: ticket.agentId,
    agentName: ticket.agent.name,
    toolkitSlug: ticket.action.toolkit.slug,
    actionSlug: ticket.action.slug,
    params: ticket.params,
    ticketId: ticket.id,
  };

  if (body.data.decision === "approved") {
    const result = await executeAction(ticket.action.slug, ticket.params);
    await prisma.$transaction([
      prisma.approvalTicket.update({ where: { id: ticket.id }, data: { status: "approved", result: result as any, resolvedAt: new Date() } }),
      prisma.auditLog.create({ data: { ...auditBase, outcome: "executed", message: "Approved and executed." } }),
    ]);
    return res.json({ status: "approved", result });
  } else {
    await prisma.$transaction([
      prisma.approvalTicket.update({ where: { id: ticket.id }, data: { status: "rejected", rejectionReason: body.data.reason ?? null, resolvedAt: new Date() } }),
      prisma.auditLog.create({ data: { ...auditBase, outcome: "rejected", message: body.data.reason ?? null } }),
    ]);
    return res.json({ status: "rejected", reason: body.data.reason ?? null });
  }
});

// GET/PUT /agents/:agentId/permissions/
router.get("/agents/:agentId/permissions", requireAgentJwt, async (req, res) => {
  const agent = await prisma.agent.findUnique({ where: { id: req.params.agentId } });
  if (!agent) return res.status(404).json({ error: "agent_not_found", message: "No such agent." });

  const overrides = await prisma.permissionOverride.findMany({ where: { agentId: agent.id }, include: { action: true } });
  res.json({ agent_id: agent.id, overrides: overrides.map((o) => ({ action: o.action.slug, permission: o.permission })) });
});

const OverridesBodySchema = z.object({
  overrides: z.array(z.object({ action: z.string(), permission: z.enum(["always_allow", "requires_approval", "always_deny"]) })),
});

router.put("/agents/:agentId/permissions", requireAgentJwt, async (req, res) => {
  const agent = await prisma.agent.findUnique({ where: { id: req.params.agentId } });
  if (!agent) return res.status(404).json({ error: "agent_not_found", message: "No such agent." });

  const body = OverridesBodySchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_body", message: "overrides must be an array of {action, permission}." });

  // Resolve action slugs to ids up front so a bad slug 400s before any writes happen.
  const actionRows = await prisma.action.findMany({ where: { slug: { in: body.data.overrides.map((o) => o.action) } } });
  const actionIdBySlug = new Map(actionRows.map((a) => [a.slug, a.id]));
  const unknown = body.data.overrides.filter((o) => !actionIdBySlug.has(o.action));
  if (unknown.length > 0) {
    return res.status(400).json({ error: "unknown_action", message: `Unknown action slug(s): ${unknown.map((o) => o.action).join(", ")}` });
  }

  await prisma.$transaction([
    prisma.permissionOverride.deleteMany({ where: { agentId: agent.id } }),
    ...body.data.overrides.map((o) =>
      prisma.permissionOverride.create({ data: { agentId: agent.id, actionId: actionIdBySlug.get(o.action)!, permission: o.permission } })
    ),
  ]);

  res.json({ agent_id: agent.id, overrides: body.data.overrides });
});

// GET /audit/
router.get("/audit", requireAgentJwt, async (req, res) => {
  const { agent_id, toolkit, outcome } = req.query;
  const logs = await prisma.auditLog.findMany({
    where: {
      ...(agent_id && { agentId: String(agent_id) }),
      ...(toolkit && { toolkitSlug: String(toolkit) }),
      ...(outcome && { outcome: String(outcome) as any }),
    },
    orderBy: { createdAt: "desc" },
  });
  res.json({
    logs: logs.map((l) => ({
      id: l.id, agent_id: l.agentId, agent_name: l.agentName, toolkit: l.toolkitSlug, action: l.actionSlug,
      params: l.params, outcome: l.outcome, ticket_id: l.ticketId, message: l.message, created_at: l.createdAt,
    })),
  });
});

export default router;
```

## Mounting everything

Update `backend/src/index.ts`:

```typescript
import express from "express";
import authRouter from "./routes/auth";
import externalServicesRouter from "./routes/externalServices";

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.use("/api/auth", authRouter);
app.use("/api/external-services", externalServicesRouter);

const port = Number(process.env.PORT ?? 8000);
app.listen(port, () => console.log(`backend listening on :${port}`));
```

## Definition of done

- [ ] Every row in the endpoint table above responds with the documented status code and
      shape when exercised with `curl` (use the seeded agent from `03` for a valid JWT).
- [ ] `GET /toolkits/items/actions/` shows `read_item: always_allow`, `create_item` and
      `update_item: requires_approval`, `delete_item: always_deny` — matching the seed data.
- [ ] `PUT /agents/<id>/permissions/` with `{"overrides":[{"action":"delete_item","permission":"always_allow"}]}`
      followed by `GET /toolkits/items/actions/` shows `delete_item` now as `always_allow` —
      confirms the override takes precedence over the default.
- [ ] Calling `resolve/` twice on the same ticket returns `200` then `409` on the second call.
