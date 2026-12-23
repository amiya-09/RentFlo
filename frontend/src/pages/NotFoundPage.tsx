import { Link } from 'react-router-dom';

export default function NotFoundPage() {
  return (
    <section className="space-y-2">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <p>
        There's nothing at this address.{' '}
        <Link to="/" className="underline">
          Go to Home
        </Link>
      </p>
    </section>
  );
}
