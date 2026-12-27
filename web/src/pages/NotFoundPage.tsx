import { Link } from "../Link";

export function NotFoundPage({ title = "Page not found" }: { title?: string }) {
  return (
    <section className="empty-state">
      <h1>{title}</h1>
      <p>
        <Link to="/">Back to the events</Link>
      </p>
    </section>
  );
}
