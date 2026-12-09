/**
 * Pure booking rules: request shapes, date validation, availability,
 * ownership and pricing.
 *
 * No database or HTTP imports — every function takes plain values and
 * either returns a normalized result or throws `HttpError`, which the
 * bookings route renders as the standard `{ error, message }` envelope.
 * Keeping the rules apart from the route leaves the transaction code as a
 * straight sequence of checks.
 *
 * The client only ever supplies `vehicleId`, `rentalType`, `pickupDate`
 * and `returnDate`. Prices, statuses, `ownerId` and `customerId` are
 * always taken from the database and the verified token.
 */

/** A failure the route should render as its JSON error envelope. */
export class HttpError extends Error {
  constructor(status, error, message) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

/** Longest rental we accept, in days. */
export const MAX_RENTAL_DAYS = 90;

/** Shortest rental per rental type, in days. */
const MIN_RENTAL_DAYS = { daily: 1, weekly: 7, monthly: 30 };

/** Days one priced unit covers, per rental type. */
const UNIT_DAYS = { daily: 1, weekly: 7, monthly: 30 };

/** Where each rental type's stored rate lives on the vehicle document. */
const PRICE_FIELDS = {
  daily: "pricePerDay",
  weekly: "pricePerWeek",
  monthly: "pricePerMonth",
};

/**
 * Statuses that hold a vehicle's dates. `pending` blocks alongside
 * `approved` so two customers cannot request the same range; approval
 * re-checks availability first (see the approve route), catching anything
 * that changed between request and approval. Rejection leaves this set, so
 * the range becomes bookable again — availability is derived from status
 * alone and needs no separate unlock step.
 */
export const BLOCKING_STATUSES = ["pending", "approved"];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the client-supplied part of a create request. Returns the four
 * fields the rest of the pipeline works with.
 */
export function validateBookingInput(body) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "invalid_body", "A JSON object body is required.");
  }

  const { vehicleId, rentalType, pickupDate, returnDate } = body;

  if (typeof vehicleId !== "string" || vehicleId.trim() === "") {
    throw new HttpError(400, "invalid_body", "vehicleId is required.");
  }
  if (typeof rentalType !== "string") {
    throw new HttpError(
      400,
      "invalid_rental_type",
      "rentalType must be daily, weekly or monthly."
    );
  }
  if (typeof pickupDate !== "string" || typeof returnDate !== "string") {
    throw new HttpError(
      400,
      "invalid_date",
      "pickupDate and returnDate are required."
    );
  }

  return {
    vehicleId: vehicleId.trim(),
    rentalType,
    pickupDate,
    returnDate,
  };
}

/** The rental type must be known, and the vehicle must offer it. */
export function assertRentalType(vehicle, rentalType) {
  if (!Object.hasOwn(MIN_RENTAL_DAYS, rentalType)) {
    throw new HttpError(
      400,
      "invalid_rental_type",
      "rentalType must be daily, weekly or monthly."
    );
  }
  if (
    !Array.isArray(vehicle.rentalTypes) ||
    !vehicle.rentalTypes.includes(rentalType)
  ) {
    throw new HttpError(
      400,
      "invalid_rental_type",
      `This vehicle does not offer ${rentalType} rentals.`
    );
  }
}

/**
 * Reject a missing or unrecognised IANA timezone before any date math runs.
 * A vehicle without a usable timezone is a data fault, not a client error,
 * so it fails closed with 500 rather than letting a wrong "today" through.
 */
export function assertValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone === "") {
    throw new HttpError(500, "internal_error", "The vehicle has no timezone.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new HttpError(
      500,
      "internal_error",
      "The vehicle timezone is invalid."
    );
  }
}

/** The calendar date (`YYYY-MM-DD`) right now in the given timezone. */
export function todayInTz(timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const part = (type) => parts.find((piece) => piece.type === type).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Reject anything that is not a real calendar date in `YYYY-MM-DD` form. */
function assertCalendarDate(name, value) {
  if (!DATE_PATTERN.test(value)) {
    throw new HttpError(
      400,
      "invalid_date",
      `${name} must be a date in YYYY-MM-DD form.`
    );
  }

  const [year, month, day] = value.split("-").map(Number);
  const roundTrip = new Date(Date.UTC(year, month - 1, day));

  if (
    roundTrip.getUTCFullYear() !== year ||
    roundTrip.getUTCMonth() !== month - 1 ||
    roundTrip.getUTCDate() !== day
  ) {
    throw new HttpError(
      400,
      "invalid_date",
      `${name} is not a real calendar date.`
    );
  }
}

/** Whole days from `pickupDate` to `returnDate` (both already validated). */
export function daySpan(pickupDate, returnDate) {
  return Math.round((Date.parse(returnDate) - Date.parse(pickupDate)) / DAY_MS);
}

/**
 * The date rules: real dates, no past pickup, return strictly after
 * pickup, and the agreed minimum/maximum spans. Returns the span in days.
 *
 * Dates are zero-padded ISO strings, so every comparison here is a plain
 * lexicographic compare — no timezone or DST can shift the result.
 */
export function validateDateRange({
  pickupDate,
  returnDate,
  rentalType,
  timezone,
}) {
  assertCalendarDate("pickupDate", pickupDate);
  assertCalendarDate("returnDate", returnDate);

  if (pickupDate < todayInTz(timezone)) {
    throw new HttpError(
      400,
      "pickup_in_past",
      "The pickup date cannot be in the past."
    );
  }
  if (returnDate <= pickupDate) {
    throw new HttpError(
      400,
      "invalid_range",
      "The return date must be after the pickup date."
    );
  }

  const days = daySpan(pickupDate, returnDate);

  if (days > MAX_RENTAL_DAYS) {
    throw new HttpError(
      400,
      "range_too_long",
      `Rentals are limited to ${MAX_RENTAL_DAYS} days.`
    );
  }
  if (days < MIN_RENTAL_DAYS[rentalType]) {
    const minimum = MIN_RENTAL_DAYS[rentalType];
    throw new HttpError(
      400,
      "range_too_short",
      `${rentalType} rentals need at least ${minimum} ${
        minimum === 1 ? "day" : "days"
      }.`
    );
  }

  return days;
}

/**
 * The listing must be bookable now: switched on, and — when an
 * `availableFrom` date is configured — not before it. A malformed
 * `availableFrom` is a data fault and fails closed.
 */
export function assertVehicleAvailable(vehicle, pickupDate) {
  if (vehicle.available !== true) {
    throw new HttpError(
      409,
      "vehicle_unavailable",
      "This vehicle is not available for booking."
    );
  }

  if (vehicle.availableFrom != null) {
    if (typeof vehicle.availableFrom !== "string") {
      throw new HttpError(
        500,
        "internal_error",
        "The vehicle availability date is invalid."
      );
    }
    if (pickupDate < vehicle.availableFrom) {
      throw new HttpError(
        409,
        "vehicle_unavailable",
        `This vehicle is available from ${vehicle.availableFrom}.`
      );
    }
  }
}

/** An owner cannot rent their own listing. */
export function assertNotOwner(vehicle, customerId) {
  if (String(vehicle.ownerId) === customerId) {
    throw new HttpError(
      403,
      "owner_cannot_book",
      "You cannot book your own vehicle."
    );
  }
}

/**
 * Price from the stored vehicle record, never the request. A missing or
 * nonsensical stored rate is a data fault: fail closed with 500 instead of
 * booking at a guessed price. `totalPrice` = stored rate × whole units
 * (`ceil(days / unit days)` per rental type).
 */
export function calculatePrice(vehicle, rentalType, days) {
  const unitPrice = vehicle[PRICE_FIELDS[rentalType]];

  if (
    typeof unitPrice !== "number" ||
    !Number.isFinite(unitPrice) ||
    unitPrice <= 0
  ) {
    throw new HttpError(500, "internal_error", "The vehicle price is invalid.");
  }
  if (typeof vehicle.currency !== "string" || vehicle.currency === "") {
    throw new HttpError(500, "internal_error", "The vehicle currency is missing.");
  }

  const units = Math.ceil(days / UNIT_DAYS[rentalType]);

  return {
    unitPrice,
    units,
    totalPrice: unitPrice * units,
    currency: vehicle.currency,
  };
}

/**
 * Overlap query: half-open ranges `[pickup, return)`, so a vehicle
 * returning on the pickup day is free to rent again that day. Only
 * blocking statuses hold dates (see `BLOCKING_STATUSES`).
 *
 * `excludeId` lets the approve route re-check availability while ignoring
 * the booking being decided on (it blocks its own range by design). Left
 * undefined — as every M9.1 caller leaves it — the query is unchanged.
 */
export function overlapQuery(vehicleId, pickupDate, returnDate, excludeId) {
  return {
    vehicleId,
    status: { $in: BLOCKING_STATUSES },
    pickupDate: { $lt: returnDate },
    returnDate: { $gt: pickupDate },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  };
}

/**
 * Approval is only valid strictly before the pickup day: once the pickup
 * day has arrived the rental has effectively started, so the owner's only
 * remaining option is rejection. Dates are plain `YYYY-MM-DD` strings, so
 * the comparison is lexicographic (see `validateDateRange`).
 */
export function assertApprovableTime(pickupDate, today) {
  if (pickupDate <= today) {
    throw new HttpError(
      409,
      "too_late_to_approve",
      "Approved bookings must be accepted before the pickup day."
    );
  }
}

/**
 * The atomic decision filter: the booking must be the caller's (the owner
 * id snapshotted from the vehicle at creation) and still be pending.
 * Ownership and status are therefore enforced by the filter itself, so a
 * racing decision can never double-apply and no read-then-write window
 * exists — the same shape as `cancelFilter`.
 */
export function decisionFilter(bookingId, ownerId) {
  return {
    _id: bookingId,
    ownerId,
    status: "pending",
  };
}

/**
 * Explain why a decision did not match, against a fresh read of the
 * booking: a booking another owner holds does not exist as far as this
 * caller knows (404, no id enumeration), and an already-settled booking is
 * a conflict rather than a retry.
 */
export function decisionFailure(booking, ownerId) {
  if (!booking || String(booking.ownerId) !== ownerId) {
    return new HttpError(
      404,
      "booking_not_found",
      "This booking does not exist."
    );
  }
  return new HttpError(
    409,
    "invalid_status",
    "This booking is no longer pending."
  );
}

/**
 * The atomic cancel filter: the booking must be the caller's and still be
 * cancellable — `pending` at any time, `approved` only strictly before the
 * pickup day (same-day would race the handover) — and must not already be
 * settled (`payment.status: "paid"` is excluded; an absent or `failed`
 * payment leaves the booking cancellable). The single update that uses
 * this filter is therefore all the authorization the cancel needs.
 */
export function cancelFilter(bookingId, customerId, today) {
  return {
    _id: bookingId,
    customerId,
    "payment.status": { $ne: "paid" },
    $or: [
      { status: "pending" },
      { status: "approved", pickupDate: { $gt: today } },
    ],
  };
}

/**
 * Explain why a cancel attempt did not match, against a fresh read of the
 * booking: a booking someone else owns does not exist as far as this
 * caller knows (404, no id enumeration), a settled payment is a conflict
 * rather than a retry (`payment_settled`, D3 — `failed` never reaches
 * here, so a declined payment stays cancellable), and an already-settled
 * booking is a conflict rather than a retry.
 */
export function cancelFailure(booking, customerId, today) {
  if (!booking || String(booking.customerId) !== customerId) {
    return new HttpError(
      404,
      "booking_not_found",
      "This booking does not exist."
    );
  }
  if (booking.payment?.status === "paid") {
    return new HttpError(
      409,
      "payment_settled",
      "This booking is paid and can no longer be cancelled."
    );
  }
  if (booking.status !== "pending" && booking.status !== "approved") {
    return new HttpError(
      409,
      "invalid_status",
      `A ${booking.status} booking cannot be cancelled.`
    );
  }
  // Only reachable for `approved` with pickup today or earlier.
  return new HttpError(
    409,
    "too_late_to_cancel",
    "Approved bookings can only be cancelled before the pickup day."
  );
}

/**
 * The D2 outcome rule: a pure three-way lookup on the booking's current
 * `payment.status` — never the booking id, never `attempts`, never
 * randomness or the clock. The same state always produces the same
 * outcome, which is what makes the simulation reproducible and
 * testable: a booking's first attempt always declines, a declined
 * payment always succeeds on retry, and `paid` is terminal.
 *
 * A payment state outside the D4 enum (`failed`/`paid`) is a data fault
 * and fails closed, like every other malformed persisted value here.
 */
export function payOutcome(paymentStatus) {
  if (paymentStatus == null) return "decline";
  if (paymentStatus === "failed") return "succeed";
  if (paymentStatus === "paid") return "already_paid";
  throw new HttpError(500, "internal_error", "The payment state is invalid.");
}

/**
 * The atomic pay filter: the booking must be the caller's, still
 * `approved`, still strictly before the pickup day (D1), and its payment
 * state must be exactly the one the attempt was derived from — absent
 * for a first attempt, `failed` for a retry. Ownership, D1 gating and
 * the expected state are therefore all enforced by the filter itself, so
 * a racing payment can never double-apply, a request can never skip the
 * decline, and no read-then-write window exists — the same shape as
 * `cancelFilter`.
 */
// export function payFilter(bookingId, customerId, today, expectedPayment) {
//   return {
//     _id: bookingId,
//     customerId,
//     status: "approved",
//     pickupDate: { $gt: today },
//     ...(expectedPayment === "absent"
//       ? { payment: { $exists: false } }
//       : { "payment.status": expectedPayment }),
//   };
// }

/**
 * Explain why a pay attempt did not match, against a single re-read
 * (never a second write): a booking someone else holds does not exist
 * as far as this caller knows (404, no id enumeration); a settled
 * payment is a conflict rather than a retry (`already_paid`); a booking
 * whose precondition broke between read and write returns the matching
 * D1 classification (`not_approved`, `too_late_to_pay`).
 *
 * Returns `null` only when the observed payment state is `failed` (or
 * still absent) with every precondition intact: the caller responds 200
 * with the current booking and performs no write — the concurrent
 * attempt already recorded the transition this request was making.
 * Under the forward-only state machine (`absent → failed → paid`) the
 * absent case is unreachable in practice; returning the observed state
 * needs no extra error code and can never lie about the database.
 */
export function payFailure(booking, customerId, today) {
  if (!booking || String(booking.customerId) !== customerId) {
    return new HttpError(
      404,
      "booking_not_found",
      "This booking does not exist."
    );
  }
  if (booking.payment != null && booking.payment.status === "paid") {
    return new HttpError(
      409,
      "already_paid",
      "This booking is already paid."
    );
  }
  if (booking.payment != null && booking.payment.status !== "failed") {
    return new HttpError(500, "internal_error", "The payment state is invalid.");
  }
  if (booking.status !== "approved") {
    return new HttpError(
      409,
      "not_approved",
      `A ${booking.status} booking cannot be paid.`
    );
  }
  // Only reachable for `approved` with pickup today or earlier.
  if (booking.pickupDate <= today) {
    return new HttpError(
      409,
      "too_late_to_pay",
      "Approved bookings can only be paid before the pickup day."
    );
  }
  return null;
}
