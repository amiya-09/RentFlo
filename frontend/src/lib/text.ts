// "1 floor", "0 floors", "3 flats". `many` for a word whose plural isn't just + "s".
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

// "Priya", "Priya and Ravi", "Priya, Ravi and Meera".
export function joinList(items: readonly string[]): string {
  const last = items.at(-1) ?? '';
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${last}` : last;
}
