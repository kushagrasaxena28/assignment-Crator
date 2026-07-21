# 02 — Data Model

> Goal: the complete `backend/prisma/schema.prisma`. Every other backend doc (`03`–`06`)
> depends on the exact model/field names defined here. Requires `01-scaffolding-and-setup.md`
> to already be done (so `backend/prisma/schema.prisma` exists with its `generator`/`datasource`
> block).

## Why these tables

The brief's "Database Schema" section requires: `Agent`, `Toolkit`, `Action`,
`PermissionOverride`, `ApprovalTicket`, `AuditLog`. We add one more, `Item`, which is *not*
in the brief — it's the actual backing data the `items` toolkit's four actions operate on
(per `../DECISIONS.md`, "Execution model": actions really mutate this table rather than
calling a live external API).

## Full schema

Replace the body of `backend/prisma/schema.prisma` (keep the `generator`/`datasource` block
`prisma init` already created) with:

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}

enum PermissionValue {
  always_allow
  requires_approval
  always_deny
}

enum TicketStatus {
  pending
  approved
  rejected
  expired
}

enum AuditOutcome {
  executed
  denied
  pending_approval
  rejected
  expired
  invalid_params
}

model Agent {
  id        String   @id @default(uuid())
  name      String
  isActive  Boolean  @default(true) @map("is_active")
  createdAt DateTime @default(now()) @map("created_at")

  permissionOverrides PermissionOverride[]
  approvalTickets     ApprovalTicket[]
  // Deliberately NO relation to AuditLog — see the AuditLog model below.

  @@map("agents")
}

model Toolkit {
  id          String   @id @default(uuid())
  slug        String   @unique
  name        String
  description String
  createdAt   DateTime @default(now()) @map("created_at")

  actions Action[]

  @@map("toolkits")
}

model Action {
  id                String          @id @default(uuid())
  toolkitId         String          @map("toolkit_id")
  slug              String
  name              String
  description       String
  inputSchema       Json            @map("input_schema")
  outputSchema      Json            @map("output_schema")
  defaultPermission PermissionValue @map("default_permission")
  createdAt         DateTime        @default(now()) @map("created_at")

  toolkit             Toolkit               @relation(fields: [toolkitId], references: [id], onDelete: Cascade)
  permissionOverrides PermissionOverride[]
  approvalTickets     ApprovalTicket[]

  @@unique([toolkitId, slug])
  @@map("actions")
}

// Sparse: one row ONLY when an agent's effective permission for an action differs
// from Action.defaultPermission. Never pre-populate a row for every (agent, action) pair.
model PermissionOverride {
  id         String          @id @default(uuid())
  agentId    String          @map("agent_id")
  actionId   String          @map("action_id")
  permission PermissionValue
  createdAt  DateTime        @default(now()) @map("created_at")
  updatedAt  DateTime        @updatedAt @map("updated_at")

  agent  Agent  @relation(fields: [agentId], references: [id], onDelete: Cascade)
  action Action @relation(fields: [actionId], references: [id], onDelete: Cascade)

  @@unique([agentId, actionId])
  @@map("permission_overrides")
}

model ApprovalTicket {
  id              String       @id @default(uuid())
  agentId         String       @map("agent_id")
  actionId        String       @map("action_id")
  params          Json
  status          TicketStatus @default(pending)
  result          Json?
  rejectionReason String?      @map("rejection_reason")
  createdAt       DateTime     @default(now()) @map("created_at")
  expiresAt       DateTime     @map("expires_at")
  resolvedAt      DateTime?    @map("resolved_at")

  agent  Agent  @relation(fields: [agentId], references: [id], onDelete: Cascade)
  action Action @relation(fields: [actionId], references: [id], onDelete: Cascade)

  @@map("approval_tickets")
}

// Append-only, immutable, and deliberately NOT linked to Agent by foreign key.
// agentId/agentName are a point-in-time snapshot captured at write time, so a row here
// survives forever regardless of what later happens to the agents table (deletion included).
// See ../DECISIONS.md, "Audit log: append-only + survives agent deletion."
model AuditLog {
  id          String       @id @default(uuid())
  agentId     String       @map("agent_id")
  agentName   String       @map("agent_name")
  toolkitSlug String       @map("toolkit_slug")
  actionSlug  String       @map("action_slug")
  params      Json
  outcome     AuditOutcome
  ticketId    String?      @map("ticket_id")
  message     String?
  createdAt   DateTime     @default(now()) @map("created_at")

  @@map("audit_log")
  @@index([agentId])
  @@index([toolkitSlug])
  @@index([outcome])
}

// The items toolkit's real backing data — what read_item/create_item/update_item/
// delete_item actually operate on. See 03-catalog-and-seed.md.
model Item {
  id        String   @id @default(uuid())
  name      String
  content   String
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  @@map("items")
}
```

## Notes to carry forward (don't silently drop these when implementing)

- **Every model except `AuditLog` uses a real foreign key with `onDelete: Cascade`.** Deleting
  an `Agent` cascades its `PermissionOverride` and `ApprovalTicket` rows — the brief only
  requires audit-log rows to survive agent deletion, not these. `AuditLog` is the one
  deliberate exception, and it has no FK at all (see comment in the schema above).
- **`Action.slug` is unique per toolkit** (`@@unique([toolkitId, slug])`), not globally — this
  matches the brief's URL shape `/toolkits/<toolkit>/actions/<action>/`, even though the demo
  only ever registers one toolkit.
- **`PermissionOverride` is keyed on `(agentId, actionId)`** via `@@unique`. This is what makes
  the "is there an override for this (agent, action)?" lookup in `05-permission-approval-audit-core.md`
  a single `prisma.permissionOverride.findUnique()` call using the generated compound key
  `agentId_actionId`.
- `ApprovalTicket.expiresAt` is set explicitly at insert time (`createdAt + 24h`) by
  application code — Prisma has no "relative default" feature, so this is computed in the
  route handler, not the schema.

## Applying it

```bash
cd backend
bunx prisma migrate dev --name init
```

This generates the SQLite migration, creates `dev.db`, and regenerates the Prisma Client
(`@prisma/client`) with types for every model above.

## Definition of done

- [ ] `bunx prisma migrate dev --name init` runs clean, no errors.
- [ ] `bunx prisma studio` opens and shows all six empty tables:
      `agents`, `toolkits`, `actions`, `permission_overrides`, `approval_tickets`, `audit_log`,
      plus `items`.
- [ ] `import { PrismaClient } from "@prisma/client"` in `src/lib/prisma.ts` type-checks with
      no errors — confirms the client generated correctly.
