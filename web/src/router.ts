// A tiny router, written by hand instead of using a library: match the URL's
// path against a pattern, change the URL with history.pushState, and tell
// the app to re-render. The back button fires "popstate", handled the same way.

export type Params = Record<string, string>;

// "/events/:id" matches "/events/42" and returns { id: "42" }.
// Returns null when the path doesn't match. One trailing slash is ignored.
export function matchPath(pattern: string, path: string): Params | null {
  const trim = (value: string) => (value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value);
  const patternParts = trim(pattern).split("/");
  const pathParts = trim(path).split("/");
  if (patternParts.length !== pathParts.length) return null;

  const params: Params = {};
  for (const [index, part] of patternParts.entries()) {
    const actual = pathParts[index] ?? "";
    if (part.startsWith(":")) {
      if (actual === "") return null;
      try {
        params[part.slice(1)] = decodeURIComponent(actual);
      } catch {
        return null; // malformed %-encoding, e.g. "%E0%A4%A"
      }
    } else if (part !== actual) {
      return null;
    }
  }
  return params;
}

// The screens.
export type Route =
  | { name: "home" }
  | { name: "login" }
  | { name: "forgotPassword" }
  | { name: "resetPassword" }
  | { name: "verifyEmail" }
  | { name: "event"; id: string }
  | { name: "editEvent"; id: string }
  | { name: "myEvents" }
  | { name: "myBookings" }
  | { name: "account" }
  | { name: "notFound" };

export function matchRoute(path: string): Route {
  if (matchPath("/", path)) return { name: "home" };
  if (matchPath("/login", path)) return { name: "login" };
  if (matchPath("/forgot-password", path)) return { name: "forgotPassword" };
  if (matchPath("/reset-password", path)) return { name: "resetPassword" };
  if (matchPath("/verify-email", path)) return { name: "verifyEmail" };
  const event = matchPath("/events/:id", path);
  if (event?.id) return { name: "event", id: event.id };
  const edit = matchPath("/events/:id/edit", path);
  if (edit?.id) return { name: "editEvent", id: edit.id };
  if (matchPath("/my-events", path)) return { name: "myEvents" };
  if (matchPath("/my-bookings", path)) return { name: "myBookings" };
  if (matchPath("/account", path)) return { name: "account" };
  return { name: "notFound" };
}

const PAGE_NAMES: Record<Route["name"], string | null> = {
  home: null,
  login: "Log in",
  forgotPassword: "Forgot password",
  resetPassword: "Choose a new password",
  verifyEmail: "Confirm your email address",
  event: "Event", // the event page replaces it with the event's own title
  editEvent: "Edit event",
  myEvents: "My events",
  myBookings: "My bookings",
  account: "Your account",
  notFound: "Page not found",
};

// The text of the browser tab.
export function pageTitle(route: Route): string {
  return titled(PAGE_NAMES[route.name]);
}

export function titled(name: string | null): string {
  return name === null ? "Event booking" : `${name} · Event booking`;
}

// A click the app should handle itself. Ctrl/Cmd/Shift/Alt-click and the
// middle button mean "new tab", "new window" or "download": leave those to
// the browser, which is why links are real <a href> elements.
type ClickLike = Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented">;

export function isPlainLeftClick(event: ClickLike): boolean {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

// pushState changes the URL without a page load, but fires no event, so we
// fire our own; the app listens for both it and the back button's popstate.
const NAVIGATE_EVENT = "app:navigate";

// `to` is a path with its query string, if it has one: "/" and "/?q=jazz" are
// different places. keepScroll is for a change within the same page.
export function navigate(to: string, { keepScroll = false } = {}): void {
  if (to === currentAddress()) return;
  window.history.pushState(null, "", to);
  // A new page starts at the top, as after a normal page load. (Back and
  // forward don't come through here: the browser restores their position.)
  if (!keepScroll) window.scrollTo(0, 0);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

// Where we are: "/events/42" or "/?q=jazz".
export function currentAddress(): string {
  return window.location.pathname + window.location.search;
}

export function onAddressChange(listener: () => void): () => void {
  window.addEventListener("popstate", listener);
  window.addEventListener(NAVIGATE_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(NAVIGATE_EVENT, listener);
  };
}
