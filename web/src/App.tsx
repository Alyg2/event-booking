import { useEffect, useRef, useState } from "react";
import { onSessionEnded } from "./api";
import { fetchMe, logOut, restoreSession, type User } from "./auth";
import { fetchHealth, systemStatus, type Health } from "./health";
import { Link, useAddress } from "./Link";
import { AccountPage } from "./pages/AccountPage";
import { EditEventPage } from "./pages/EditEventPage";
import { EventPage } from "./pages/EventPage";
import { ForgotPasswordPage } from "./pages/ForgotPasswordPage";
import { HomePage } from "./pages/HomePage";
import { LoginPage } from "./pages/LoginPage";
import { MyBookingsPage } from "./pages/MyBookingsPage";
import { MyEventsPage } from "./pages/MyEventsPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { ResetPasswordPage } from "./pages/ResetPasswordPage";
import { VerifyEmailPage } from "./pages/VerifyEmailPage";
import { matchRoute, navigate, pageTitle, type Route } from "./router";
import { VerifyEmailBanner } from "./VerifyEmailBanner";

// Pages nobody wants to land on after logging in.
const NEVER_RETURN_TO: Route["name"][] = ["login", "forgotPassword", "resetPassword", "verifyEmail", "notFound"];

export function App() {
  // Who is logged in. Held in memory only, like the access token.
  const [user, setUser] = useState<User | null>(null);
  // false until the first restoreSession answers, so the header doesn't flash
  // "Log in" for someone who is actually still logged in.
  const [sessionChecked, setSessionChecked] = useState(false);
  // Something about the session the user must know, on whatever page they are.
  const [notice, setNotice] = useState<"sessionEnded" | "logOutFailed" | "accountDeleted" | null>(null);
  const { path, search } = useAddress();
  const route = matchRoute(path);
  // The last page before logging in, to go back to after logging in: whoever
  // clicked "Log in to book a seat" wants that event, not the home page.
  // With its query string: a search is still there when you come back.
  const returnTo = useRef("/");

  useEffect(() => {
    document.title = pageTitle(route);
  }, [path]);

  useEffect(() => {
    if (!NEVER_RETURN_TO.includes(route.name)) returnTo.current = path + search;
  }, [path, search]);

  useEffect(
    () =>
      onSessionEnded(() => {
        setUser(null);
        setNotice("sessionEnded");
      }),
    [],
  );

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

  // Take over a newer copy of the user from the server. If they logged out or
  // switched accounts while we waited for it, it is out of date: ignore it.
  function updateUser(newer: User) {
    setUser((current) => (current?.id === newer.id ? newer : current));
  }

  // E.g. to find out that the email address is confirmed now.
  async function reloadUser() {
    const me = await fetchMe();
    if (me.ok) updateUser(me.data);
  }

  // The link in the email usually opens in a new tab. When you come back to
  // this one, ask whether the address is confirmed, so the banner goes away.
  const unverified = user !== null && !user.emailVerified;
  useEffect(() => {
    if (!unverified) return;
    function handleVisibilityChange() {
      if (document.visibilityState === "visible") void reloadUser();
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [unverified]);

  function handleLoggedIn(loggedIn: User) {
    setUser(loggedIn);
    setNotice(null);
    navigate(returnTo.current);
  }

  // A password reset ended every session of that account. If it is the one
  // logged in here, this comes back empty and the header says so.
  async function handlePasswordReset() {
    if (user) setUser(await restoreSession());
  }

  // The session went with the account, so there is nothing to log out of.
  function handleAccountDeleted() {
    navigate("/");
    setUser(null);
    setNotice("accountDeleted");
  }

  async function handleLogOut() {
    // Go home first, then tell the server. Waiting for the answer left the
    // user on the old page, with no feedback, whenever it was slow to come.
    navigate("/");
    setUser(null);
    setNotice(null);
    const result = await logOut();
    if (!result.ok) setNotice("logOutFailed");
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
                <span className="nav-user">
                  Logged in as{" "}
                  <Link to="/account" current={route.name === "account"}>
                    {user.displayName}
                  </Link>
                </span>
                <button type="button" onClick={() => void handleLogOut()}>
                  Log out
                </button>
              </>
            ) : (
              sessionChecked && (
                <Link to="/login" className="nav-link nav-cta" current={route.name === "login"}>
                  Log in
                </Link>
              )
            )}
          </nav>
        </div>
      </header>
      <main>
        {notice === "sessionEnded" && (
          <div role="alert" className="notice">
            <p>
              Your session has ended. Please <Link to="/login">log in</Link> again.
            </p>
          </div>
        )}
        {notice === "logOutFailed" && (
          <div role="alert" className="notice">
            <p>We couldn't reach the server to finish logging you out. Reloading this page may log you back in.</p>
            <button type="button" onClick={() => void handleLogOut()}>
              Try again
            </button>
          </div>
        )}
        {notice === "accountDeleted" && (
          <p role="status" className="notice">
            Your account is deleted.
          </p>
        )}
        {/* Not on the page that does the confirming. key: another account starts afresh. */}
        {user && !user.emailVerified && route.name !== "verifyEmail" && (
          <VerifyEmailBanner key={user.id} email={user.email} />
        )}
        {route.name === "home" && <HomePage search={search} />}
        {route.name === "login" && <LoginPage user={user} sessionChecked={sessionChecked} onLoggedIn={handleLoggedIn} />}
        {route.name === "forgotPassword" && <ForgotPasswordPage />}
        {route.name === "resetPassword" && <ResetPasswordPage onReset={() => void handlePasswordReset()} />}
        {route.name === "verifyEmail" && (
          <VerifyEmailPage
            user={user}
            sessionChecked={sessionChecked}
            onVerified={() => {
              if (user) void reloadUser();
            }}
          />
        )}
        {route.name === "event" && <EventPage id={route.id} user={user} />}
        {route.name === "editEvent" && <EditEventPage id={route.id} user={user} sessionChecked={sessionChecked} />}
        {route.name === "myEvents" && <MyEventsPage user={user} sessionChecked={sessionChecked} />}
        {route.name === "myBookings" && <MyBookingsPage user={user} sessionChecked={sessionChecked} />}
        {route.name === "account" && (
          <AccountPage
            // key: another account starts with fresh forms. Not just the id: the
            // banner above has that key, and keys must differ within <main>.
            key={`account-${user?.id}`}
            user={user}
            sessionChecked={sessionChecked}
            onChanged={updateUser}
            onDeleted={handleAccountDeleted}
          />
        )}
        {route.name === "notFound" && <NotFoundPage />}
      </main>
      <SiteFooter />
    </>
  );
}

// Asks GET /v1/health once per page load: the quick "is the deploy alive?"
// signal. Hover it for the details, e.g. which server answered.
function SiteFooter() {
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    void fetchHealth().then(setHealth);
  }, []);

  const status = health && systemStatus(health);
  return (
    <footer className="site-footer">
      {status && (
        <p title={status.details}>
          <span className={`status-dot status-dot-${status.level}`} aria-hidden="true" />
          {status.text}
        </p>
      )}
    </footer>
  );
}
