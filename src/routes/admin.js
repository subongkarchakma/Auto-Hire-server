import { Router } from "express";

/**
 * Admin-only endpoints, mounted at `/api/admin`. Kept deliberately small in
 * this milestone: `/ping` proves the 403-vs-200 role split, and the single
 * availability toggle below is the only mutation — it whitelists exactly
 * two fields, so ownership, rates and booking references can never be
 * written from here, and there are deliberately no user-role or DELETE
 * routes at all.
 */
export function createAdminRouter(requireAuth, requireRole, { db } = {}) {
  const router = Router();

  router.get("/ping", requireAuth, requireRole("admin"), (req, res) => {
    res.status(200).json({ pong: true, role: req.user.role });
  });

  /**
   * PATCH /vehicles/:id/availability — Activate/Deactivate a listing.
   *
   * Authorization first (`requireAuth` re-reads the role from MongoDB,
   * `requireRole("admin")` gates), then validation, then one conditional
   * update. Vehicle ids are catalogue string slugs (e.g.
   * `rav4-hybrid-2023`), not ObjectIds, so `ObjectId.isValid()` is
   * deliberately not used: the id must simply be a non-empty string of at
   * most 128 characters (400 `invalid_id`), a well-formed but unknown slug
   * answers 404 `vehicle_not_found`, and only `available` + `updatedAt`
   * are ever written. The bookings collection is never touched, so
   * deactivation cannot modify, cancel or invalidate an existing booking —
   * it only blocks new creations and new approvals until reactivated.
   */
  router.patch(
    "/vehicles/:id/availability",
    requireAuth,
    requireRole("admin"),
    async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({
            error: "service_unavailable",
            message: "The vehicles database is unavailable.",
          });
        }

        const { id } = req.params;
        if (typeof id !== "string" || id.length === 0 || id.length > 128) {
          return res.status(400).json({
            error: "invalid_id",
            message:
              "The vehicle id must be a non-empty string of at most 128 characters.",
          });
        }

        const { available } = req.body ?? {};
        if (typeof available !== "boolean") {
          return res.status(400).json({
            error: "invalid_value",
            message: "`available` must be a boolean.",
          });
        }

        const result = await db.collection("vehicles").updateOne(
          { _id: id },
          // Whitelisted fields only: nothing else on the document — and
          // nothing in `bookings` — can be influenced by this request.
          { $set: { available, updatedAt: new Date().toISOString() } }
        );

        if (result.matchedCount === 0) {
          return res.status(404).json({
            error: "vehicle_not_found",
            message: "No vehicle with that id exists.",
          });
        }

        return res.status(200).json({ vehicle: { id, available } });
      } catch (err) {
        console.error(err);
        return res.status(500).json({
          error: "internal_error",
          message: "The request could not be completed.",
        });
      }
    }
  );

  return router;
}
