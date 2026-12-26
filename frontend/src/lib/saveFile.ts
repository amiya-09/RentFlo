// Saves a file the page has fetched, as a click on a download link does. The address made for the
// bytes is let go a moment later: some browsers start the download only after the click returns.
export function saveFile(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
