import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { isPlainLeftClick, navigate, onPathChange } from "./router";

// A real <a href>, so the link works without JavaScript, can be opened in a
// new tab and shows its URL on hover. A plain left click is handled in the
// app instead: change the URL with pushState and re-render, no page load.
export function Link({ to, children }: { to: string; children: ReactNode }) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    navigate(to);
  }

  return (
    <a href={to} onClick={handleClick}>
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
