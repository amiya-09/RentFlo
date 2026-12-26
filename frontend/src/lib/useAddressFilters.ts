import { useSearchParams } from 'react-router-dom';

// A list's filters, kept in the page's address, so a reload, Back or a shared link keeps them.
// `set` changes some and keeps the others; null takes one out.
export function useAddressFilters() {
  const [params, setParams] = useSearchParams();

  function set(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) {
        next.delete(name);
      } else {
        next.set(name, value);
      }
    }
    setParams(next);
  }

  // The filter's value if it's one of `allowed`. Anything else in the address is ignored
  // rather than sent, since the API would refuse it.
  function oneOf<T extends string>(name: string, allowed: readonly T[]): T | undefined {
    return allowed.find((value) => value === params.get(name));
  }

  return { params, set, oneOf };
}
