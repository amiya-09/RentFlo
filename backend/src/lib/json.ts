// JSON text → a value of unknown shape, or undefined when it isn't JSON. For answers from other
// companies' servers, which may be an HTML error page.
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
