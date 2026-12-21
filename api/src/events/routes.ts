import express from "express";
import { requireAuth, userIdOf } from "../auth/middleware.js";
import type { AuthService } from "../auth/service.js";
import { AppError } from "../errors.js";
import { parse } from "../validation.js";
import { createEventSchema, eventIdSchema } from "./schemas.js";
import type { EventsService } from "./service.js";

const eventNotFound = () => new AppError(404, "EVENT_NOT_FOUND", "Event not found");

export function eventsRouter({
  events,
  auth,
  now,
}: {
  events: EventsService;
  auth: AuthService;
  now: () => Date;
}): express.Router {
  const router = express.Router();
  const createSchema = createEventSchema(now);

  // Any logged-in user can organize. The organizer is whoever the access
  // token says, never a field in the body. (Rate limit: issue 017.)
  router.post("/events", requireAuth(auth), async (req, res) => {
    const input = parse(createSchema, req.body);
    const event = await events.create(userIdOf(req), input);
    // 201 Created + Location: where the new resource lives.
    res.status(201).location(`/v1/events/${event.id}`).json(event);
  });

  // Public: no token needed.
  router.get("/events/:id", async (req, res) => {
    const event = await events.getOne(parse(eventIdSchema, req.params.id));
    if (!event) throw eventNotFound();
    res.json(event);
  });

  return router;
}
