import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { getValidToken, getBackendUrl } from "../session";

// The ONE custom LLM tool the brief asks us to register. It is a thin wrapper around the
// session module (src/session.ts) — the JWT signing secret lives only on the backend, never
// here, so the agent process cannot forge a token for an arbitrary identity. Calling this is
// cheap and idempotent: if a valid token is already cached, it's returned instantly with no
// network round trip; a new one is only fetched when there isn't one yet, the cached one is
// near expiry, or the caller explicitly asks to refresh (after a 401).
const generateJwt = tool(
  "GenerateJWT",
  "Obtain (or refresh) a short-lived JWT for this agent from the backend's token endpoint. " +
    "Safe and cheap to call any time: if a valid token is already cached for this session, it " +
    "is returned immediately with no network call. Send the returned token as " +
    "`Authorization: Bearer <token>` on every curl call to the backend (except the human " +
    "reviewer's resolve/ endpoint, which this agent never calls). If any backend call ever " +
    "returns HTTP 401, call this tool again with refresh:true to force a new token, then retry " +
    "the call that failed — the session should never simply break on token expiry.",
  {
    refresh: z
      .boolean()
      .optional()
      .describe("Force fetching a brand-new token even if one is cached. Use this after a 401."),
  },
  async ({ refresh }) => {
    try {
      const { token, expiresAt } = await getValidToken({ forceRefresh: !!refresh });
      return {
        content: [
          {
            type: "text",
            text: `Token: ${token}\nExpires: ${new Date(expiresAt).toISOString()}\nBACKEND_URL: ${getBackendUrl()}`,
          },
        ],
      };
    } catch (err) {
      return { content: [{ type: "text", text: (err as Error).message }], isError: true };
    }
  }
);

// Exposed to the agent as an in-process MCP server. The fully-qualified tool name the model
// sees is `mcp__jwt__GenerateJWT`.
export const jwtServer = createSdkMcpServer({ name: "jwt", version: "1.0.0", tools: [generateJwt] });
