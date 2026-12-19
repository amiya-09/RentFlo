// ["1", "2", "3"] → "1, 2 and 3", for messages the API writes itself.
export function joinList(items: string[]): string {
  return items.length <= 1
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}
