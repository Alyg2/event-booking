import { useState } from "react";
import type { User } from "./auth";
import { Link, usePath } from "./Link";
import { HomePage } from "./pages/HomePage";
import { LoginPage } from "./pages/LoginPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { matchRoute, navigate } from "./router";

export function App() {
  // Who is logged in. Held in memory only, like the access token: a page
  // reload logs you out until refresh tokens arrive (issue 006).
  const [user, setUser] = useState<User | null>(null);
  const route = matchRoute(usePath());

  function handleLoggedIn(loggedIn: User) {
    setUser(loggedIn);
    navigate("/");
  }

  return (
    <>
      <header className="site-header">
        <Link to="/">Event booking</Link>
        <nav>{user ? <span>Logged in as {user.displayName}</span> : <Link to="/login">Log in</Link>}</nav>
      </header>
      <main>
        {route.name === "home" && <HomePage />}
        {route.name === "login" && <LoginPage onLoggedIn={handleLoggedIn} />}
        {route.name === "notFound" && <NotFoundPage />}
      </main>
    </>
  );
}
