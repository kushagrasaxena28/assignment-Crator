import { Router } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../lib/prisma";

const router = Router();

// POST /api/auth/token/  — the endpoint the brief describes in prose (GenerateJWT "calls a
// token issuance endpoint") but never lists. Unauthenticated to call, but only issues a token
// for an agent that already exists and is active; the signing secret never leaves the backend.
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
