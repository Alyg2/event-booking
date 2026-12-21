import express from "express";
import { z } from "zod";
import { requireAuth, userIdOf } from "../auth/middleware.js";
import type { AuthService } from "../auth/service.js";
import { eventIdSchema } from "../events/schemas.js";
import { parse } from "../validation.js";
import { bookingFingerprint, parseIdempotencyKey } from "./idempotency.js";
import { listMyBookingsQuerySchema } from "./schemas.js";
import { bookingNotFound, type BookingsService } from "./service.js";

// A booking id has the same shape as an event id: a positive int4.
const bookingIdSchema = eventIdSchema;

// Booking takes no fields: any field is a 400, rather than silently ignored
// (a client sending {"seats": 2} should learn it booked one).
const noBodySchema = z.strictObject({});

export function bookingsRouter({ bookings, auth }: { bookings: BookingsService; auth: AuthService }): express.Router {
  const router = express.Router();

  // Book one seat. The user is whoever the access token says; there is no
  // body. Requires an Idempotency-Key header; a repeat of a key gets the
  // stored response. 201 + Location; 400 IDEMPOTENCY_KEY_REQUIRED /
  // VALIDATION_FAILED, 401, 404 EVENT_NOT_FOUND, 409 EVENT_FULL /
  // EVENT_CANCELLED / EVENT_STARTED / ALREADY_BOOKED, 422
  // IDEMPOTENCY_KEY_REUSED. (Rate limit: issue 017.)
  // requireAuth runs first: keys belong to a user, so we need to know who.
  router.post("/events/:id/bookings", requireAuth(auth), async (req, res) => {
    const key = parseIdempotencyKey(req.get("Idempotency-Key"));
    const eventId = parse(eventIdSchema, req.params.id);
    // No body (or an empty one, {}); the request's meaning is all in the
    // path. Without a JSON Content-Type, express.json leaves req.body
    // undefined.
    const body = parse(noBodySchema, req.body ?? {});
    const { status, booking } = await bookings.book(userIdOf(req), eventId, {
      key,
      requestHash: bookingFingerprint(eventId, body),
    });
    res.status(status).location(`/v1/bookings/${booking.id}`).json(booking);
  });

  // Owner only. Someone else's booking is a 404, exactly like a missing
  // one: a 403 would tell a stranger "this booking exists", and a booking
  // reveals who is going where.
  router.get("/bookings/:id", requireAuth(auth), async (req, res) => {
    const booking = await bookings.getOwn(userIdOf(req), parse(bookingIdSchema, req.params.id));
    if (!booking) throw bookingNotFound();
    res.json(booking);
  });

  // Cancel my booking (an action on a resource: POST .../cancel, like
  // cancelling an event). 200 with the cancelled booking, also for a repeat
  // (idempotent); 400, 401, 404 BOOKING_NOT_FOUND (unknown or not yours),
  // 409 EVENT_CANCELLED / EVENT_STARTED. No body.
  router.post("/bookings/:id/cancel", requireAuth(auth), async (req, res) => {
    const booking = await bookings.cancel(userIdOf(req), parse(bookingIdSchema, req.params.id));
    res.json(booking);
  });

  // Do I hold a booking for this event? For the event page, so it can show
  // "Cancel booking" instead of "Book", also after a reload. Always 200
  // with { booking } (null when none): "no booking" is a normal answer, not
  // an error, and a 404 would be confused with "no such event" (which IS a
  // 404 EVENT_NOT_FOUND). A separate, authenticated endpoint keeps the
  // public GET /v1/events/:id free of per-user data.
  router.get("/events/:id/bookings/mine", requireAuth(auth), async (req, res) => {
    const booking = await bookings.activeForEvent(userIdOf(req), parse(eventIdSchema, req.params.id));
    res.json({ booking });
  });

  // My bookings: ?when=upcoming (default) or past, cursor paging. Always
  // the caller's own bookings: the user id comes from the token, and the
  // query has no user parameter at all. 200 { data, nextCursor }; 400
  // VALIDATION_FAILED / INVALID_CURSOR, 401.
  router.get("/me/bookings", requireAuth(auth), async (req, res) => {
    res.json(await bookings.listMine(userIdOf(req), parse(listMyBookingsQuerySchema, req.query)));
  });

  return router;
}
