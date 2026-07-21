# 01 — Scaffolding & Setup

> Goal: two empty-but-running Bun/TypeScript projects, `backend/` and `agent-cli/`, with every
> dependency installed and every env var contract defined. No business logic in this doc — that
> starts in `02-data-model.md` onward. Read `00-overview.md` first for the target repo layout.

## Shared conventions (restated here so this doc stands alone)

- Backend listens on `PORT` (default `8000`), base URL `http://localhost:8000`.
- SQLite file lives at `backend/prisma/dev.db`, referenced via `DATABASE_URL="file:./dev.db"`.
- All commands below assume Bun is already installed (`bun --version` works).

## `backend/`

From the repo root:

```bash
mkdir backend && cd backend
bun init -y
```

Install dependencies:

```bash
bun add express @prisma/client@^6 jsonwebtoken zod
bun add -d prisma@^6 typescript @types/express @types/node @types/jsonwebtoken
```

> **Pin Prisma to 6.x.** SQLite enum support (used by the schema in `02-data-model.md`) requires
> Prisma ≥ 6.2.0, and 6.x keeps the classic `prisma-client-js` generator so the client is
> imported from `@prisma/client` (as every backend doc assumes). Prisma 7 ships a new
> `prisma-client` generator that outputs to `generated/` and moves the datasource URL into a
> `prisma.config.ts` — avoid it here to keep the build simple. No separate JSON-schema library
> is needed: Zod 4 has a built-in `z.toJSONSchema()` (see `03-catalog-and-seed.md`).

Initialize Prisma with the SQLite provider (creates `prisma/schema.prisma` and `.env`):

```bash
bunx prisma init --datasource-provider sqlite
```

Folder skeleton to create under `backend/src/`:

```
src/
├── index.ts           # Express app entrypoint
├── lib/
│   └── prisma.ts       # shared PrismaClient singleton
├── catalog/
│   └── items.ts         # Zod schemas for the items toolkit (doc 03)
├── middleware/
│   ├── auth.ts           # JWT verification middleware (doc 04)
│   └── adminAuth.ts       # HTTP Basic admin middleware (doc 04)
├── services/
│   └── permissions.ts      # core algorithms (doc 05)
└── routes/
    └── externalServices.ts  # REST routes (doc 06)
```

`src/lib/prisma.ts`:

```typescript
import { PrismaClient } from "@prisma/client";
export const prisma = new PrismaClient();
```

`backend/.env` (created by `prisma init`, then extend it):

```
DATABASE_URL="file:./dev.db"
JWT_SECRET="dev-only-secret-change-me"
JWT_EXPIRES_IN_MINUTES=20
ADMIN_USER="admin"
ADMIN_PASSWORD="dev-only-password-change-me"
PORT=8000
```

`backend/package.json` — add these scripts (merge into whatever `bun init` generated):

```json
{
  "scripts": {
    "dev": "bun --watch src/index.ts",
    "migrate": "bunx prisma migrate dev",
    "studio": "bunx prisma studio",
    "seed": "bun prisma/seed.ts"
  },
  "prisma": {
    "seed": "bun prisma/seed.ts"
  }
}
```

`backend/src/index.ts` — minimal placeholder to prove the setup works (routes get added in
`06-rest-api-routes.md`):

```typescript
import express from "express";

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

const port = Number(process.env.PORT ?? 8000);
app.listen(port, () => console.log(`backend listening on :${port}`));
```

**Check:** `bun run dev`, then `curl http://localhost:8000/health` → `{"status":"ok"}`.

## `agent-cli/`

From the repo root:

```bash
mkdir agent-cli && cd agent-cli
bun init -y
bun add @anthropic-ai/claude-agent-sdk zod
```

Folder skeleton:

```
src/
├── index.ts
└── tools/
    └── generateJwt.ts   # doc 07
```

`agent-cli/.env`:

```
BACKEND_URL="http://localhost:8000"
AGENT_ID=""            # filled in after backend seeding (doc 03) provides the demo agent's UUID
ANTHROPIC_API_KEY=""    # or rely on an already-authenticated `claude` CLI session — either works
```

`agent-cli/package.json` — add:

```json
{
  "scripts": {
    "start": "bun src/index.ts"
  }
}
```

Leave `src/index.ts` and `src/tools/generateJwt.ts` empty/placeholder for now — they're built
in `07-cli-agent.md`, once the backend's token endpoint actually exists.

## Root-level files

`HAR-Assignment/.gitignore`:

```
node_modules/
*.db
*.db-journal
.env
dist/
```

## Definition of done for this doc

- [ ] `cd backend && bun run dev` serves `GET /health` → `200 {"status":"ok"}`.
- [ ] `backend/prisma/schema.prisma` exists (still just the `generator`/`datasource` block from
      `prisma init` — filled in by `02-data-model.md`).
- [ ] `cd agent-cli && bun src/index.ts` at least fails cleanly on missing content rather than
      a missing-dependency error — confirms the SDK package resolved correctly.
- [ ] Both `.env` files exist with every key listed above (values can stay as dev placeholders
      until `03`/`04` need real ones).
