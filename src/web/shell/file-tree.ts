export interface FileNode {
  path: string;
  name: string;
  children: readonly FileNode[];
}

export function fileTree(paths: readonly string[]): readonly FileNode[] {
  const root: FileNode[] = [];
  const directories = new Map<string, FileNode[]>();
  for (const path of new Set(paths)) {
    const parts = path.split('/');
    const name = parts.pop()!;
    let parent = root;
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      let children = directories.get(prefix);
      if (!children) {
        children = [];
        directories.set(prefix, children);
        parent.push({ name: part, path: prefix, children });
      }
      parent = children;
    }
    parent.push({ name, path, children: [] });
  }
  return root;
}
