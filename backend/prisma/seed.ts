import { PrismaClient } from "@prisma/client";
import { itemsActionSchemas, toStoredSchema } from "../src/catalog/items";

const prisma = new PrismaClient();

// Fixed UUIDs so the seed is idempotent: re-running after `prisma migrate reset` always
// reproduces the same ids, so agent-cli/.env's AGENT_ID never needs to change between runs.
const DEMO_AGENT_ID = "00000000-0000-0000-0000-000000000001";
const SAMPLE_ITEM_ID = "10000000-0000-0000-0000-000000000001";

async function main() {
  const agent = await prisma.agent.upsert({
    where: { id: DEMO_AGENT_ID },
    update: {},
    create: { id: DEMO_AGENT_ID, name: "demo-agent", isActive: true },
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
        inputSchema: toStoredSchema(schemas.input) as any,
        outputSchema: toStoredSchema(schemas.output) as any,
      },
    });
  }

  const sample = await prisma.item.upsert({
    where: { id: SAMPLE_ITEM_ID },
    update: {},
    create: {
      id: SAMPLE_ITEM_ID,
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
