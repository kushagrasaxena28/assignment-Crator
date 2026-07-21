import { Prisma, type PermissionValue } from "@prisma/client";
import { prisma } from "../lib/prisma";

// A ticket loaded with everything the approval/expiry logic needs (action -> toolkit, agent).
export type FullTicket = Prisma.ApprovalTicketGetPayload<{
  include: { action: { include: { toolkit: true } }; agent: true };
}>;

// The entire "is there an override for this (agent, action)? if yes use it, else fall back to
// the action's default" rule, in one place. Every caller that needs an effective permission
// (the call/ handler and the actions/ listing) goes through this — the lookup is never
// re-implemented elsewhere.
export async function resolveEffectivePermission(agentId: string, actionId: string): Promise<PermissionValue> {
  const override = await prisma.permissionOverride.findUnique({
    where: { agentId_actionId: { agentId, actionId } },
  });
  if (override) return override.permission;

  const action = await prisma.action.findUniqueOrThrow({ where: { id: actionId } });
  return action.defaultPermission;
}

// "Executing" an action means real reads/writes against the local items table — not a call to
// a live external API (see DECISIONS.md, "Execution model"). Business-level "not found" is NOT
// an error: it is opaque action output, so the caller still responds 200 executed with
// { found: false }. Only an unexpected throw should bubble up to a 500.
export async function executeAction(actionSlug: string, params: any): Promise<Record<string, unknown>> {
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
        data: {
          ...(params.name !== undefined && { name: params.name }),
          ...(params.content !== undefined && { content: params.content }),
        },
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

export interface AuditRowInput {
  agentId: string;
  agentName: string;
  toolkitSlug: string;
  actionSlug: string;
  params: unknown;
  outcome: "executed" | "denied" | "pending_approval" | "rejected" | "expired" | "invalid_params";
  ticketId?: string | null;
  message?: string | null;
}

// The ONLY way rows enter the append-only audit log. There is deliberately no update or delete
// path anywhere in the codebase — every outcome, including a ticket's eventual resolution, is a
// fresh INSERT.
export async function writeAuditRow(input: AuditRowInput) {
  return prisma.auditLog.create({
    data: {
      agentId: input.agentId,
      agentName: input.agentName,
      toolkitSlug: input.toolkitSlug,
      actionSlug: input.actionSlug,
      params: input.params as Prisma.InputJsonValue,
      outcome: input.outcome,
      ticketId: input.ticketId ?? null,
      message: input.message ?? null,
    },
  });
}

// Shared by GET status/ and PATCH resolve/ so the "flip a stale pending ticket to expired and
// log it" behavior can't drift between the two call sites. Idempotent: once the ticket isn't
// pending, this is a no-op and never writes a second expired row.
export async function resolveExpiryIfNeeded(ticket: FullTicket): Promise<FullTicket> {
  if (ticket.status !== "pending" || new Date() <= ticket.expiresAt) {
    return ticket;
  }

  await prisma.$transaction([
    prisma.approvalTicket.update({ where: { id: ticket.id }, data: { status: "expired" } }),
    prisma.auditLog.create({
      data: {
        agentId: ticket.agentId,
        agentName: ticket.agent.name,
        toolkitSlug: ticket.action.toolkit.slug,
        actionSlug: ticket.action.slug,
        params: ticket.params as Prisma.InputJsonValue,
        outcome: "expired",
        ticketId: ticket.id,
        message: "Ticket expired before resolution.",
      },
    }),
  ]);

  return { ...ticket, status: "expired" };
}
