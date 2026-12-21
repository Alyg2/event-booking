import { Link } from "../Link";

export function NotFoundPage() {
  return (
    <section>
      <h2>Page not found</h2>
      <p>
        <Link to="/">Back to the events</Link>
      </p>
    </section>
  );
}
