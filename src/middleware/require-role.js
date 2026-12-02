import { hasRole } from "../auth/roles.js";

/**
 * Gate a route behind one or more roles. Must run after `requireAuth`, which
 * puts the database-backed `role` on `req.user`.
 */
export function requireRole(...allowed) {
  return function requireRoleMiddleware(req, res, next) {
    if (!req.user) {
      return res.status(401).json({
        error: "missing_token",
        message: "Authentication is required.",
      });
    }

    if (!hasRole(req.user.role, allowed)) {
      return res.status(403).json({
        error: "forbidden_role",
        message: `This action requires the ${allowed.join(" or ")} role.`,
      });
    }

    next();
  };
}
