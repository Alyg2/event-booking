# Project idea: event booking app (working name: [pick a name])

## What it is
A web app where anyone can create an event with a limited number of seats
(a workshop, a meetup, a football match, a class) and other people can book
a seat. Think a simple version of Eventbrite or Meetup. Tickets are free in v1.

## Why I'm building it
It's a portfolio project to prove I can build and deploy a real, production-quality
app and explain the system design behind it in an interview. Quality matters more
than number of features. I want to finish v1 in about 10 days.

## Users and roles
- Visitor (not logged in): can browse and view public events.
- Attendee (logged in): can book a seat, cancel a booking, see "my bookings".
- Organizer (logged in): can create, edit and cancel their own events, and see
  who has booked. An organizer can only manage their own events.

## Core features for v1
1. Sign up and log in (email + password).
2. Organizers create events: title, description, date/time, location, total seats.
3. Event list with pagination and simple filters (upcoming, by date).
4. Event page showing seats left, updating live as people book.
5. Book a seat and cancel a booking. One booking per person per event.
6. "My bookings" page for attendees, "My events" page for organizers with attendee list.

## The key technical challenge
Seats are limited. If two people try to book the last seat at the same moment,
exactly one must succeed. No overbooking, ever. Booking must also be safe to
retry: if the request times out and the app retries, the user must not end up
with two bookings.

## Technical requirements
- Stack: TypeScript, Node.js + Express API, React front end, PostgreSQL, Redis.
- REST API under /v1 with consistent JSON errors and correct status codes.
- Auth: passwords hashed with bcrypt; JWT access tokens + refresh tokens
  in HttpOnly cookies.
- Authorization checked on the server (authentication + ownership; no roles
  in v1: anyone logged in can both organize and attend).
- Booking done in a database transaction that prevents overbooking.
- Idempotency key on the booking endpoint.
- Live seat count on the event page via Server-Sent Events (SSE), fanned out
  across API instances with Redis pub/sub.
- Event list cached in Redis (cache-aside, invalidated when an event changes).
- Rate limiting on login and booking; input validation on every endpoint.
- /health endpoint that checks the database.
- Automated tests, run in CI (GitHub Actions) on every push.
- Deployed on a real domain with HTTPS; secrets in environment variables.
- README with screenshots, architecture diagram and a demo account.
- A short design doc explaining trade-offs and what I'd change at 100x users.

## Out of scope for v1 (mention in design doc as next steps)
Paid tickets (Stripe), waitlist with automatic promotion, email notifications,
Google login, image uploads, mobile app.

## Open questions to grill me on
- What happens to bookings when an organizer cancels or edits an event
  (for example, lowers the seat count below the number already booked)?
- Can people book events that have already started?
- Should attendee lists be visible to other attendees?
- How exactly should the "last seat" race be handled in the database?
