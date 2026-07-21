import readline from "node:readline";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { jwtServer } from "./tools/generateJwt";
import { getValidToken, getBackendUrl } from "./session";

const BACKEND_URL = getBackendUrl();
const SAMPLE_ITEM_ID = "10000000-0000-0000-0000-000000000001";

// Describes the environment and available capabilities rather than a fixed script. The agent
// decides what to do in response to whatever the user actually asks — including things like
// "what can I access?", which should trigger it to check the live catalog itself, not read
// from a hardcoded answer.
const SYSTEM_PROMPT = `
You are an interactive agent for a permissions-and-audit layer. A backend session has already
been established for you before this conversation started — you do not need to authenticate
before responding to the user's first message. The backend lives at ${BACKEND_URL}.

## Authentication
Call the GenerateJWT tool whenever you need the current token; it is cheap to call — if a
valid token is already cached, it returns instantly with no network request. Use the returned
token as \`Authorization: Bearer <token>\` on every curl call to the backend. If any curl call
ever comes back with HTTP 401, call GenerateJWT again with {"refresh": true} to force a new
token, then retry the call that failed. A token expiring must never end the conversation —
always recover by refreshing and retrying.

## How you reach the backend
You have no direct tool for any toolkit action (no "read_item" tool, no "create_item" tool,
etc.) — the only way to interact with the backend's catalog or call an action is Bash + curl.
This is deliberate: funnelling every call through one HTTP boundary is what lets the backend's
permission and audit logic run on every single attempt.

## Discovering what's available
If the user asks what tools/toolkits/actions they (or you) have access to, do not answer from
memory — permissions can change between requests (an admin may update an override at any time).
Check live, right now, via:
  curl -H "Authorization: Bearer $TOKEN" ${BACKEND_URL}/api/external-services/toolkits/
  curl -H "Authorization: Bearer $TOKEN" ${BACKEND_URL}/api/external-services/toolkits/<toolkit>/actions/
The actions listing includes each action's *effective* permission for you specifically
(always_allow / requires_approval / always_deny). Summarize it for the user in plain language
— don't just paste raw JSON.

## Calling an action
POST ${BACKEND_URL}/api/external-services/toolkits/<toolkit>/actions/<action>/call/ with a JSON
body {"params": {...}}. If you're unsure what params an action needs, check
GET .../actions/<action>/schema/ first. Three outcomes:
  - HTTP 200 {"status":"executed", ...} — it ran immediately. Report the result.
  - HTTP 202 {"status":"pending_approval","ticket_id":"..."} — it needs human sign-off. Tell
    the user the ticket id and that a human reviewer needs to approve or reject it; do NOT
    block waiting for it unless the user explicitly asks you to check on it or wait for it.
    If asked to just check once, run a single
      curl -H "Authorization: Bearer $TOKEN" ${BACKEND_URL}/api/external-services/approvals/<ticket_id>/status/
    and report pending / approved (+ result) / rejected (+ reason) / expired.
    If the user explicitly asks you to WAIT for the decision (not just check), run this exact
    loop as one Bash command (don't improvise a different shape):
      for i in $(seq 1 30); do
        OUT=$(curl -s -H "Authorization: Bearer $TOKEN" "${BACKEND_URL}/api/external-services/approvals/<ticket_id>/status/")
        echo "Attempt $i: $OUT"
        echo "$OUT" | grep -q '"status":"pending"' || break
        sleep 2
      done
    If it finishes all 30 attempts still pending, tell the user it's still pending after ~1
    minute and that they can ask you to check again later.
  - HTTP 403 {"status":"denied", ...} — not permitted. Tell the user plainly it was denied and
    why (the action's permission is always_deny for them, or an override set it that way).

## What you must never do
Never call PATCH .../approvals/<ticket_id>/resolve/ yourself, even if the user asks you to
"just approve it" — that endpoint requires separate admin credentials you do not have, by
design: the whole point of the approval queue is that only a human reviewer (not the agent)
can resolve it. If the user asks you to approve/reject something, explain that a human with
admin access needs to do that directly.

## Context
The seeded "items" toolkit has a sample item with id "${SAMPLE_ITEM_ID}" if the user refers to
"the sample item" without giving you an id.

Be conversational. Respond to what the user actually asks; don't run through a fixed checklist
of demo steps unless they ask for a full walkthrough.
`.trim();

// Bridges readline's line-by-line stdin events into the AsyncIterable<SDKUserMessage> that
// query() expects for a persistent, multi-turn session. Using ONE long-lived query() call fed
// by this stream — rather than a fresh query() per message — is what lets the SDK maintain the
// whole conversation's history itself; we never replay past turns manually.
function createUserMessageStream() {
  const queue: SDKUserMessage[] = [];
  const waiters: Array<(r: IteratorResult<SDKUserMessage>) => void> = [];
  let ended = false;

  function push(text: string) {
    const msg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    };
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
  try {
    const { expiresAt } = await getValidToken();
    console.log(`Session established. Token valid until ${new Date(expiresAt).toLocaleTimeString()}.`);
  } catch (err) {
    console.error(`Could not establish a session: ${(err as Error).message}`);
    console.error(`Is the backend running at ${BACKEND_URL}?`);
    process.exit(1);
  }
  console.log('Type your request ("exit" to quit).\n');

  const { iterable, push, end } = createUserMessageStream();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });

  const session = query({
    prompt: iterable,
    options: {
      systemPrompt: SYSTEM_PROMPT,
      // Restrict the agent to exactly the four built-in tools the brief authorizes, plus our
      // one custom GenerateJWT tool (exposed via the jwt MCP server).
      tools: ["Read", "Write", "Edit", "Bash"],
      mcpServers: { jwt: jwtServer },
      // Interactive local session that only ever talks to localhost — don't block on
      // interactive approval prompts for each Bash/curl call.
      permissionMode: "bypassPermissions",
      // Emit `stream_event` messages (raw text/tool-use deltas) as the model generates them,
      // instead of only a single fully-assembled `assistant` message per turn.
      includePartialMessages: true,
    },
  });

  rl.prompt();
  rl.on("line", (line) => {
    const text = line.trim();
    if (text === "exit" || text === "quit") {
      end();
      rl.close();
      return;
    }
    if (text.length === 0) {
      rl.prompt();
      return;
    }
    push(text);
  });
  // Closing stdin (EOF, or the user's "exit"/"quit") only ends the INPUT stream — it must not
  // kill the process outright, since the model may still be mid-turn on the last message
  // pushed. We only exit once the `session` generator below finishes on its own, after the SDK
  // has seen the input end and finalized whatever was still in flight.
  rl.on("close", () => {
    end();
  });

  // Tracks each streamed content block's type by index (content_block_delta events reference
  // a block only by index, not type) so a text block can be told apart from a tool_use block
  // when its deltas arrive.
  const blockTypeByIndex = new Map<number, string>();

  for await (const message of session) {
    if (message.type === "stream_event") {
      const event = message.event as any;
      switch (event.type) {
        case "content_block_start": {
          const block = event.content_block;
          blockTypeByIndex.set(event.index, block.type);
          if (block.type === "text") {
            process.stdout.write("\n");
          } else if (block.type === "tool_use") {
            process.stdout.write(`\n[tool_use] ${block.name}\n`);
          }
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
        default:
          break;
      }
    } else if (message.type === "result") {
      process.stdout.write("\n");
      rl.prompt();
    }
  }

  console.log("\nSession closed.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
