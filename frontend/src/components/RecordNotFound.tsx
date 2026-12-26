import { Link } from 'react-router-dom';

// An id the API doesn't know: a mistyped address, or a record deleted since. Not "Couldn't
// load … Try again": trying again won't help.
export function RecordNotFound({
  what,
  listPath,
  listName,
}: {
  what: string; // "flat"
  listPath: string;
  listName: string; // "Flats"
}) {
  return (
    <section className="space-y-2">
      <h1 className="text-xl font-semibold">
        {what.charAt(0).toUpperCase() + what.slice(1)} not found
      </h1>
      <p>
        There's no {what} at this address. It may have been deleted.{' '}
        <Link to={listPath} className="underline">
          Go to {listName}
        </Link>
      </p>
    </section>
  );
}
