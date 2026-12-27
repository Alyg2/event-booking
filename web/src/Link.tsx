import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { isPlainLeftClick, navigate, onPathChange } from "./router";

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

// The current path, updated on our own navigation and on back/forward.
export function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => onPathChange(() => setPath(window.location.pathname)), []);
  return path;
}
