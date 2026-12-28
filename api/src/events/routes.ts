import express from "express";
import { requireAuth, requireVerifiedEmail, userIdOf } from "../auth/middleware.js";
import type { AuthService } from "../auth/service.js";
import type { LiveUpdates } from "../live.js";
import { rateLimit, type RateLimitDeps } from "../rate-limit.js";
import { parse } from "../validation.js";
import {
  createEventSchema,
  editEventSchema,
  eventIdSchema,
  listAttendeesQuerySchema,
  listEventsQuerySchema,
  listMyEventsQuerySchema,
} from "./schemas.js";
import { eventNotFound, type EventsService } from "./service.js";

export function eventsRouter({
  events,
  auth,
  now,
  limits,
  live,
}: {
  events: EventsService;
  auth: AuthService;
  now: () => Date;
  limits: RateLimitDeps;
  live: LiveUpdates;
}): express.Router {
  const router = express.Router();
  // 10 new events per user per hour (PRD): the public demo has no
  // moderation, so this bounds how much one account can spam the list.
  // Keyed by user id, so it runs after requireAuth. Every request counts,
  // invalid ones (400) included.
  const createPerUser = rateLimit(limits, {
    name: "event-create-user",
    limit: 10,
    windowSeconds: 60 * 60,
    key: (req) => String(userIdOf(req)),
  });
  const createSchema = createEventSchema(now);
  const editSchema = editEventSchema(now);

  // Anyone with a confirmed email address can organize. The organizer is
  // whoever the access token says, never a field in the body. The checks, in
  // order: 401, 429 RATE_LIMITED after 10 an hour (every request counts), 403
  // EMAIL_NOT_VERIFIED, 400.
  router.post("/events", requireAuth(auth), createPerUser, requireVerifiedEmail(auth), async (req, res) => {
    const input = parse(createSchema, req.body);
    const event = await events.create(userIdOf(req), input);
    // 201 Created + Location: where the new resource lives.
    res.status(201).location(`/v1/events/${event.id}`).json(event);
  });

  // Public: the event list, upcoming by default, one page at a time.
  // 200 { data, nextCursor }; 400 VALIDATION_FAILED or INVALID_CURSOR.
  // Served from the Redis list cache when possible (issue 019): seatsLeft
  // here may be up to 30 s old; the event page is live.
  router.get("/events", async (req, res) => {
    res.json(await events.listPublic(parse(listEventsQuerySchema, req.query)));
  });

  // Public: no token needed.
  router.get("/events/:id", async (req, res) => {
    const event = await events.getOne(parse(eventIdSchema, req.params.id));
    if (!event) throw eventNotFound();
    res.json(event);
  });

  // Public: live seat count for one event, as Server-Sent Events. Each
  // message is { eventId, version, seatsLeft, status, title, location,
  // startsAt } (see live.ts), sent after a
  // change commits, plus a ": ping" comment every 25 s. The existence check
  // comes first, while this is still a normal request, so an unknown event
  // gets the usual JSON 404 (EventSource then gives up instead of retrying).
  router.get("/events/:id/stream", async (req, res) => {
    const id = parse(eventIdSchema, req.params.id);
    if (!(await events.getOne(id))) throw eventNotFound();
    live.openStream(id, res);
  });

  // The caller's own events, cancelled and past ones included, newest
  // start first. 200 { data, nextCursor }; 400; 401.
  router.get("/me/events", requireAuth(auth), async (req, res) => {
    res.json(await events.listMine(userIdOf(req), parse(listMyEventsQuerySchema, req.query)));
  });

  // Owner only. An action on the event, so a POST to a sub-path rather
  // than DELETE: the event isn't deleted, its status changes. Idempotent:
  // a repeat is 200 with the same state. 401, 403, 404, 409 EVENT_STARTED.
  router.post("/events/:id/cancel", requireAuth(auth), async (req, res) => {
    res.json(await events.cancel(parse(eventIdSchema, req.params.id), userIdOf(req)));
  });

  // Owner only. PATCH, not PUT: the body holds only the fields to change.
  // 200 with the updated event; 400, 401, 403, 404, 409 EVENT_CANCELLED /
  // EVENT_STARTED / SEATS_BELOW_BOOKED. Last write wins (no optimistic
  // locking in v1). The id is validated before the body.
  router.patch("/events/:id", requireAuth(auth), async (req, res) => {
    const id = parse(eventIdSchema, req.params.id);
    res.json(await events.edit(id, userIdOf(req), parse(editSchema, req.body)));
  });

  // Owner only: who has booked, oldest booking first, one page at a time.
  // 200 { data, nextCursor }; 400; 401; 403 (not the organizer); 404.
  // The id is validated before the query.
  router.get("/events/:id/attendees", requireAuth(auth), async (req, res) => {
    const id = parse(eventIdSchema, req.params.id);
    res.json(await events.listAttendees(id, userIdOf(req), parse(listAttendeesQuerySchema, req.query)));
  });

  return router;
}
