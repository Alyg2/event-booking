import { useEffect, useState } from "react";
import { fetchHealth, type Health } from "../health";

// Placeholder until the event list (issue 009). Shows the API's health.
export function HomePage() {
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    fetchHealth().then(setHealth);
  }, []);

  return (
    <section>
      <h2>Upcoming events</h2>
      <p>The event list arrives soon.</p>
      {health === null && <p className="muted">Checking the API…</p>}
      {health?.status === "ok" && (
        <p className="muted">
          API is up. Database: {health.db}. Redis: {health.redis}.
        </p>
      )}
      {health?.status === "error" && <p role="alert">API problem: {health.message}</p>}
    </section>
  );
}
