import type { Request, Response, NextFunction } from "express";

// Guards the human reviewer's PATCH .../resolve/ endpoint with HTTP Basic Auth, checked against
// ADMIN_USER / ADMIN_PASSWORD. Callable directly from curl with `-u admin:password`, satisfying
// the brief's "admin auth" requirement without any session-cookie handling.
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
