import { useEffect, useState } from "react";

// The links in our emails are /some-page#<token>.
const tokenInUrl = () => window.location.hash.slice(1);

// The token from the link that opened this page; "" if there is none.
export function useLinkToken(): string {
  const [token, setToken] = useState(tokenInUrl);

  useEffect(() => {
    function takeToken() {
      const found = tokenInUrl();
      if (!found) return;
      setToken(found);
      // Take it out of the address bar and this tab's history, where someone
      // else could read or copy it. The page remembers it.
      window.history.replaceState(null, "", window.location.pathname);
    }
    takeToken();
    // Another link opened in this tab only changes the part after the "#":
    // no page load, just this event.
    window.addEventListener("hashchange", takeToken);
    return () => window.removeEventListener("hashchange", takeToken);
  }, []);

  return token;
}
