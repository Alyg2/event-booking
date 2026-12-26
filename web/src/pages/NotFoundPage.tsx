import { Link } from "../Link";

export function NotFoundPage({ title = "Page not found" }: { title?: string }) {
  return (
    <section>
      <h2>{title}</h2>
      <p>
        <Link to="/">Back to the events</Link>
      </p>
    </section>
  );
}
