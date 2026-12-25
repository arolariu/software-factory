/** Download only the content selected by the owner. WebKit reads it after the click, so release its object URL later. */
export function triggerDownload(filename: string, mime: string, content: string | Blob): void {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
