import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { currentAddress, isPlainLeftClick, navigate, onAddressChange } from "./router";

// A real <a href>, so the link works without JavaScript, can be opened in a
// new tab and shows its URL on hover. A plain left click is handled in the
// app instead: change the URL with pushState and re-render, no page load.
// `current` marks the link to the page you are on, for screen readers
// (aria-current) and for the highlight in styles.css.
type LinkProps = { to: string; children: ReactNode; className?: string; current?: boolean };

export function Link({ to, children, className, current }: LinkProps) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    navigate(to);
  }

  return (
    <a href={to} onClick={handleClick} className={className} aria-current={current ? "page" : undefined}>
      {children}
    </a>
  );
}

// The current path and query string ("" or "?q=jazz"), updated on our own
// navigation and on back/forward. Kept as one value, so a page is never drawn
// with its new path and the old page's query.
export function useAddress(): { path: string; search: string } {
  const [address, setAddress] = useState(currentAddress);
  useEffect(() => onAddressChange(() => setAddress(currentAddress())), []);
  const queryStart = address.indexOf("?");
  if (queryStart === -1) return { path: address, search: "" };
  return { path: address.slice(0, queryStart), search: address.slice(queryStart) };
}
