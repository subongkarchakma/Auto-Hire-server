import { Router } from "express";

/**
 * `GET /api/me` — the authenticated caller's profile as the database
 * currently holds it (role included, always fresh).
 */
export function createMeRouter(requireAuth) {
  const router = Router();

  router.get("/", requireAuth, (req, res) => {
    res.status(200).json(req.user);
  });

  return router;
}
