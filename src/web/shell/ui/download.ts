/** Download only the content selected by the owner; release its object URL after dispatch. */
export function triggerDownload(filename: string, mime: string, content: string): void {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
