import express, { type NextFunction, type Request, type Response } from "express";
import authRouter from "./routes/auth";
import externalServicesRouter from "./routes/externalServices";

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.use("/api/auth", authRouter);
app.use("/api/external-services", externalServicesRouter);

// Clean JSON for anything that fell through the routes above.
app.use((_req, res) => {
  res.status(404).json({ error: "not_found", message: "No such endpoint." });
});

// Any unexpected throw/rejection from a handler lands here as clean JSON, not Express's
// default HTML error page.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "internal_error", message: "Something went wrong." });
});

const port = Number(process.env.PORT ?? 8000);
app.listen(port, () => console.log(`backend listening on :${port}`));
