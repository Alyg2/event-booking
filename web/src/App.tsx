import { useEffect, useState } from "react";
import { fetchHealth, type Health } from "./health";

export function App() {
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    fetchHealth().then(setHealth);
  }, []);

  return (
    <main>
      <h1>Event booking</h1>
      {health === null && <p>Checking the API…</p>}
      {health?.status === "ok" && (
        <p>
          API is up. Database: {health.db}. Redis: {health.redis}.
        </p>
      )}
      {health?.status === "error" && <p role="alert">API problem: {health.message}</p>}
    </main>
  );
}
