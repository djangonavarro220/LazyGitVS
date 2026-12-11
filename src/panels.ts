import type { ChangedFile } from './gitService';
import { ListModelCache } from './listModel';

export type TreeRow<T extends { path: string }> =
  | { kind: 'dir'; path: string; label: string; depth: number; collapsed: boolean; file?: never }
  | { kind: 'file'; path: string; label: string; depth: number; file: T };

export type FileTreeRow = TreeRow<ChangedFile>;

export type TreeSortOptions = { showFileTree: boolean; fileTreeSortOrder: string; fileTreeSortCaseSensitive: boolean };

/** Sorts changed files according to active mode or lazygit gui.fileTreeSortOrder settings. */
export function sortChangedFiles(
  items: ChangedFile[],
  mode: 'config' | 'name' | 'status',
  options: Pick<TreeSortOptions, 'fileTreeSortOrder' | 'fileTreeSortCaseSensitive'>,
): ChangedFile[] {
  if (mode === 'name') return [...items].sort((a, b) => a.path.localeCompare(b.path));
  if (mode === 'status') return [...items].sort((a, b) => a.xy.localeCompare(b.xy) || a.path.localeCompare(b.path));
  const order = options.fileTreeSortOrder;
  const normalize = (value: string) => options.fileTreeSortCaseSensitive ? value : value.toLocaleLowerCase();
  const weight = (filePath: string) => filePath.includes('/') ? 1 : 0;
  return [...items].sort((a, b) => {
    if (order === 'filesFirst' || order === 'foldersFirst') {
      const aw = weight(a.path), bw = weight(b.path);
      if (aw !== bw) return order === 'filesFirst' ? aw - bw : bw - aw;
    }
    return normalize(a.path).localeCompare(normalize(b.path));
  });
}

export type FilePanelModelRequest = Readonly<{
  files: readonly ChangedFile[];
  selection: number;
  projectionKey: string;
  treeKey: string;
  project(files: readonly ChangedFile[]): ChangedFile[];
  options: TreeSortOptions;
  collapsedDirs: ReadonlySet<string>;
}>;

/** Production Files-panel seam. LGVS-005 must replace this local generation with its accepted refresh generation. */
export class FilePanelListModel {
  private readonly cache = new ListModelCache<ChangedFile, FileTreeRow, string>();
  private source: readonly ChangedFile[] | undefined;
  private projectionKey = '';
  private treeKey = '';
  private generation = 0;

  read(request: FilePanelModelRequest): readonly Readonly<FileTreeRow>[] {
    if (request.files !== this.source || request.projectionKey !== this.projectionKey || request.treeKey !== this.treeKey) {
      this.source = request.files;
      this.projectionKey = request.projectionKey;
      this.treeKey = request.treeKey;
      this.generation++;
    }
    return this.cache.read({
      modelId: 'production:files-panel', ownerGeneration: this.generation,
      sourceRevision: this.generation,
      projectionRevision: this.generation, treeRevision: this.generation,
      items: request.files, selection: request.selection,
      project: files => buildTreeRows(request.project(files).map(file => ({ ...file })), request.options, new Set(request.collapsedDirs)),
      // Tree paths are unique across directory and file rows; reuse the existing
      // immutable path instead of allocating a prefixed identity for every row.
      projectedRows: 'transfer', identity: row => row.path
    }).rows;
  }
}

const TREE_NAME_COLLATOR = new Intl.Collator();

export function buildTreeRows<T extends { path: string }>(files: T[], options: TreeSortOptions, collapsedDirs: Set<string>): TreeRow<T>[] {
  if (!options.showFileTree) return files.map(file => ({ kind: 'file', path: file.path, label: file.path, depth: 0, file }));
  type Node = { path: string; part: string; sortKey: string; file?: T; children?: Node[]; childrenByPart?: Map<string, Node> };
  const caseSensitive = options.fileTreeSortCaseSensitive;
  const normalize = (value: string) => {
    if (caseSensitive) return value;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if ((code >= 65 && code <= 90) || code >= 128) return value.toLocaleLowerCase();
    }
    return value;
  };
  const root: Node = { path: '', part: '', sortKey: '', children: [], childrenByPart: new Map() };
  let lastDirPath = '';
  let lastDirNode: Node = root;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const filePath = file.path;
    const lastSlash = filePath.lastIndexOf('/');
    let node = root;
    let segmentStart = 0;
    if (lastSlash > 0 && lastDirPath.length === lastSlash && filePath.startsWith(lastDirPath)) {
      node = lastDirNode;
      segmentStart = lastSlash + 1;
    }
    while (segmentStart <= filePath.length) {
      const slash = filePath.indexOf('/', segmentStart);
      const isFile = slash === -1;
      const part = filePath.slice(segmentStart, isFile ? filePath.length : slash);
      const childrenByPart = (node.childrenByPart ??= new Map());
      let next = childrenByPart.get(part);
      if (!next) {
        // Slice the original prefix instead of rebuilding from truthy parent paths:
        // empty segments (including a leading slash) are semantic tree identity.
        const pathValue = filePath.slice(0, isFile ? filePath.length : slash);
        next = isFile
          ? { path: pathValue, part, sortKey: normalize(pathValue), file }
          : { path: pathValue, part, sortKey: normalize(pathValue), children: [], childrenByPart: new Map() };
        childrenByPart.set(part, next);
        (node.children ??= []).push(next);
      }
      if (isFile) {
        next.file = file;
        if (lastSlash > 0) {
          lastDirPath = node.path;
          lastDirNode = node;
        }
        break;
      }
      node = next;
      segmentStart = slash + 1;
    }
  }
  const sortOrder = options.fileTreeSortOrder;
  const cmp = (a: Node, b: Node) => {
    if (sortOrder === 'foldersFirst' && Boolean(a.file) !== Boolean(b.file)) return a.file ? 1 : -1;
    if (sortOrder === 'filesFirst' && Boolean(a.file) !== Boolean(b.file)) return a.file ? -1 : 1;
    return TREE_NAME_COLLATOR.compare(a.sortKey, b.sortKey);
  };
  const sort = (node: Node) => {
    if (!node.children) return;
    if (node.children.length > 1) node.children.sort(cmp);
    for (let i = 0; i < node.children.length; i++) sort(node.children[i]);
  };
  sort(root);
  const rows: TreeRow<T>[] = [];
  const render = (node: Node, visualDepth: number) => {
    if (node.file) { rows.push({ kind: 'file', path: node.path, label: node.part, depth: visualDepth, file: node.file }); return; }
    let visible = node;
    let label = node.part;
    while (visible.children?.length === 1 && !visible.children[0].file) {
      visible = visible.children[0];
      label += `/${visible.part}`;
    }
    const collapsed = collapsedDirs.has(visible.path);
    rows.push({ kind: 'dir', path: visible.path, label, depth: visualDepth, collapsed });
    if (!collapsed && visible.children) {
      for (let i = 0; i < visible.children.length; i++) render(visible.children[i], visualDepth + 1);
    }
  };
  if (root.children) {
    for (let i = 0; i < root.children.length; i++) render(root.children[i], 0);
  }
  return rows;
}


export type Panel = 'status' | 'files' | 'hunks' | 'branches' | 'commits' | 'stash' | 'conflicts' | 'tags' | 'remotes';
export type ViewPanel = Exclude<Panel, 'hunks'>;
export type FocusArea = 'panel' | 'viewer' | 'editor-hunk' | 'editor-edit' | 'none';

export const REFRESH_INTERVAL_MS = 10_000;
export const STATE_KEY = 'lazygitvs.navigationState';
export const VIEW_IDS: Record<ViewPanel, string> = {
  status: 'lazygitvs.statusView',
  files: 'lazygitvs.filesView',
  branches: 'lazygitvs.branchesView',
  tags: 'lazygitvs.tagsView',
  remotes: 'lazygitvs.remotesView',
  commits: 'lazygitvs.commitsView',
  stash: 'lazygitvs.stashView',
  conflicts: 'lazygitvs.conflictsView'
};
export const PANEL_ORDER: ViewPanel[] = ['status', 'files', 'branches', 'commits', 'stash', 'conflicts', 'tags', 'remotes'];

export function isViewPanel(value: unknown): value is ViewPanel {
  return (PANEL_ORDER as readonly unknown[]).includes(value);
}

export function isPanel(value: unknown): value is Panel {
  return isViewPanel(value) || value === 'hunks';
}
