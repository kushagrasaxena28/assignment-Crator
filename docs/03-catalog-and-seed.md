# 03 — Catalog & Seed

> Goal: define the `items` toolkit's four actions as Zod schemas, derive their JSON-Schema
> representation for storage, and write the seed script that populates the DB — one demo
> `Agent`, the `items` `Toolkit`, its 4 `Action` rows, and a couple of sample `Item` rows.
> Requires `02-data-model.md` already migrated.

## Why `items` with exactly these 4 actions

Per `../DECISIONS.md` ("Toolkit choice"): this mirrors the brief's own background-section
example verbatim (`read_item`/`create_item`/`update_item`/`delete_item`, "read freely, update
only after a human signs off, never delete"), registered as code rather than via a live
third-party MCP server — a fallback the brief explicitly permits.

| Action slug | Default permission | Why |
|---|---|---|
| `read_item` | `always_allow` | Non-destructive |
| `create_item` | `requires_approval` | Mutating |
| `update_item` | `requires_approval` | Mutating — "only after a human signs off" |
| `delete_item` | `always_deny` | Destructive — "never delete" |

## Zod schemas per action

Create `backend/src/catalog/items.ts`:

> Note: item ids are validated as `z.string().min(1)`, not `z.string().uuid()`. Zod 4's
> `.uuid()` enforces RFC version/variant bits that the human-friendly seed ids don't satisfy,
> which would `400` the demo's happy-path `read_item`. An id here is just an opaque lookup key,
> so a non-empty string is the right constraint; the `400 invalid_params` branch is still
> exercised by e.g. `create_item` with a missing `name`.

```typescript
import { z } from "zod";

export const readItemInput = z.object({
  id: z.string().min(1),
});
export const readItemOutput = z.object({
  found: z.boolean(),
  item: z.object({ id: z.string(), name: z.string(), content: z.string() }).nullable(),
});

export const createItemInput = z.object({
  name: z.string().min(1),
  content: z.string(),
});
export const createItemOutput = z.object({
  item: z.object({ id: z.string(), name: z.string(), content: z.string() }),
});

export const updateItemInput = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  content: z.string().optional(),
});
export const updateItemOutput = z.object({
  found: z.boolean(),
  item: z.object({ id: z.string(), name: z.string(), content: z.string() }).nullable(),
});

export const deleteItemInput = z.object({
  id: z.string().min(1),
});
export const deleteItemOutput = z.object({
  found: z.boolean(),
});

// Single lookup table the rest of the backend uses: routes (06) validate `params` against
// `.input`, and the seed script below converts `.input`/`.output` to JSON Schema for storage.
export const itemsActionSchemas = {
  read_item: { input: readItemInput, output: readItemOutput },
  create_item: { input: createItemInput, output: createItemOutput },
  update_item: { input: updateItemInput, output: updateItemOutput },
  delete_item: { input: deleteItemInput, output: deleteItemOutput },
} as const;

// Zod 4 ships a built-in JSON Schema converter. (The older `zod-to-json-schema` package emits
// an empty schema for Zod 4 objects, so use the native one.)
export function toStoredSchema(schema: z.ZodTypeAny) {
  return z.toJSONSchema(schema);
}
```

This is the single source of truth: the DB's stored `input_schema`/`output_schema` JSON is
*generated from* these Zod objects (never hand-written separately), and
`05-permission-approval-audit-core.md`'s `POST call/` handler validates incoming `params`
against `itemsActionSchemas[actionSlug].input` directly. The two can't drift apart.

## Seed script

Create `backend/prisma/seed.ts`:

```typescript
import { PrismaClient } from "@prisma/client";
import { itemsActionSchemas, toStoredSchema } from "../src/catalog/items";

const prisma = new PrismaClient();

async function main() {
  const agent = await prisma.agent.upsert({
    where: { id: "00000000-0000-0000-0000-000000000001" },
    update: {},
    create: {
      id: "00000000-0000-0000-0000-000000000001",
      name: "demo-agent",
      isActive: true,
    },
  });

  const toolkit = await prisma.toolkit.upsert({
    where: { slug: "items" },
    update: {},
    create: {
      slug: "items",
      name: "Items",
      description: "A minimal read/create/update/delete toolkit for demoing the permissions layer.",
    },
  });

  const actionDefs = [
    { slug: "read_item", name: "Read Item", description: "Fetch a single item by id.", defaultPermission: "always_allow" as const },
    { slug: "create_item", name: "Create Item", description: "Create a new item.", defaultPermission: "requires_approval" as const },
    { slug: "update_item", name: "Update Item", description: "Update an existing item's fields.", defaultPermission: "requires_approval" as const },
    { slug: "delete_item", name: "Delete Item", description: "Permanently delete an item.", defaultPermission: "always_deny" as const },
  ];

  for (const def of actionDefs) {
    const schemas = itemsActionSchemas[def.slug as keyof typeof itemsActionSchemas];
    await prisma.action.upsert({
      where: { toolkitId_slug: { toolkitId: toolkit.id, slug: def.slug } },
      update: {},
      create: {
        toolkitId: toolkit.id,
        slug: def.slug,
        name: def.name,
        description: def.description,
        defaultPermission: def.defaultPermission,
        inputSchema: toStoredSchema(schemas.input),
        outputSchema: toStoredSchema(schemas.output),
      },
    });
  }

  const sample = await prisma.item.upsert({
    where: { id: "10000000-0000-0000-0000-000000000001" },
    update: {},
    create: {
      id: "10000000-0000-0000-0000-000000000001",
      name: "Sample Item",
      content: "This item exists so read_item has something to fetch on the first demo run.",
    },
  });

  console.log("Seeded:");
  console.log("  demo agent id:", agent.id);
  console.log("  sample item id:", sample.id);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
```

Using fixed, hardcoded UUIDs (`00000000-...-000000000001` for the agent, `10000000-...` for
the sample item) rather than random ones means the seed script is idempotent — re-running it
after `prisma migrate reset` always reproduces the same IDs, so `agent-cli/.env`'s `AGENT_ID`
never has to be updated between runs.

## Running it

```bash
cd backend
bun run seed
```

Copy the printed `demo agent id` into `agent-cli/.env`'s `AGENT_ID` (or just hardcode
`00000000-0000-0000-0000-000000000001` there directly, matching the seed script above).

## Definition of done

- [ ] `bun run seed` runs clean and prints the agent + sample item UUIDs.
- [ ] `bunx prisma studio` shows: 1 row in `agents` (`demo-agent`, `is_active=true`), 1 row in
      `toolkits` (`items`), 4 rows in `actions` with the permissions from the table above and
      non-empty `input_schema`/`output_schema` JSON, 1 row in `items`.
- [ ] Re-running `bun run seed` a second time does not create duplicates (all four
      `upsert`s are keyed correctly).
