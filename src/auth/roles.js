/**
 * Application roles. Mirrors the frontend's `lib/auth/roles.ts` so both
 * sides agree on the same list and guards without importing across repos.
 *
 * Keep free of database and HTTP imports so this stays a pure value module.
 */
export const roleNames = ["customer", "owner", "admin"];

export function isRole(value) {
  return typeof value === "string" && roleNames.includes(value);
}

/**
 * Roles are stored as a free-form string by Better Auth. Anything missing or
 * unrecognised falls back to the least privileged role instead of failing
 * open.
 */
export function parseRole(value) {
  return isRole(value) ? value : "customer";
}

export function hasRole(value, allowed) {
  return allowed.includes(parseRole(value));
}
