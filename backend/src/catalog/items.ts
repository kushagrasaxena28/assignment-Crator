import { z } from "zod";

// The `items` toolkit's four actions, each defined once as a Zod schema. This is the single
// source of truth: routes (06) validate incoming `params` against `.input`, and the seed
// script (prisma/seed.ts) converts `.input`/`.output` to JSON Schema for storage via
// `toStoredSchema` below. The two therefore cannot drift apart.
//
// Note on ids: action-param ids are validated as non-empty strings rather than strict RFC
// UUIDs. An id is just an opaque lookup key here (a nonexistent id simply returns found:false),
// and Zod 4's `.uuid()` enforces version/variant bits that our human-friendly seed ids don't
// satisfy. The 400 "invalid_params" branch is still exercised by e.g. create_item without a name.

const itemShape = z.object({ id: z.string(), name: z.string(), content: z.string() });

export const readItemInput = z.object({
  id: z.string().min(1),
});
export const readItemOutput = z.object({
  found: z.boolean(),
  item: itemShape.nullable(),
});

export const createItemInput = z.object({
  name: z.string().min(1),
  content: z.string(),
});
export const createItemOutput = z.object({
  item: itemShape,
});

export const updateItemInput = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  content: z.string().optional(),
});
export const updateItemOutput = z.object({
  found: z.boolean(),
  item: itemShape.nullable(),
});

export const deleteItemInput = z.object({
  id: z.string().min(1),
});
export const deleteItemOutput = z.object({
  found: z.boolean(),
});

export const itemsActionSchemas = {
  read_item: { input: readItemInput, output: readItemOutput },
  create_item: { input: createItemInput, output: createItemOutput },
  update_item: { input: updateItemInput, output: updateItemOutput },
  delete_item: { input: deleteItemInput, output: deleteItemOutput },
} as const;

export type ItemsActionSlug = keyof typeof itemsActionSchemas;

// Zod 4 ships native JSON Schema conversion (`z.toJSONSchema`). We store the result verbatim
// in Action.input_schema / Action.output_schema. (The older `zod-to-json-schema` package does
// not understand Zod 4's internals and emits an empty schema, so we use the native path.)
export function toStoredSchema(schema: z.ZodTypeAny) {
  return z.toJSONSchema(schema);
}
