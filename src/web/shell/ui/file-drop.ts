import type { Attachment } from 'svelte/attachments';

interface DropTarget {
  extension: string;
  disabled: boolean;
  onFile: (file: File) => void;
  onFolder?: (directory: FileSystemDirectoryEntry) => void;
  onReject: (message: string) => void;
}

/** Narrow a browser drop entry before opening a directory reader. */
export function isDirectory(entry: FileSystemEntry | null): entry is FileSystemDirectoryEntry {
  return entry?.isDirectory === true;
}

/** Accept one intentional file drop, leaving text editing and the native picker alone. */
export function fileDrop({ extension, disabled, onFile, onFolder, onReject }: DropTarget): Attachment<HTMLElement> {
  return (node) => {
    const events = new AbortController();
    const options = { signal: events.signal };
    const clear = () => node.removeAttribute('data-file-over');
    node.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
      if (!disabled) node.setAttribute('data-file-over', '');
    }, options);
    node.addEventListener('dragleave', (event) => {
      if (!(event.relatedTarget instanceof Node && node.contains(event.relatedTarget))) clear();
    }, options);
    node.addEventListener('drop', (event) => {
      clear();
      const data = event.dataTransfer;
      if (!data?.types.includes('Files')) return;
      event.preventDefault();
      if (disabled) return;
      const items = Array.from(data.items).filter((item) => item.kind === 'file');
      const entry = items[0]?.webkitGetAsEntry?.() ?? null;
      const file = data.files[0];
      if (items.length === 1 && isDirectory(entry) && onFolder) onFolder(entry);
      else if (data.files.length === 1 && !isDirectory(entry) && file?.name.toLowerCase().endsWith(extension)) onFile(file);
      else onReject(`Drop one ${extension} file${onFolder ? ' or a skill folder' : ''}.`);
    }, options);
    return () => { events.abort(); clear(); };
  };
}
