import { Router } from "express";

/** Liveness probe. Public on purpose so it needs no token. */
export const healthRouter = Router();

healthRouter.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});
