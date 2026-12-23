import { useLocation } from 'react-router-dom';

// Shows the in-memory router's current address, so a test can check where a redirect went.
export function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}
