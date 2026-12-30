import { newer } from './article';
import { LibraryError } from './errors';
import type { LibraryOperation, SyncCollectionsDto } from './sync-model';

export interface StoredLibraryCollections extends SyncCollectionsDto {
  times: Record<string, number>;
}
export function unassign(c: StoredLibraryCollections, entry: string) {
  c.entry_folders = c.entry_folders.filter((row) => row.entry_id !== entry);
  c.entry_tags = c.entry_tags.filter((row) => row.entry_id !== entry);
}

export function assign(
  c: StoredLibraryCollections,
  op: Extract<LibraryOperation, { type: 'folder' | 'tag' }>,
) {
  const entry_id = op.entry;
  if (op.type === 'folder') {
    if (op.folder && !c.folders.some((row) => row.id === op.folder)) return;
    if (!newer(c.times, `folder:${entry_id}`, op.time)) return;
    c.entry_folders = c.entry_folders.filter(
      (row) => row.entry_id !== entry_id,
    );
    if (op.folder) c.entry_folders.push({ entry_id, folder_id: op.folder });
  } else {
    if (!c.tags.some((row) => row.id === op.tag)) return;
    if (!newer(c.times, `tag:${entry_id}:${op.tag}`, op.time)) return;
    c.entry_tags = c.entry_tags.filter(
      (row) => row.entry_id !== entry_id || row.tag_id !== op.tag,
    );
    if (op.enabled) c.entry_tags.push({ entry_id, tag_id: op.tag });
  }
}

export function categorize(
  c: StoredLibraryCollections,
  op: Exclude<LibraryOperation, { entry: string }>,
) {
  const { id, time } = op;
  const folder = op.type.startsWith('folder');
  const rows = folder ? c.folders : c.tags;
  const index = rows.findIndex((row) => row.id === id);
  const existing = rows[index];
  const field = `${folder ? 'folders' : 'tags'}:${id}`;
  if (!('name' in op)) {
    if (!newer(c.times, field, time)) return;
    if (existing) rows.splice(index, 1);
    if (folder) {
      for (const child of rows)
        if (child.parent_id === id) child.parent_id = null;
      c.entry_folders = c.entry_folders.filter((row) => row.folder_id !== id);
    } else c.entry_tags = c.entry_tags.filter((row) => row.tag_id !== id);
    return;
  }
  if (op.type.endsWith('Create') === !!existing) return;
  if (!newer(c.times, field, time)) return;
  const row = existing ?? { id, name: '', created_at: Math.floor(time / 1e6) };
  row.name = op.name.trim();
  if (folder) {
    const parent =
      op.parentId === undefined ? (row.parent_id ?? null) : op.parentId;
    const parents = new Map(rows.map((f) => [f.id, f.parent_id]));
    for (let p: string | null | undefined = parent; p; p = parents.get(p)) {
      if (p === id || !parents.has(p))
        throw new LibraryError('INVALID_REQUEST');
    }
    row.parent_id = parent;
  }
  if (!existing) rows.push(row);
}
