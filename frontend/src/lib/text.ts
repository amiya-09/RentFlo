// "1 floor", "0 floors", "3 flats". `many` for a word whose plural isn't just + "s".
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
