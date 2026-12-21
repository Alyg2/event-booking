import { useEffect, useState } from "react";
import type { User } from "../auth";
import { listMyBookings, myBookingLabels, type BookingsTab, type MyBooking } from "../bookings";
import { appendPage, formatEventTime } from "../events";
import { Link } from "../Link";

type Props = { user: User | null; sessionChecked: boolean };

const TABS: { tab: BookingsTab; label: string }[] = [
  { tab: "upcoming", label: "Upcoming" },
  { tab: "past", label: "Past" },
];

// /my-bookings: two tabs, Upcoming (soonest first) and Past (most recent
// first), each with its own Load more. Every booking links to its event.
export function MyBookingsPage({ user, sessionChecked }: Props) {
  const [tab, setTab] = useState<BookingsTab>("upcoming");

  if (!sessionChecked) return <p className="muted">Loading…</p>;
  if (!user) {
    return (
      <section>
        <h2>My bookings</h2>
        <p>
          <Link to="/login">Log in</Link> to see your bookings.
        </p>
      </section>
    );
  }
  return (
    <section>
      <h2>My bookings</h2>
      <div className="tabs" role="tablist">
        {TABS.map(({ tab: value, label }) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            className={tab === value ? "tab tab-selected" : "tab"}
            onClick={() => setTab(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {/* key={tab}: switching tabs starts that tab's list afresh, with its
          own first page and cursor. A cursor never crosses tabs. */}
      <BookingsList key={tab} when={tab} />
    </section>
  );
}

type ListState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; items: MyBooking[]; nextCursor: string | null; loadingMore: boolean; moreError?: string };

function BookingsList({ when }: { when: BookingsTab }) {
  const [state, setState] = useState<ListState>({ kind: "loading" });

  useEffect(() => {
    let current = true;
    void listMyBookings(when, null).then((result) => {
      if (!current) return;
      if (result.ok) {
        setState({ kind: "loaded", items: result.data.data, nextCursor: result.data.nextCursor, loadingMore: false });
      } else {
        setState({ kind: "error", message: result.message });
      }
    });
    return () => {
      current = false;
    };
  }, [when]);

  async function loadMore() {
    if (state.kind !== "loaded" || state.nextCursor === null || state.loadingMore) return;
    setState({ ...state, loadingMore: true, moreError: undefined });
    const result = await listMyBookings(when, state.nextCursor);
    setState((previous) => {
      if (previous.kind !== "loaded") return previous;
      if (!result.ok) return { ...previous, loadingMore: false, moreError: result.message };
      return {
        kind: "loaded",
        items: appendPage(previous.items, result.data.data),
        nextCursor: result.data.nextCursor,
        loadingMore: false,
      };
    });
  }

  if (state.kind === "loading") return <p className="muted">Loading…</p>;
  if (state.kind === "error") return <p role="alert">Could not load your bookings: {state.message}</p>;
  return (
    <>
      {state.items.length === 0 && (
        <p className="muted">{when === "upcoming" ? "No upcoming bookings." : "No past bookings."}</p>
      )}
      <ul className="event-list">
        {state.items.map((item) => (
          <li key={item.id}>
            <Link to={`/events/${item.event.id}`}>{item.event.title}</Link>{" "}
            {myBookingLabels(item).map((label) => (
              <span key={label} className={label === "Updated" ? "badge badge-updated" : "badge badge-cancelled"}>
                {label}
              </span>
            ))}
            <div className="muted">
              <time dateTime={item.event.startsAt}>{formatEventTime(item.event.startsAt)}</time> ·{" "}
              {item.event.location}
            </div>
          </li>
        ))}
      </ul>
      {state.moreError && <p role="alert">Could not load more: {state.moreError}</p>}
      {state.nextCursor !== null && (
        <button type="button" onClick={() => void loadMore()} disabled={state.loadingMore}>
          {state.loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
    </>
  );
}
