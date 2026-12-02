import { ObjectId } from "mongodb";
import { parseRole } from "../auth/roles.js";
import { AuthUnavailableError, InvalidTokenError, verifyJwt } from "../auth/jwks.js";

/**
 * Reads `Authorization: Bearer <jwt>`, verifies it against the frontend's
 * JWKS, then loads the user from MongoDB.
 *
 * The role is always re-read from the database here — the JWT is never
 * treated as a source of roles, so a role change applies immediately.
 *
 * Takes the database as a parameter instead of importing it so this module
 * stays free of connection setup and testable in isolation.
 */
export function createRequireAuth(db) {
  return async function requireAuth(req, res, next) {
    const header = req.headers.authorization;
    if (typeof header !== "string") {
      return res.status(401).json({
        error: "missing_token",
        message: "An Authorization: Bearer <token> header is required.",
      });
    }

    const match = /^Bearer\s+(\S+)$/.exec(header);
    if (!match) {
      return res.status(401).json({
        error: "missing_token",
        message: "Expected an Authorization header of the form: Bearer <token>.",
      });
    }

    let verified;
    try {
      verified = await verifyJwt(match[1]);
    } catch (error) {
      if (error instanceof InvalidTokenError) {
        return res.status(401).json({
          error: "invalid_token",
          message: error.message,
        });
      }
      if (error instanceof AuthUnavailableError) {
        return res.status(503).json({
          error: "auth_unavailable",
          message: error.message,
        });
      }
      console.error("Unexpected error while verifying a token:", error);
      return res.status(500).json({
        error: "internal_error",
        message: "The token could not be verified.",
      });
    }

    if (!db) {
      return res.status(503).json({
        error: "auth_unavailable",
        message: "The user database is unavailable.",
      });
    }

    // `verifyJwt` already proved `sub` is 24 hex characters, so this
    // conversion cannot throw on the value it receives.
    const user = await findUserById(db, res, verified.payload.sub);
    if (!user) return;

    req.user = {
      id: user._id.toHexString(),
      email: user.email,
      name: user.name,
      image: user.image ?? null,
      role: parseRole(user.role),
      emailVerified: Boolean(user.emailVerified),
      createdAt: user.createdAt ?? null,
    };

    next();
  };
}

/** Load a user by id, answering the request itself on failure. */
async function findUserById(db, res, subject) {
  let user;
  try {
    user = await db.collection("user").findOne({ _id: new ObjectId(subject) });
  } catch (error) {
    console.error("Failed to look up the authenticated user:", error);
    res.status(503).json({
      error: "auth_unavailable",
      message: "The user could not be loaded.",
    });
    return null;
  }

  if (!user) {
    res.status(401).json({
      error: "invalid_token",
      message: "The user no longer exists.",
    });
    return null;
  }

  return user;
}
