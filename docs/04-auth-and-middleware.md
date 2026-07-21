# 04 — Auth & Middleware

> Goal: three pieces — the token-issuance endpoint, the JWT-verification middleware every
> agent-facing route uses, and the HTTP Basic admin middleware `resolve/` uses. Requires
> `02-data-model.md` (the `Agent` model) to exist. Independent of `03` and `05` — can be built
> in parallel with either.

## Shared conventions (restated here so this doc stands alone)

- Base URL: `http://localhost:8000` (`PORT` env var, default `8000`).
- Agent-facing endpoints require `Authorization: Bearer <jwt>`.
- The admin endpoint (`resolve/`, defined in `06`) requires
  `Authorization: Basic base64(ADMIN_USER:ADMIN_PASSWORD)`.
- Generic error envelope for anything not given a specific shape elsewhere:
  `{"error": "<snake_case_code>", "message": "<human-readable>"}`.

## Why a token endpoint exists at all

The brief describes the JWT flow in prose (`GenerateJWT` "calls a token issuance endpoint on
the backend") but never lists that endpoint's path in its API Endpoints section — a gap.
Per `../DECISIONS.md` ("Missing endpoint: token issuance"), we fill it with
`POST /api/auth/token/`. This also has to be true: the JWT signing secret (`JWT_SECRET`) must
live **only** on the backend, never inside `agent-cli/`. If `GenerateJWT` signed tokens itself,
the signing secret would have to be embedded in the agent process, and anyone with access to
that process could forge a token for any agent UUID — defeating the whole point of the layer.
So `GenerateJWT` (built in `07-cli-agent.md`) is a thin wrapper that calls this endpoint; only
the backend ever touches `JWT_SECRET`.

## `POST /api/auth/token/`

No auth required to *call* this endpoint — but it only issues a token for an agent that
**already exists and is active**, which is itself the gate (see "Agent bootstrap" in
`../DECISIONS.md`: the demo agent is pre-seeded by `03-catalog-and-seed.md`, there is no
self-registration route).

Create `backend/src/routes/auth.ts`:

```typescript
import { Router } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../lib/prisma";

const router = Router();

router.post("/token", async (req, res) => {
  const agentId = req.body?.agent_id;
  if (typeof agentId !== "string" || agentId.length === 0) {
    return res.status(400).json({ error: "invalid_request", message: "agent_id is required." });
  }

  const agent = await prisma.agent.findUnique({ where: { id: agentId } });
  if (!agent) {
    return res.status(404).json({ error: "agent_not_found", message: "No agent with that id." });
  }
  if (!agent.isActive) {
    return res.status(403).json({ error: "agent_inactive", message: "Agent is disabled." });
  }

  const expiresInMinutes = Number(process.env.JWT_EXPIRES_IN_MINUTES ?? 20);
  const token = jwt.sign(
    { agent_id: agent.id, agent_name: agent.name },
    process.env.JWT_SECRET as string,
    { expiresIn: `${expiresInMinutes}m` }
  );

  const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000).toISOString();
  res.json({ token, expires_at: expiresAt });
});

export default router;
```

Mounted in `src/index.ts` (done fully in `06-rest-api-routes.md`) at `/api/auth`.

## JWT verification middleware

Create `backend/src/middleware/auth.ts`. Every agent-facing route in `06` uses this.

```typescript
import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../lib/prisma";

export interface AuthedRequest extends Request {
  agent?: { id: string; name: string };
}

export async function requireAgentJwt(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.header("authorization");
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "missing_token", message: "Authorization: Bearer <jwt> header is required." });
  }
  const token = header.slice("Bearer ".length);

  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET as string) as jwt.JwtPayload;
  } catch {
    return res.status(401).json({ error: "invalid_token", message: "Token is malformed, expired, or has a bad signature." });
  }

  const agentId = payload.agent_id as string | undefined;
  if (!agentId) {
    return res.status(401).json({ error: "invalid_token", message: "Token payload is missing agent_id." });
  }

  // Re-check the DB on every request, not just at issuance time — an agent deactivated
  // mid-session must be rejected immediately, even with an otherwise-valid, unexpired token.
  const agent = await prisma.agent.findUnique({ where: { id: agentId } });
  if (!agent || !agent.isActive) {
    return res.status(401).json({ error: "agent_inactive_or_missing", message: "Agent no longer exists or is inactive." });
  }

  req.agent = { id: agent.id, name: agent.name };
  next();
}
```

**Important:** `jwt.verify` already rejects expired tokens (throws `TokenExpiredError`, caught
by the generic `catch` above as `invalid_token`) and bad signatures — this single call covers
"signature must verify," "must not be expired," and combined with the DB lookup right after it,
"the agent referenced must still exist and be active," which is exactly the three checks the
brief's "Agent Authentication (JWT)" section requires, all collapsing to a clean `401`.

## Admin Basic-auth middleware

Create `backend/src/middleware/adminAuth.ts`. Used by exactly one route: `PATCH resolve/`
(wired in `06`).

```typescript
import type { Request, Response, NextFunction } from "express";

export function requireAdminBasicAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.header("authorization");
  if (!header?.startsWith("Basic ")) {
    res.set("WWW-Authenticate", "Basic");
    return res.status(401).json({ error: "missing_credentials", message: "HTTP Basic Auth required." });
  }

  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
  const separatorIndex = decoded.indexOf(":");
  const username = decoded.slice(0, separatorIndex);
  const password = decoded.slice(separatorIndex + 1);

  if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: "invalid_credentials", message: "Bad admin username or password." });
  }

  next();
}
```

Called from `curl` like:

```bash
curl -X PATCH http://localhost:8000/api/external-services/approvals/<ticket_id>/resolve/ \
  -u admin:dev-only-password-change-me \
  -H "Content-Type: application/json" \
  -d '{"decision":"approved"}'
```

(`-u user:pass` is curl's shorthand for setting the `Authorization: Basic ...` header itself.)

## Definition of done

- [ ] `POST /api/auth/token/` with a valid seeded `agent_id` returns `200` with a real JWT and
      an `expires_at` ~20 minutes out.
- [ ] The same request with a bogus UUID returns `404 agent_not_found`.
- [ ] A request to any route wrapped in `requireAgentJwt` with no `Authorization` header
      returns `401`; with an expired or tampered token, also `401`.
- [ ] `curl -u admin:<wrong-password>` against a route wrapped in `requireAdminBasicAuth`
      returns `401`; the correct credentials pass through to `next()`.
