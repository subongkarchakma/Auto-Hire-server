import { Router } from "express";
import { ObjectId } from "mongodb";

import {
  HttpError,
  assertApprovableTime,
  assertNotOwner,
  assertRentalType,
  assertVehicleAvailable,
  assertValidTimeZone,
  calculatePrice,
  cancelFailure,
  cancelFilter,
  decisionFailure,
  decisionFilter,
  overlapQuery,
  payFailure,
  payFilter,
  payOutcome,
  todayInTz,
  validateBookingInput,
  validateDateRange,
} from "../lib/booking-rules.js";

/**
 * Booking endpoints, mounted at `/api/bookings`.
 *
 * The create and cancel routes require `requireRole("customer")`; the
 * approve and reject routes require `requireRole("owner")`, so each side
 * of the marketplace drives only its own flow. Every decision — role,
 * ownership, price, dates, availability, status — is made here against the
 * database and the verified token. The request body only ever says *which*
 * vehicle, *which* rental type and *which* dates (approve/reject take no
 * body at all).
 *
 * Creation runs inside a transaction that increments the vehicle's
 * `bookingVersion`. Two concurrent bookings of the same vehicle collide on
 * that increment: the loser's transaction retries, re-runs the overlap
 * check against a snapshot that now contains the winner's booking, and
 * answers 409 instead of double-booking. `withTransaction` retries
 * transient errors internally; anything still transient afterwards is
 * logged and reported as 500 (see `sendFailure`).
 *
 * Status transitions (cancel, approve, reject) are deliberately *not*
 * transactional: each is one conditional `findOneAndUpdate` whose filter
 * carries ownership and the expected status, so racing writers settle on
 * a single winner and losers map to 404/409 through the re-read helpers.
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

  /**
   * `POST /:id/approve` — the owner accepts a pending request.
   *
   * Authorization is two-layered: the role gate keeps non-owners out, and
   * the atomic filter (`decisionFilter`) carries the owner id snapshotted
   * onto the booking plus `status: "pending"`, so a booking another owner
   * holds simply does not match (404, no id enumeration) and a booking
   * someone already settled can never be transitioned twice.
   *
   * The pre-reads below only decide *whether* to attempt that write —
   * they never carry the decision. Availability is re-checked here exactly
   * as `BLOCKING_STATUSES` promises: the overlap query excludes this
   * booking (it blocks its own range by design), the vehicle must still be
   * bookable on the requested pickup date, and approval stops at the
   * pickup day. Price is never recomputed — it is a snapshot from creation.
   *
   * No transaction: approval only relabels the booking within
   * `BLOCKING_STATUSES`, so it can neither release dates nor let a
   * concurrent creation slip past the overlap check (creation sees this
   * booking as `pending` or `approved` — both block). The conditional
   * update settles every status race on its own.
   */
  router.post(
    "/:id/approve",
    requireAuth,
    requireRole("owner"),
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
        const ownerIdHex = req.user.id;
        const ownerId = new ObjectId(ownerIdHex);

        // Read first: proves the booking exists and belongs to this owner
        // before anything is written, and supplies the snapshotted dates
        // the availability re-checks work against.
        const existing = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        if (!existing || String(existing.ownerId) !== ownerIdHex) {
          throw new HttpError(
            404,
            "booking_not_found",
            "This booking does not exist."
          );
        }
        assertValidTimeZone(existing.timezone);
        assertApprovableTime(
          existing.pickupDate,
          todayInTz(existing.timezone)
        );

        const vehicle = await db
          .collection("vehicles")
          .findOne({ _id: existing.vehicleId });
        if (!vehicle) {
          throw new HttpError(
            404,
            "vehicle_not_found",
            "This vehicle does not exist."
          );
        }
        assertVehicleAvailable(vehicle, existing.pickupDate);

        const clash = await db.collection("bookings").findOne(
          overlapQuery(
            existing.vehicleId,
            existing.pickupDate,
            existing.returnDate,
            bookingId
          )
        );
        if (clash) {
          throw new HttpError(
            409,
            "dates_unavailable",
            "These dates overlap an existing booking for this vehicle."
          );
        }

        const approved = await db.collection("bookings").findOneAndUpdate(
          decisionFilter(bookingId, ownerId),
          { $set: { status: "approved", updatedAt: new Date() } },
          { returnDocument: "after" }
        );
        if (approved) {
          return res.status(200).json({ booking: toBookingDto(approved) });
        }

        // The filter missed: re-read to tell "not this owner's booking"
        // from "already settled" (or a booking that vanished in between).
        const current = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        throw decisionFailure(current, ownerIdHex);
      } catch (error) {
        return sendFailure(res, "Failed to approve booking", error);
      }
    }
  );

  /**
   * `POST /:id/reject` — the owner declines a pending request.
   *
   * Same two-layer authorization and the same single conditional update
   * as approve. No availability re-check is needed to *release* dates:
   * `rejected` is outside `BLOCKING_STATUSES`, so the range becomes
   * bookable again the moment this one write lands — there is no separate
   * unlock step that could be skipped or double-applied.
   */
  router.post(
    "/:id/reject",
    requireAuth,
    requireRole("owner"),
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
        const ownerIdHex = req.user.id;
        const ownerId = new ObjectId(ownerIdHex);

        const existing = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        if (!existing || String(existing.ownerId) !== ownerIdHex) {
          throw new HttpError(
            404,
            "booking_not_found",
            "This booking does not exist."
          );
        }
        assertValidTimeZone(existing.timezone);

        const rejected = await db.collection("bookings").findOneAndUpdate(
          decisionFilter(bookingId, ownerId),
          { $set: { status: "rejected", updatedAt: new Date() } },
          { returnDocument: "after" }
        );
        if (rejected) {
          return res.status(200).json({ booking: toBookingDto(rejected) });
        }

        const current = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        throw decisionFailure(current, ownerIdHex);
      } catch (error) {
        return sendFailure(res, "Failed to reject booking", error);
      }
    }
  );

  /**
   * `POST /:id/pay` — settle an approved booking through the simulated
   * payment flow (M10, D2). The request body is never read: the outcome
   * comes solely from the booking's current `payment.status` in the
   * database, so the browser has no channel to influence it.
   *
   * Authorization mirrors cancel: the role gate keeps non-customers out,
   * and the pre-read proves the booking exists and is the caller's before
   * anything is written. The D1 gates (approved, strictly before the
   * pickup day) and the not-already-paid check are applied here *and*
   * encoded in `payFilter`, so a race between this read and the write is
   * settled by the conditional update itself.
   *
   * Exactly one conditional `findOneAndUpdate` per request — the filter
   * carries the exact expected payment state (`absent` for a first
   * attempt, `failed` for a retry), which is what makes the decline
   * unavoidable and the retry succeed. No transactions, no second write:
   * a miss is classified against a single re-read (`payFailure`) and
   * either answered with the current state (200, no write) or the
   * matching error. `paid` is terminal — every later attempt is 409.
   */
  router.post(
    "/:id/pay",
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

        // Read first: proves the booking exists and belongs to this
        // customer before anything is written, and supplies the booking's
        // own timezone for the D1 "before pickup day" gate.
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

        // D1 gates in approved order: ownership above, approved, strictly
        // before the pickup day, then not already paid. Each is re-checked
        // by `payFilter`, so none of these pre-reads carries the decision.
        if (existing.status !== "approved") {
          throw new HttpError(
            409,
            "not_approved",
            `A ${existing.status} booking cannot be paid.`
          );
        }
        if (existing.pickupDate <= today) {
          throw new HttpError(
            409,
            "too_late_to_pay",
            "Approved bookings can only be paid before the pickup day."
          );
        }

        // The D2 outcome rule: derived from the observed payment state
        // alone, never from the id, `attempts`, or anything the client
        // sent. `already_paid` is terminal, so it is answered here
        // without even attempting a write.
        const outcome = payOutcome(existing.payment?.status);
        if (outcome === "already_paid") {
          throw new HttpError(
            409,
            "already_paid",
            "This booking is already paid."
          );
        }

        // The single conditional write of the whole request. The first
        // attempt creates the payment subdocument with `attempts: 1` and
        // `simulated: true`; the retry sets `paid`, stamps `paidAt` and
        // atomically `$inc`s `attempts` to 2 — all in one operation.
        const now = new Date();
        const decline = outcome === "decline";
        const settled = await db.collection("bookings").findOneAndUpdate(
          payFilter(
            bookingId,
            customerId,
            today,
            decline ? "absent" : "failed"
          ),
          decline
            ? {
                $set: {
                  payment: {
                    status: "failed",
                    attempts: 1,
                    simulated: true,
                  },
                  updatedAt: now,
                },
              }
            : {
                $set: {
                  "payment.status": "paid",
                  "payment.paidAt": now,
                  updatedAt: now,
                },
                $inc: { "payment.attempts": 1 },
              },
          { returnDocument: "after" }
        );

        if (settled) {
          return res.status(200).json({ booking: toBookingDto(settled) });
        }

        // The filter missed: re-read once and classify without writing
        // again — a concurrent attempt already made the transition this
        // request was attempting, or a precondition broke in between.
        const current = await db
          .collection("bookings")
          .findOne({ _id: bookingId });
        const failure = payFailure(current, customerIdHex, today);
        if (failure) {
          throw failure;
        }
        return res.status(200).json({ booking: toBookingDto(current) });
      } catch (error) {
        return sendFailure(res, "Failed to pay for booking", error);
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
    // Simulated payment state (M10/D4): absent until the first attempt,
    // so new bookings simply omit the key.
    payment: document.payment
      ? {
          status: document.payment.status,
          attempts: document.payment.attempts,
          simulated: document.payment.simulated,
          paidAt: document.payment.paidAt,
        }
      : undefined,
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
