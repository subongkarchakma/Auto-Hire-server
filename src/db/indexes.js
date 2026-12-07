/**
 * Idempotent index creation, run once at startup. `createIndex` is a no-op
 * when the index already exists, so re-running is safe.
 *
 * Failures are logged with the collection and index name and then skipped:
 * a missing index degrades query plans but must never stop the server from
 * booting. Nothing creates indexes anywhere else — not the seed script.
 */

const INDEXES = [
  {
    collection: "bookings",
    key: { vehicleId: 1, status: 1, pickupDate: 1, returnDate: 1 },
    name: "bookings_overlap",
  },
  {
    collection: "bookings",
    key: { customerId: 1, createdAt: -1 },
    name: "bookings_by_customer",
  },
  {
    // Owner-side list: every booking for the vehicles an owner holds,
    // newest first (M9.2's `/dashboard/vehicle-rentals` read).
    collection: "bookings",
    key: { ownerId: 1, createdAt: -1 },
    name: "bookings_by_owner",
  },
];

export async function ensureIndexes(db) {
  for (const { collection, key, name } of INDEXES) {
    try {
      await db.collection(collection).createIndex(key, { name });
    } catch (error) {
      console.error(`Failed to ensure index "${name}" on "${collection}":`, error);
    }
  }
}
