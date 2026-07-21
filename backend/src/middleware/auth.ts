import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../lib/prisma";

export interface AuthedRequest extends Request {
  agent?: { id: string; name: string };
}

// Verifies the Bearer JWT on every agent-facing request. A single `jwt.verify` covers both
// "signature must verify against the signing key" and "must not be expired" (an expired token
// throws TokenExpiredError, caught below). The DB lookup right after covers "the agent must
// still exist and be active." Any of these failing collapses to a clean 401, as the brief
// requires.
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

  // Re-check on every request, not just at issuance time — an agent deactivated mid-session
  // must be rejected immediately, even with an otherwise-valid, unexpired token.
  const agent = await prisma.agent.findUnique({ where: { id: agentId } });
  if (!agent || !agent.isActive) {
    return res.status(401).json({ error: "agent_inactive_or_missing", message: "Agent no longer exists or is inactive." });
  }

  req.agent = { id: agent.id, name: agent.name };
  next();
}
