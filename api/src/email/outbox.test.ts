import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../logger.js";
import { TEST_APP_URL, useTestApp } from "../testing/app.js";
import { createEmailSender } from "./create.js";
import { createEmailOutbox, RETRY_DELAYS_SECONDS, type EmailOutbox } from "./outbox.js";
import type { Email, EmailSender } from "./sender.js";

// The worker that empties the outbox: claiming, retrying, giving up, stopping.
// Real Postgres, no real waiting: time is in the data (due_at), and the
// worker's own timer is faked where a test is about it.
const { db, emails, logs, createUser } = useTestApp();

const started: EmailOutbox[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(started.splice(0).map((outbox) => outbox.stop()));
});

function startOutbox(options: { sender?: EmailSender } = {}): EmailOutbox {
  const outbox = createEmailOutbox({
    db,
    emailSender: options.sender ?? emails,
    appUrl: TEST_APP_URL,
    logger: createLogger({ write: (line) => logs.push(line) }),
  });
  started.push(outbox);
  return outbox;
}

let eventId: number;
beforeEach(async () => {
  const { user } = await createUser();
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', 50) RETURNING id`,
    [user.id],
  );
  eventId = rows[0]!.id;
});

// An attendee with an email waiting for them, due `dueInSeconds` from now.
async function queueOne({ dueInSeconds = 0, attempts = 0 } = {}): Promise<string> {
  const { user } = await createUser();
  await db.query("INSERT INTO bookings (event_id, user_id) VALUES ($1, $2)", [eventId, user.id]);
  await db.query(
    `INSERT INTO email_outbox (event_id, user_id, kind, attempts, due_at)
     VALUES ($1, $2, 'event_changed', $3, now() + make_interval(secs => $4))`,
    [eventId, user.id, attempts, dueInSeconds],
  );
  return user.email;
}

async function rows() {
  const result = await db.query<{ attempts: number; seconds: number; failed: boolean }>(
    `SELECT attempts, round(extract(epoch FROM due_at - now()))::int AS seconds, failed_at IS NOT NULL AS failed
     FROM email_outbox`,
  );
  return result.rows;
}

const makeDue = () => db.query("UPDATE email_outbox SET due_at = now()");

// A sender that stops halfway, until the test lets it go on.
function blockedSender() {
  const sent: Email[] = [];
  let release = () => {};
  let begun = () => {};
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const sending = new Promise<void>((resolve) => (begun = resolve));
  const sender: EmailSender = {
    async send(email) {
      begun();
      await blocked;
      sent.push(email);
    },
  };
  return { sender, sent, sending, release };
}

describe("sending", () => {
  it("sends every row that is due, oldest first, and removes it", async () => {
    const second = await queueOne({ dueInSeconds: -10 });
    const first = await queueOne({ dueInSeconds: -20 });

    await startOutbox().wake();

    expect(emails.sent.map((email) => email.to)).toEqual([first, second]);
    expect(await rows()).toEqual([]);
  });

  it("leaves rows alone that aren't due yet", async () => {
    await queueOne({ dueInSeconds: 60 });

    await startOutbox().wake();

    expect(emails.sent).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it("two workers share the rows: each email is sent once", async () => {
    const addresses = [];
    for (let i = 0; i < 10; i += 1) addresses.push(await queueOne());

    await Promise.all([startOutbox().wake(), startOutbox().wake()]);

    expect(emails.sent.map((email) => email.to).sort()).toEqual(addresses.sort());
  });

  it("skips a row that someone else is taking at this moment, instead of waiting for it", async () => {
    await queueOne({ dueInSeconds: -20 });
    const free = await queueOne({ dueInSeconds: -10 });
    const other = await db.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM email_outbox ORDER BY due_at LIMIT 1 FOR UPDATE");

      await startOutbox().wake();

      expect(emails.sent.map((email) => email.to)).toEqual([free]);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
  });

  it("holds no transaction and no lock while an email is on its way", async () => {
    await queueOne();
    const { sender, sending, release } = blockedSender();
    const running = startOutbox({ sender }).wake();
    await sending;

    const { rows: open } = await db.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    );
    // Would throw if anyone had the row locked.
    await db.query("SELECT 1 FROM email_outbox FOR UPDATE NOWAIT");

    expect(open).toEqual([]);
    release();
    await running;
  });

  it("a change made while its email is on its way gets an email of its own", async () => {
    const address = await queueOne();
    const { sender, sent, sending, release } = blockedSender();
    const running = startOutbox({ sender }).wake();
    await sending;

    // What queueEventEmails does: throw the waiting row away, write a new one.
    const { rows: old } = await db.query<{ user_id: number }>("DELETE FROM email_outbox RETURNING user_id");
    await db.query("UPDATE events SET location = 'Park' WHERE id = $1", [eventId]);
    await db.query(
      "INSERT INTO email_outbox (event_id, user_id, kind, due_at) VALUES ($1, $2, 'event_changed', now() + interval '1 minute')",
      [eventId, old[0]!.user_id],
    );
    release();
    await running;
    expect(await rows()).toHaveLength(1);
    await makeDue();
    await startOutbox({ sender }).wake();

    expect(sent.map((email) => email.to)).toEqual([address, address]);
    expect(sent[1]?.text).toContain("Park");
  });

  it("with email off, rows are removed as if sent: nothing piles up", async () => {
    await queueOne();
    const off = createEmailSender({}, createLogger({ write: () => {} }));

    await startOutbox({ sender: off }).wake();

    expect(await rows()).toEqual([]);
  });
});

describe("a crash", () => {
  it("in the middle of sending: the row is taken again once its lease has run out", async () => {
    const address = await queueOne();
    // This sender never answers: the worker is as good as dead.
    const { sender, sending, release } = blockedSender();
    const dead = startOutbox({ sender }).wake();
    await sending;

    await startOutbox().wake();
    expect(emails.sent).toEqual([]);
    const [row] = await rows();
    expect(row?.attempts).toBe(1);
    // Longer than the 10 s after which the Brevo sender gives up.
    expect(row?.seconds).toBeGreaterThan(30);
    expect(row?.seconds).toBeLessThanOrEqual(60);

    await makeDue();
    await startOutbox().wake();
    expect(emails.sent.map((email) => email.to)).toEqual([address]);

    release();
    await dead;
  });
});

describe("a failed email", () => {
  it("is tried again later, waiting longer each time, then marked failed", async () => {
    const address = await queueOne();
    emails.failWith(new Error("Email not sent: Brevo answered 500"));
    const outbox = startOutbox();

    for (const [i, delay] of RETRY_DELAYS_SECONDS.entries()) {
      await outbox.wake();
      const [row] = await rows();
      expect(row).toMatchObject({ attempts: i + 1, failed: false });
      expect(Math.abs(row!.seconds - delay)).toBeLessThanOrEqual(2);
      await makeDue();
    }
    await outbox.wake();
    expect(await rows()).toMatchObject([{ attempts: RETRY_DELAYS_SECONDS.length + 1, failed: true }]);

    // Given up for good, even when email works again.
    emails.failWith(null);
    await makeDue();
    await outbox.wake();
    expect(emails.sent).toEqual([]);

    const lines = logs.map((line) => JSON.parse(line));
    expect(lines.filter((line) => line.level === "warn")).toHaveLength(RETRY_DELAYS_SECONDS.length);
    expect(lines.filter((line) => line.level === "error")).toHaveLength(1);
    expect(lines.at(-1)).toMatchObject({ level: "error", eventId, err: { message: "Email not sent: Brevo answered 500" } });
    expect(logs.join("\n")).not.toContain(address);
  });

  it("keeps trying for more than a day: Brevo's daily limit has to reset in between", () => {
    const total = RETRY_DELAYS_SECONDS.reduce((sum, delay) => sum + delay, 0);

    expect(total).toBeGreaterThan(24 * 60 * 60);
    expect([...RETRY_DELAYS_SECONDS].sort((a, b) => a - b)).toEqual(RETRY_DELAYS_SECONDS);
  });

  it("doesn't hold up the others", async () => {
    const bad = await queueOne({ dueInSeconds: -20 });
    const good = await queueOne({ dueInSeconds: -10 });
    const sent: string[] = [];
    const sender: EmailSender = {
      async send({ to }) {
        if (to === bad) throw new Error("Email not sent: Brevo answered 400");
        sent.push(to);
      },
    };

    await startOutbox({ sender }).wake();

    expect(sent).toEqual([good]);
    expect(await rows()).toHaveLength(1);
  });
});

describe("the timer", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it("isn't set when nothing is waiting: an idle app never touches the database", async () => {
    await startOutbox().wake();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("isn't set for rows that were given up", async () => {
    await queueOne();
    await db.query("UPDATE email_outbox SET failed_at = now()");

    await startOutbox().wake();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("is one timer, for the earliest row, however often the worker is woken", async () => {
    await queueOne({ dueInSeconds: 600 });
    const address = await queueOne({ dueInSeconds: 60 });
    const outbox = startOutbox();

    await outbox.wake();
    await Promise.all([outbox.wake(), outbox.wake()]);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(55_000);
    expect(vi.getTimerCount()).toBe(1);
    await makeDue();
    vi.advanceTimersByTime(6_000);
    expect(vi.getTimerCount()).toBe(0); // it went off
    await outbox.wake(); // joins the run it started
    expect(emails.sent.map((email) => email.to)).toContain(address);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a database error is logged, and tried again after a pause instead of at once", async () => {
    const address = await queueOne();
    const outbox = startOutbox();
    const query = vi.spyOn(db, "query").mockImplementation(() => Promise.reject(new Error("connection refused")));

    await outbox.wake();
    expect(query).toHaveBeenCalledTimes(1);
    expect(logs.map((line) => JSON.parse(line))).toMatchObject([{ level: "error", err: { message: "connection refused" } }]);
    expect(vi.getTimerCount()).toBe(1);

    query.mockRestore();
    vi.advanceTimersByTime(60_000);
    await outbox.wake();
    expect(emails.sent.map((email) => email.to)).toEqual([address]);
  });

  it("a wake isn't lost when it comes just as a run has found nothing left", async () => {
    const outbox = startOutbox();
    const realQuery = db.query.bind(db) as (text: string, values?: unknown[]) => Promise<unknown>;
    let late: string | undefined;
    // The run's last question is when the next row is due. Commit a new row
    // right after its answer, "nothing is waiting".
    vi.spyOn(db, "query").mockImplementation(async (text: string, values?: unknown[]) => {
      const answer = await realQuery(text, values);
      if (text.includes("min(due_at)") && late === undefined) {
        late = "being queued";
        late = await queueOne();
        void outbox.wake();
      }
      return answer;
    });

    await outbox.wake();

    expect(emails.sent.map((email) => email.to)).toEqual([late]);
  });

  it("is cleared by stop()", async () => {
    await queueOne({ dueInSeconds: 60 });
    const outbox = startOutbox();
    await outbox.wake();

    await outbox.stop();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("stopping", () => {
  it("lets the email on its way finish, and takes no other", async () => {
    await queueOne();
    await queueOne();
    const { sender, sent, sending, release } = blockedSender();
    const outbox = startOutbox({ sender });
    void outbox.wake();
    await sending;

    let stopped = false;
    const stopping = outbox.stop().then(() => (stopped = true));
    // A round trip to the database: plenty of time for a wrong early stop.
    expect(await rows()).toHaveLength(2);
    expect(stopped).toBe(false);
    release();
    await stopping;

    expect(sent).toHaveLength(1);
    // The finished one is gone, the other waits for the next start, unclaimed.
    expect(await rows()).toMatchObject([{ attempts: 0 }]);
  });

  it("a wake after stop() does nothing; the next start sends what is waiting", async () => {
    const address = await queueOne();
    const outbox = startOutbox();
    await outbox.stop();
    await outbox.wake();
    expect(emails.sent).toEqual([]);

    // index.ts wakes a new worker when the server starts.
    await startOutbox().wake();

    expect(emails.sent.map((email) => email.to)).toEqual([address]);
  });
});
