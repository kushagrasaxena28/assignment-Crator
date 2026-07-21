# 07 — CLI Agent App

> Goal: the `agent-cli/` TypeScript Claude Agent SDK app — a real interactive session, not a
> one-shot scripted run. A session token is established before the user types anything, the
> `GenerateJWT` custom tool is available for the model to (re)authenticate on demand, and the
> conversation persists across turns via one long-lived `query()` call. Can be *written* as
> soon as `01-scaffolding-and-setup.md` and the API contract in `06-rest-api-routes.md` exist,
> but can only be *tested* once the backend (`01`–`06`) is actually running.

## Shared conventions (restated here so this doc stands alone)

- Backend base URL: `http://localhost:8000` (`BACKEND_URL` env var).
- The demo agent's UUID comes from `AGENT_ID` (seeded in `03-catalog-and-seed.md`).
- Every backend call after authentication uses `Authorization: Bearer <jwt>`.
- The agent never calls `resolve/` — that's the human reviewer's endpoint (Basic auth, not
  something the agent has credentials for), even if the user asks it to "just approve it."

## What the agent is and isn't allowed to touch

Per the brief: the agent gets exactly the SDK's built-in `Read`, `Write`, `Edit`, `Bash`, plus
**one** custom tool, `GenerateJWT`. It never gets a direct tool for `send_email`,
`update_page`, or in our case `read_item`/`create_item`/etc. — those are only reachable
through `Bash` + `curl` against the backend, which is the entire point of the layer (the
permission/audit logic gets a chance to run on every call because there's no other path in).

## Why this isn't a fixed script

An earlier version of this doc had the system prompt dictate eight numbered steps the agent
executed autonomously with no human turn at all. That doesn't hold up once you ask "can a user
ask what tools they have access to?" — with a fixed script, the answer is no, because nothing
in that design ever responds to an actual user question; `GET /toolkits/` only got called
because step 2 said to. The fix is to make discovery something the *model* decides to do in
response to a real question, not a scripted step — which means this has to be a real
conversation, not a single autonomous run.

## Session module: caching and refreshing the token

Create `agent-cli/src/session.ts` — this owns the process's one JWT, fetching and caching it,
and refreshing it transparently so a long-running conversation survives past the token's
~20-minute expiry (`04-auth-and-middleware.md`) without breaking:

```typescript
const BACKEND_URL = process.env.BACKEND_URL ?? "http://localhost:8000";
const AGENT_ID = process.env.AGENT_ID;

// Refresh this long before actual expiry, so a curl call started right before the deadline
// never gets handed a token that expires mid-flight.
const REFRESH_MARGIN_MS = 60_000;

export interface CachedToken {
  token: string;
  expiresAt: number; // epoch ms
}

let cached: CachedToken | null = null;
let inFlight: Promise<CachedToken> | null = null;

async function fetchNewToken(): Promise<CachedToken> {
  if (!AGENT_ID) throw new Error("AGENT_ID env var is not set — cannot establish a session.");
  const res = await fetch(`${BACKEND_URL}/api/auth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_id: AGENT_ID }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${JSON.stringify(body)}`);
  return { token: body.token, expiresAt: new Date(body.expires_at).getTime() };
}

// Returns a currently-valid token: cached if still comfortably unexpired, freshly-fetched
// otherwise. Pass forceRefresh after a 401 (the token was rejected even though our clock
// thought it was fine). Concurrent callers share one in-flight fetch.
export async function getValidToken(opts: { forceRefresh?: boolean } = {}): Promise<CachedToken> {
  const isStale = !cached || Date.now() > cached.expiresAt - REFRESH_MARGIN_MS;
  if (!opts.forceRefresh && !isStale) return cached!;
  if (!inFlight) inFlight = fetchNewToken().finally(() => { inFlight = null; });
  cached = await inFlight;
  return cached;
}

export function getBackendUrl() {
  return BACKEND_URL;
}
```

## `GenerateJWT` tool registration

Create `agent-cli/src/tools/generateJwt.ts` — a thin wrapper around the session module above.
It's cheap and idempotent to call repeatedly: a call with a still-valid cached token costs no
network round trip at all.

```typescript
import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { getValidToken, getBackendUrl } from "../session";

const generateJwt = tool(
  "GenerateJWT",
  "Obtain (or refresh) a short-lived JWT for this agent from the backend's token endpoint. " +
    "Safe and cheap to call any time: if a valid token is already cached, it is returned " +
    "immediately with no network call. Send the returned token as " +
    "`Authorization: Bearer <token>` on every curl call to the backend (except the human " +
    "reviewer's resolve/ endpoint, which this agent never calls). If any backend call ever " +
    "returns HTTP 401, call this tool again with refresh:true to force a new token, then " +
    "retry the call that failed — the session should never simply break on token expiry.",
  { refresh: z.boolean().optional().describe("Force a new token even if one is cached. Use after a 401.") },
  async ({ refresh }) => {
    try {
      const { token, expiresAt } = await getValidToken({ forceRefresh: !!refresh });
      return {
        content: [{ type: "text", text: `Token: ${token}\nExpires: ${new Date(expiresAt).toISOString()}\nBACKEND_URL: ${getBackendUrl()}` }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: (err as Error).message }], isError: true };
    }
  }
);

export const jwtServer = createSdkMcpServer({ name: "jwt", version: "1.0.0", tools: [generateJwt] });
// Fully-qualified tool name the agent sees: mcp__jwt__GenerateJWT
```

Note the identity is still fixed by the CLI's own `AGENT_ID` env var, never chosen by the
model — letting the model pick an arbitrary `agent_id` would reopen the identity-forging hole
`04-auth-and-middleware.md` closes by keeping the signing secret server-side only.

## The interactive session: `index.ts`

Three things this file has to do: (1) pre-warm the session *before* the user's first message,
so authentication is never something the user has to wait through; (2) bridge stdin into the
`AsyncIterable<SDKUserMessage>` shape `query()` needs for a persistent multi-turn conversation;
(3) run a system prompt that describes the environment rather than a fixed procedure.

**On conversation history**: `query()`'s `prompt` accepts either a plain string (a single
throwaway turn) or an `AsyncIterable<SDKUserMessage>`. Feeding it a *persistent* iterable — one
`query()` call for the whole process lifetime, fed new messages as the user types them — is
what makes the SDK maintain the entire conversation's history internally. There is no manual
transcript replay; a later turn asking "what did you just create?" is answered from the SDK's
own retained context.

```typescript
import readline from "node:readline";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { jwtServer } from "./tools/generateJwt";
import { getValidToken, getBackendUrl } from "./session";

const BACKEND_URL = getBackendUrl();
const SAMPLE_ITEM_ID = "10000000-0000-0000-0000-000000000001";

const SYSTEM_PROMPT = `
You are an interactive agent for a permissions-and-audit layer. A backend session has already
been established for you before this conversation started. The backend lives at ${BACKEND_URL}.

## Authentication
Call GenerateJWT whenever you need the current token; it's cheap — a cached valid token
returns instantly with no network call. Use it as "Authorization: Bearer <token>" on every
curl call. If any call returns 401, call GenerateJWT again with {"refresh": true}, then retry.

## How you reach the backend
No direct tool exists for any toolkit action — the only way in is Bash + curl. This is
deliberate: every call funnels through one HTTP boundary so the permission/audit logic runs on
every attempt.

## Discovering what's available
If asked what's available, check live (permissions can change via overrides) via
curl GET .../toolkits/ and curl GET .../toolkits/<toolkit>/actions/ — the actions listing
includes YOUR effective permission per action. Summarize in plain language.

## Calling an action
POST .../toolkits/<toolkit>/actions/<action>/call/ with {"params": {...}}.
  200 executed -> report the result.
  202 pending_approval -> give the user the ticket_id; do NOT block waiting unless asked.
    If asked to check, run ONE curl GET .../approvals/<ticket_id>/status/ and report the result.
  403 denied -> explain plainly that it isn't permitted.

## What you must never do
Never call PATCH .../approvals/<ticket_id>/resolve/ yourself, even if asked — that's the human
reviewer's endpoint and needs admin credentials you don't have.

## Context
Sample item id if the user doesn't give one: "${SAMPLE_ITEM_ID}".
Be conversational — respond to what's actually asked, not a fixed checklist.
`.trim();

// Bridges readline's line events into the AsyncIterable<SDKUserMessage> query() needs for a
// persistent session.
function createUserMessageStream() {
  const queue: SDKUserMessage[] = [];
  const waiters: Array<(r: IteratorResult<SDKUserMessage>) => void> = [];
  let ended = false;

  function push(text: string) {
    const msg: SDKUserMessage = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
    const waiter = waiters.shift();
    if (waiter) waiter({ value: msg, done: false });
    else queue.push(msg);
  }
  function end() {
    ended = true;
    while (waiters.length) waiters.shift()!({ value: undefined as any, done: true });
  }
  const iterable: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<SDKUserMessage>> {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
          if (ended) return Promise.resolve({ value: undefined as any, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
  return { iterable, push, end };
}

async function main() {
  console.log("Establishing session...");
  const { expiresAt } = await getValidToken(); // pre-warm BEFORE the user types anything
  console.log(`Session established. Token valid until ${new Date(expiresAt).toLocaleTimeString()}.`);
  console.log('Type your request ("exit" to quit).\n');

  const { iterable, push, end } = createUserMessageStream();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });

  const session = query({
    prompt: iterable,
    options: {
      systemPrompt: SYSTEM_PROMPT,
      tools: ["Read", "Write", "Edit", "Bash"],
      mcpServers: { jwt: jwtServer },
      permissionMode: "bypassPermissions",
      // Emit `stream_event` messages (raw text/tool-use deltas) as they're generated, instead
      // of only a single fully-assembled `assistant` message per turn.
      includePartialMessages: true,
    },
  });

  rl.prompt();
  rl.on("line", (line) => {
    const text = line.trim();
    if (text === "exit" || text === "quit") { end(); rl.close(); return; }
    if (text.length === 0) { rl.prompt(); return; }
    push(text);
  });
  // Closing stdin only ends the INPUT stream — it must not kill the process outright, since
  // the model may still be mid-turn. Exit only after `session` finishes on its own.
  rl.on("close", () => { end(); });

  // Tracks each streamed content block's type by index (content_block_delta events reference a
  // block only by index, not type) so a text delta can be told apart from a tool_use delta.
  const blockTypeByIndex = new Map<number, string>();

  for await (const message of session) {
    if (message.type === "stream_event") {
      const event = message.event as any;
      switch (event.type) {
        case "content_block_start": {
          const block = event.content_block;
          blockTypeByIndex.set(event.index, block.type);
          if (block.type === "text") process.stdout.write("\n");
          else if (block.type === "tool_use") process.stdout.write(`\n[tool_use] ${block.name}\n`);
          break;
        }
        case "content_block_delta": {
          const delta = event.delta;
          if (delta.type === "text_delta" && blockTypeByIndex.get(event.index) === "text") {
            process.stdout.write(delta.text);
          }
          break;
        }
        case "content_block_stop": {
          if (blockTypeByIndex.get(event.index) === "text") process.stdout.write("\n");
          blockTypeByIndex.delete(event.index);
          break;
        }
      }
    } else if (message.type === "result") {
      process.stdout.write("\n");
      rl.prompt();
    }
  }
  console.log("\nSession closed.");
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
```

Configuration choices worth explaining rather than leaving as unexplained flags:

- **`tools: ["Read", "Write", "Edit", "Bash"]`** — without this, the SDK exposes its entire
  default built-in toolset, which the brief only authorizes four of.
- **`permissionMode: "bypassPermissions"`** — without it, every `Bash`/curl call blocks on an
  interactive approval prompt. Safe here because the agent only ever talks to `localhost:8000`.
  **Flagging explicitly**: this governs the *demo CLI app being built here*, a different
  process from whatever session is used to build this project — it has no bearing on that
  session's own permissions.
- **`rl.on("close")` doesn't `process.exit`** — stdin can close for reasons other than the user
  typing "exit" (piped input reaching EOF, for instance). Force-exiting there could kill the
  process mid-turn. Only `end()`s the input stream; the process exits once the `session`
  generator itself finishes.
- **`includePartialMessages: true` + handling `stream_event`, not `assistant`** — without this
  flag the SDK only emits one fully-assembled `assistant` message per turn, so text appears in
  one lump after the whole reply is generated. With it, raw Anthropic streaming events
  (`content_block_start`/`content_block_delta`/`content_block_stop`) arrive continuously and are
  printed character-by-character as they're generated — genuine token streaming, not a
  simulated typing effect. The complete `assistant` message still arrives too (for the SDK's own
  bookkeeping), but it's no longer used for printing, since that would duplicate everything
  already streamed via deltas.

## Why approval tickets are checked on demand, not auto-polled

The earlier scripted version ran a fixed 2s/30-attempt polling loop automatically after every
`202`. That made sense for an unattended one-shot demo recording, but it's wrong for a real
conversation: it would block the terminal for up to a minute after every mutating action,
during which the user can't type anything else. Instead, `call/` returning `202` just reports
the `ticket_id`; the agent only checks status when the user actually asks it to, and does so
with a **single** status request, not a loop. (The fixed-interval polling technique from
`../DECISIONS.md` is still the right shape if you want a "wait for it" mode — it just shouldn't
run unconditionally on every approval-gated call in an interactive session.)

## Running it

```bash
cd backend && bun run dev          # terminal 1
cd agent-cli && bun run start      # terminal 2, after backend is up and seeded — now an interactive prompt
```

Type things like `what can I access?`, `read the sample item`, `create an item called X with
content Y`. When you get a `ticket_id` back, resolve it from another terminal:

```bash
curl -X PATCH http://localhost:8000/api/external-services/approvals/<ticket_id>/resolve/ \
  -u admin:dev-only-password-change-me -H "Content-Type: application/json" -d '{"decision":"approved"}'
```

then ask the agent (in the same session) to check on that ticket.

## Definition of done

- [ ] A session is established (token fetched) before the first `> ` prompt appears — the user
      never triggers authentication themselves.
- [ ] Asking "what can I access?" makes the agent call `GET /toolkits/` and
      `GET /toolkits/<toolkit>/actions/` live, not answer from a scripted memory.
- [ ] A later turn can recall something only stated in an earlier turn's tool output (e.g. "what
      did you just create?") without re-querying the backend — proves the SDK is maintaining
      conversation history across turns, not starting fresh each message.
- [ ] A `202 pending_approval` does not trigger automatic polling; a follow-up "check on that
      ticket" triggers exactly one status request and reports the real, current state.
- [ ] The agent never attempts to call `resolve/` on its own, even if asked to.
- [ ] Typing "exit" (or closing stdin) shuts the process down cleanly without hanging.
- [ ] Assistant text visibly prints in small incremental chunks as it's generated, not as one
      block after the whole reply finishes — confirms real token streaming, not a fully-buffered
      response. (Verified by timestamping stdout chunks from a spawned CLI process: a single
      reply arrived across 10+ separate writes spread over several seconds.)
