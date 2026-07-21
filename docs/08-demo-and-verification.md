# 08 — Demo & Verification

> Goal: run the whole system end to end and confirm every piece from `01`–`07` actually works
> together, then record the video deliverable. Requires everything else in this folder already
> built and working. This is the payoff step, not a build step.

## Pre-flight

```bash
# terminal 1 — backend
cd backend
bunx prisma migrate reset --force   # clean slate: wipes dev.db and re-runs migrations + seed
bun run dev                          # serves :8000

# terminal 2 — Prisma Studio (the Django-admin equivalent)
cd backend
bunx prisma studio                   # opens a browser tab; keep it visible during recording

# terminal 3 — will run the agent CLI, then curl for the human-reviewer step
```

Confirm before recording: `agents` has 1 row (`demo-agent`), `toolkits` has 1 row (`items`),
`actions` has 4 rows with the permissions from `03-catalog-and-seed.md`, `items` has 1 sample
row, and `approval_tickets`/`audit_log` are both empty.

## Live walkthrough (narrate each step on camera)

1. **Start the agent:**
   ```bash
   cd agent-cli
   bun src/index.ts
   ```
   Narrate: its first move is calling `GenerateJWT`, obtaining a token from
   `POST /api/auth/token/` — point out that the signing secret never left the backend.

2. **Discovery.** Agent runs `curl GET /toolkits/` then `curl GET /toolkits/items/actions/`.
   Point at the printed permissions: `read_item=always_allow`,
   `create_item`/`update_item=requires_approval`, `delete_item=always_deny`.

3. **Always-allow branch.** Agent calls `read_item` on the seeded sample item id
   (`10000000-0000-0000-0000-000000000001`). Backend returns `200 executed`. Switch to Prisma
   Studio, refresh `audit_log`, show the new row (`outcome=executed`).

4. **Requires-approval branch, part 1.** Agent calls `create_item`. Backend returns
   `202 pending_approval` + `ticket_id`. Show the new `pending` row in `approval_tickets` and
   the new `pending_approval` row in `audit_log` in Prisma Studio — two different tables, one
   event.

5. **Polling.** Agent runs the fixed 2s/30-attempt curl loop from `07-cli-agent.md`, printing
   `Attempt 1: {"status":"pending"}`, `Attempt 2: ...`, etc. Let a couple of attempts print on
   screen.

6. **Human resolves it.** In terminal 3, as the reviewer:
   ```bash
   curl -X PATCH http://localhost:8000/api/external-services/approvals/<ticket_id>/resolve/ \
     -u admin:<ADMIN_PASSWORD from backend/.env> \
     -H "Content-Type: application/json" \
     -d '{"decision":"approved"}'
   ```
   Narrate: this is the only endpoint in the whole system that doesn't use a JWT — it's the
   human's own Basic-auth-gated door.

7. **Requires-approval branch, part 2.** Back in terminal 2, the agent's next poll picks up
   `{"status":"approved","result":{...}}`, prints it, loop exits. Switch to Prisma Studio:
   `approval_tickets` row is now `status=approved` with a populated `result`; `audit_log` now
   has a **second** row sharing the same `ticket_id`, `outcome=executed`. Explicitly point out:
   two rows, not one edited row — the audit log never updates, only appends.

8. **Always-deny branch.** Agent calls `delete_item`. Backend returns `403 denied` — the sample
   item is untouched (still visible in the `items` table). Show the `denied` row in
   `audit_log`.

9. **Query endpoint.** From any terminal:
   ```bash
   curl -H "Authorization: Bearer $TOKEN" \
     "http://localhost:8000/api/external-services/audit/?outcome=denied"
   ```
   Show it returns exactly the one denied row. Then scroll the full `audit_log` table in
   Prisma Studio — 4 rows total for 3 call attempts (the approval flow contributes 2).

## Optional bonus steps (strengthen the system-design story, not required by the brief)

10. **Rejection flow.** Call `update_item` (also `requires_approval`), then resolve it with
    `{"decision":"rejected","reason":"not needed right now"}` instead of approving. Show the
    ticket lands as `rejected` with the reason stored, and the audit row's `outcome=rejected`.

11. **Permission override.** `curl -X PUT .../agents/<agent_id>/permissions/` with
    `{"overrides":[{"action":"update_item","permission":"always_allow"}]}`, then call
    `update_item` again — it now executes immediately (`200`) instead of creating a ticket.
    Demonstrates the override taking precedence over the action's default, and that
    `GET /toolkits/items/actions/` now reflects the new effective permission.

## Resetting between takes

```bash
cd backend
bunx prisma migrate reset --force   # wipes dev.db, re-migrates, re-seeds
```

Because the seed script (`03-catalog-and-seed.md`) uses fixed UUIDs, `agent-cli/.env`'s
`AGENT_ID` never needs to change between takes.

## Closing checklist (say these out loud on camera, mapped to the brief's Evaluation table)

- [ ] **Completeness** — all three permission branches (allow, approval, deny) demonstrated in
      one continuous session, plus the audit trail for each.
- [ ] **Security** — point at the JWT flow (`04-auth-and-middleware.md`): signature + expiry +
      active-agent checks on every request, signing secret never leaves the backend; point at
      the audit log's lack of a foreign key to `agents` and explain why (survives agent
      deletion, per `../DECISIONS.md`).
- [ ] **API design** — walk through the endpoint table in `06-rest-api-routes.md`, noting the
      status-code choices (`400` vs `403` vs `409`) and why each one was picked.
- [ ] **System design** — mention the stack deviation up front (TypeScript/Bun instead of the
      brief's Python/Django, per `../DECISIONS.md`) so it's presented as a considered decision,
      not a surprise the reviewer discovers.
- [ ] **Code quality / communication** — brief code walkthrough of `GenerateJWT`'s
      registration (`07-cli-agent.md`), the permission check inside `call/`
      (`05-permission-approval-audit-core.md`), and the seed-based catalog registration
      (`03-catalog-and-seed.md`), each tied back to why it's built that way.
