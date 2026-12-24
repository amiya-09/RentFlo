import { Link } from 'react-router-dom';

// A building id the API doesn't know: a mistyped address, or a building deleted since
// (perhaps in another tab). Not "Couldn't load … Try again": trying again won't help.
export function BuildingNotFound() {
  return (
    <section className="space-y-2">
      <h1 className="text-xl font-semibold">Building not found</h1>
      <p>
        There's no building at this address. It may have been deleted.{' '}
        <Link to="/buildings" className="underline">
          Go to Buildings
        </Link>
      </p>
    </section>
  );
}
