import { useLayoutEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

// The token of an emailed link, such as `/reset-password#token=…`. It's after the # because
// browsers never send that part to any server, so it stays out of access logs and of the Referer
// other sites get.
function tokenIn(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return token === '' ? null : token;
}

// Reads it once, then takes it out of the address bar and of this history entry, so it isn't left
// for a screenshot, a copied link or the Back button. null when there is none.
export function useLinkToken(): string | null {
  const { hash, pathname } = useLocation();
  const navigate = useNavigate();
  const [token, setToken] = useState(() => tokenIn(hash));

  // Another link opened in this same tab changes only the part after the #, which doesn't reload
  // the page. (Set while rendering, as ConfirmDialog does.)
  const fromHash = tokenIn(hash);
  if (fromHash !== null && fromHash !== token) {
    setToken(fromHash);
  }

  // A layout effect: before the browser paints, and before the page's first request. `replace`
  // makes the router call history.replaceState: no new entry, no reload.
  useLayoutEffect(() => {
    if (hash !== '') {
      navigate(pathname, { replace: true });
    }
  }, [hash, pathname, navigate]);

  return token;
}
