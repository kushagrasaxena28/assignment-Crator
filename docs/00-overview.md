# 00 — Overview & Reading Guide

> Read this first. It orients you (or a fresh coding subagent) to the whole project before
> touching any of the other docs in this folder.

## What we're building

Two pieces, talking to each other only over HTTP:

1. **`backend/`** — a permissions-and-audit layer, built with **Bun + Express + Prisma
   (SQLite) + Zod + jsonwebtoken**. It maintains a catalog of toolkits/actions, enforces a
   per-agent permission policy (`always_allow` / `requires_approval` / `always_deny`) on every
   call, writes an append-only audit log of every attempt, and runs a human-approval queue for
   sensitive actions.
2. **`agent-cli/`** — a TypeScript **Claude Agent SDK** CLI app that plays the role of "the
   agent." It has exactly one custom tool, `GenerateJWT`, plus the SDK's built-in `Read` /
   `Write` / `Edit` / `Bash`. Every interaction with the backend — after obtaining a token —
   happens via `Bash` + `curl`, never via a direct tool call to the external service.

**Why not Python/Django**, as the original brief specifies: see
[`../DECISIONS.md`](../DECISIONS.md), section "Stack deviation." Short version: it's a
deliberate, informed choice, called out explicitly so it reads as a decision rather than a
missed requirement. `DECISIONS.md` is the source of truth for *why* every non-obvious choice
in these docs was made — read it whenever a doc here says "per DECISIONS.md."

## Repo layout (target state)

```
HAR-Assignment/
├── crator-backend-internship-assignment.pdf   (original brief — already exists)
├── DECISIONS.md                                (design decisions — already exists)
├── docs/                                       (this folder — implementation plan)
│   ├── 00-overview.md
│   ├── 01-scaffolding-and-setup.md
│   ├── 02-data-model.md
│   ├── 03-catalog-and-seed.md
│   ├── 04-auth-and-middleware.md
│   ├── 05-permission-approval-audit-core.md
│   ├── 06-rest-api-routes.md
│   ├── 07-cli-agent.md
│   └── 08-demo-and-verification.md
├── backend/                                    (built following docs 01–06)
│   ├── prisma/
│   │   ├── schema.prisma
│   │   └── seed.ts
│   └── src/
│       ├── index.ts
│       ├── lib/
│       ├── catalog/
│       ├── middleware/
│       ├── services/
│       └── routes/
├── agent-cli/                                  (built following doc 07)
│   └── src/
│       ├── index.ts
│       └── tools/generateJwt.ts
└── README.md                                   (written last, after everything works)
```

## The 9 docs, in one line each

| Doc | One-line purpose |
|---|---|
| `01-scaffolding-and-setup.md` | Stand up empty `backend/` and `agent-cli/` projects that run. |
| `02-data-model.md` | The full `schema.prisma` — every table this system needs. |
| `03-catalog-and-seed.md` | Define the `items` toolkit's 4 actions and seed the DB with them. |
| `04-auth-and-middleware.md` | Token issuance + JWT verification + admin Basic-auth. |
| `05-permission-approval-audit-core.md` | **The actual point of the assignment** — permission resolution, execution, audit logging, approval lifecycle. |
| `06-rest-api-routes.md` | Wire docs 04+05 into the full Express REST surface. |
| `07-cli-agent.md` | The `GenerateJWT` tool + system prompt + polling loop for the agent. |
| `08-demo-and-verification.md` | Run the whole thing end to end and confirm it works. |

## How to read / build these, in order

1. **`01` → `02` → `03` → `04` → `05` → `06`, strictly in order, once each.** This is a real
   dependency chain, not just a suggested order: `03` needs `02`'s tables to seed;
   `04` and `05` both need `02`'s schema to exist; `06` needs `04` and `05` already built,
   since routes are thin wrappers around the auth middleware and the core service functions.
   Do not skip ahead — each doc assumes everything before it in this list is done and running.
2. **`07` (the CLI)** can be *written* any time after `02` exists, since it only needs to know
   the REST *contract* (defined in `06`) to be coded against — but it can't be *tested* until
   the backend from `01`–`06` is actually running.
3. **`08`** is last. It's the payoff: a full recorded run through allow → approval → deny →
   audit, which is the assignment's primary deliverable.

## Definition of done

Cross-check against the brief's own Evaluation and Deliverables sections:

- [ ] `backend/` runs (`bun run dev`) and serves every endpoint in `06-rest-api-routes.md`.
- [ ] `agent-cli/` runs, calls `GenerateJWT` first, then only ever touches the backend via
      `Bash` + `curl`.
- [ ] One live run demonstrates all three permission branches: an `always_allow` action
      executing immediately, a `requires_approval` action going through the full
      ticket → poll → `resolve/` → poll-picks-up-result cycle, and an `always_deny` action
      getting a flat `403`.
- [ ] Every one of those attempts has a corresponding row in `audit_log`, visible via
      `prisma studio` or `GET /api/external-services/audit/`.
- [ ] `DECISIONS.md` stands in for the brief's "data model and design decisions" and
      "tradeoffs and limitations" deliverables — nothing else needs to be written for those.
- [ ] Video walkthrough recorded per `08-demo-and-verification.md`, explicitly naming the
      Python→TypeScript stack deviation up front (per `DECISIONS.md`) so it reads as a
      considered choice on camera, not something discovered by the reviewer.
