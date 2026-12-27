import { useEffect, useState } from "react";
import { logOut, restoreSession, type User } from "./auth";
import { Link, usePath } from "./Link";
import { EventPage } from "./pages/EventPage";
import { HomePage } from "./pages/HomePage";
import { LoginPage } from "./pages/LoginPage";
import { MyBookingsPage } from "./pages/MyBookingsPage";
import { MyEventsPage } from "./pages/MyEventsPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { matchRoute, navigate } from "./router";

export function App() {
  // Who is logged in. Held in memory only, like the access token.
  const [user, setUser] = useState<User | null>(null);
  // false until the first restoreSession answers, so the header doesn't flash
  // "Log in" for someone who is actually still logged in.
  const [sessionChecked, setSessionChecked] = useState(false);
  const route = matchRoute(usePath());

  // On page load, swap the refresh cookie for a new access token. (In
  // development StrictMode runs this twice; single-flight refresh makes that
  // one network call.)
  useEffect(() => {
    let cancelled = false;
    void restoreSession().then((restored) => {
      if (cancelled) return;
      setUser(restored);
      setSessionChecked(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  function handleLoggedIn(loggedIn: User) {
    setUser(loggedIn);
    navigate("/");
  }

  async function handleLogOut() {
    await logOut();
    setUser(null);
    navigate("/");
  }

  return (
    <>
      {/* On every page: the public demo is wiped and reseeded nightly (issue 020). */}
      <p className="demo-banner" role="note">
        Demo site: data resets every night at 03:00 UTC.
      </p>
      <header className="site-header">
        <div className="site-header-inner">
          <Link to="/" className="brand">
            Event booking
          </Link>
          <nav aria-label="Main">
            {user ? (
              <>
                <Link to="/my-bookings" className="nav-link" current={route.name === "myBookings"}>
                  My bookings
                </Link>
                <Link to="/my-events" className="nav-link" current={route.name === "myEvents"}>
                  My events
                </Link>
                <span className="nav-user">Logged in as {user.displayName}</span>
                <button type="button" onClick={() => void handleLogOut()}>
                  Log out
                </button>
              </>
            ) : (
              sessionChecked && (
                <Link to="/login" className="nav-link" current={route.name === "login"}>
                  Log in
                </Link>
              )
            )}
          </nav>
        </div>
      </header>
      <main>
        {route.name === "home" && <HomePage />}
        {route.name === "login" && <LoginPage onLoggedIn={handleLoggedIn} />}
        {route.name === "event" && <EventPage id={route.id} user={user} />}
        {route.name === "myEvents" && <MyEventsPage user={user} sessionChecked={sessionChecked} />}
        {route.name === "myBookings" && <MyBookingsPage user={user} sessionChecked={sessionChecked} />}
        {route.name === "notFound" && <NotFoundPage />}
      </main>
    </>
  );
}
