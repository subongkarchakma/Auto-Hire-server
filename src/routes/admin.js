import { Router } from "express";

/**
 * Admin-only endpoints, mounted at `/api/admin`. Kept deliberately small in
 * this milestone: `/ping` proves the 403-vs-200 role split and is the
 * starting point for the real admin API.
 */
export function createAdminRouter(requireAuth, requireRole) {
  const router = Router();

  router.get("/ping", requireAuth, requireRole("admin"), (req, res) => {
    res.status(200).json({ pong: true, role: req.user.role });
  });

  return router;
}
