import { Router } from "express";
import { ObjectId } from "mongodb";

import {
  HttpError,
  assertNotOwner,
  assertRentalType,
  assertVehicleAvailable,
  assertValidTimeZone,
  calculatePrice,
  cancelFailure,
  cancelFilter,
  overlapQuery,
  todayInTz,
  validateBookingInput,
  validateDateRange,
} from "../lib/booking-rules.js";

/**
 * Customer booking endpoints, mounted at `/api/bookings`.
 *
 * Both routes require `requireRole("customer")`, so owners and admins
 * cannot drive the customer flow, and every decision — role, ownership,
 * price, dates, availability — is made here against the database and the
 * verified token. The request body only ever says *which* vehicle, *which*
 * rental type and *which* dates.
 *
 * Creation runs inside a transaction that increments the vehicle's
 * `bookingVersion`. Two concurrent bookings of the same vehicle collide on
 * that increment: the loser's transaction retries, re-runs the overlap
 * check against a snapshot that now contains the winner's booking, and
 * answers 409 instead of double-booking. `withTransaction` retries
 * transient errors internally; anything still transient afterwards is
 * logged and reported as 500 (see `sendFailure`).
 */
export function createBookingsRouter(requireAuth, requireRole, { db, client }) {
  const router = Router();

  router.post("/", requireAuth, requireRole("customer"), async (req, res) => {
    try {
      if (!db || !client) {
        return res.status(503).json({
          error: "service_unavailable",
          message: "The bookings database is unavailable.",
        });
      }

      const input = validateBookingInput(req.body);
      // `req.user.id` is the verified token's subject as the database
      // holds it — never something the request body can influence.
      const customerId = new ObjectId(req.user.id);

      const session = client.startSession();
      try {
        const booking = await session.withTransaction(
          async () => {
            const vehicle = await db
              .collection("vehicles")
              .findOne({ _id: input.vehicleId }, { session });
            if (!vehicle) {
              throw new HttpError(
                404,
                "vehicle_not_found",
                "This vehicle does not exist."
              );
            }

            assertRentalType(vehicle, input.rentalType);
            assertValidTimeZone(vehicle.timezone);
            const days = validateDateRange({
              ...input,
              timezone: vehicle.timezone,
            });
            assertVehicleAvailable(vehicle, input.pickupDate);
            assertNotOwner(vehicle, req.user.id);

            const clash = await db.collection("bookings").findOne(
              overlapQuery(input.vehicleId, input.pickupDate, input.returnDate),
              { session }
            );
            if (clash) {
              throw new HttpError(
                409,
                "dates_unavailable",
                "These dates overlap an existing booking for this vehicle."
              );
            }

            const price = calculatePrice(vehicle, input.rentalType, days);

            // Serialization point: concurrent creators conflict on this
            // increment, which is what turns a check-then-insert race into
            // a retried transaction that sees the winner's booking.
            await db.collection("vehicles").updateOne(
              { _id: input.vehicleId },
              { $inc: { bookingVersion: 1 } },
              { session }
            );

            const now = new Date();
            const document = {
              vehicleId: input.vehicleId,
              customerId,
              // Snapshot: a later ownership change never rewrites history.
              ownerId: vehicle.ownerId,
              rentalType: input.rentalType,
              status: "pending",
              pickupDate: input.pickupDate,
              returnDate: input.returnDate,
              days,
              timezone: vehicle.timezone,
              unitPrice: price.unitPrice,
              totalPrice: price.totalPrice,
              currency: price.currency,
              createdAt: now,
              updatedAt: now,
            };

            const inserted = await db
              .collection("bookings")
              .insertOne(document, { session });

            return toBookingDto({ ...document, _id: inserted.insertedId });
          },
          {
            readConcern: { level: "snapshot" },
            writeConcern: { w: "majority" },
          }
        );

        return res.status(201).json({ booking });
      } finally {
        await session.endSession();
      }
    } catch (error) {
      return sendFailure(res, "Failed to create booking", error);
    }
  });

  router.post(
    "/:id/cancel",
    requireAuth,
    requireRole("customer"),
    async (req, res) => {
      try {
        if (!db) {
          return res.status(503).json({
            error: "service_unavailable",
            message: "The bookings database is unavailable.",
          });
        }

        if (!ObjectId.isValid(req.params.id)) {
          throw new HttpError(
            404,
            "booking_not_found",
            "This booking does not exist."
          );
        }
        const bookingId = new ObjectId(req.params.id);
        const customerIdHex = req.user.id;
        const customerId = new ObjectId(customerIdHex);

        // Read first: the cancel filter needs "today" in the booking's own
        // timezone, and this read proves the booking exists and is the
        // caller's before anything is written.
        const existing = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        if (!existing || String(existing.customerId) !== customerIdHex) {
          throw new HttpError(
            404,
            "booking_not_found",
            "This booking does not exist."
          );
        }
        assertValidTimeZone(existing.timezone);
        const today = todayInTz(existing.timezone);

        // One atomic, conditional update: ownership and cancellable status
        // are enforced by the filter itself, so a racing cancel can never
        // double-apply and no read-then-write window exists.
        const cancelled = await db.collection("bookings").findOneAndUpdate(
          cancelFilter(bookingId, customerId, today),
          { $set: { status: "cancelled", updatedAt: new Date() } },
          { returnDocument: "after" }
        );

        if (cancelled) {
          return res.status(200).json({ booking: toBookingDto(cancelled) });
        }

        // The filter missed: re-read to tell "already settled" from "too
        // late to cancel" (or a booking that vanished in between).
        const current = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        throw cancelFailure(current, customerIdHex, today);
      } catch (error) {
        return sendFailure(res, "Failed to cancel booking", error);
      }
    }
  );

  return router;
}

/** The booking as the client sees it: no customer or owner ids. */
function toBookingDto(document) {
  return {
    id: document._id.toHexString(),
    vehicleId: document.vehicleId,
    rentalType: document.rentalType,
    status: document.status,
    pickupDate: document.pickupDate,
    returnDate: document.returnDate,
    days: document.days,
    timezone: document.timezone,
    unitPrice: document.unitPrice,
    totalPrice: document.totalPrice,
    currency: document.currency,
    createdAt: document.createdAt,
  };
}

/**
 * Render a failure as the standard envelope. `HttpError` is a rule
 * rejection the caller can act on; a transient transaction error that
 * survived the driver's own retries means contention we could not settle;
 * everything else is unexpected and logged in full.
 */
function sendFailure(res, context, error) {
  if (error instanceof HttpError) {
    return res
      .status(error.status)
      .json({ error: error.error, message: error.message });
  }

  const transient =
    (typeof error?.hasErrorLabel === "function" &&
      error.hasErrorLabel("TransientTransactionError")) ||
    error?.code === 112;

  if (transient) {
    console.error(`${context}: transaction did not settle:`, error);
    return res.status(500).json({
      error: "internal_error",
      message: "The request was contended. Please try again.",
    });
  }

  console.error(`${context}:`, error);
  return res.status(500).json({
    error: "internal_error",
    message: "Something went wrong. Please try again.",
  });
}
