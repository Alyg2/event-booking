import express from "express";
import { requireAuth, userIdOf } from "../auth/middleware.js";
import type { AuthService } from "../auth/service.js";
import { eventIdSchema } from "../events/schemas.js";
import { parse } from "../validation.js";
import { bookingNotFound, type BookingsService } from "./service.js";

// A booking id has the same shape as an event id: a positive int4.
const bookingIdSchema = eventIdSchema;

export function bookingsRouter({ bookings, auth }: { bookings: BookingsService; auth: AuthService }): express.Router {
  const router = express.Router();

  // Book one seat. The user is whoever the access token says; there is no
  // body. 201 + Location; 400, 401, 404 EVENT_NOT_FOUND, 409 EVENT_FULL /
  // EVENT_CANCELLED / EVENT_STARTED / ALREADY_BOOKED. (Idempotency-Key:
  // issue 013. Rate limit: issue 017.)
  router.post("/events/:id/bookings", requireAuth(auth), async (req, res) => {
    const booking = await bookings.book(userIdOf(req), parse(eventIdSchema, req.params.id));
    res.status(201).location(`/v1/bookings/${booking.id}`).json(booking);
  });

  // Owner only. Someone else's booking is a 404, exactly like a missing
  // one: a 403 would tell a stranger "this booking exists", and a booking
  // reveals who is going where.
  router.get("/bookings/:id", requireAuth(auth), async (req, res) => {
    const booking = await bookings.getOwn(userIdOf(req), parse(bookingIdSchema, req.params.id));
    if (!booking) throw bookingNotFound();
    res.json(booking);
  });

  return router;
}
