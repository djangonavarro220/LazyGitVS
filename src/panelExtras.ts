import * as vscode from 'vscode';
import {
  customCommandsForPanel,
  parseSimpleGitArgv,
  renderCustomCommandTemplate,
  type CustomCommandTemplateContext,
} from './customCommands';
import { gitDiffConfigArgs } from './gitActions';
import type { GitMenuItem } from './gitMenus';
import { git, workspaceRoot, type Branch, type ConflictFile, type LazyGitGitRuntimeConfig, type Remote, type Tag } from './gitService';
import type { ViewPanel } from './panels';

type ShowTextFn = (title: string, content: string, preserveFocus?: boolean, preview?: boolean) => Promise<void>;

let customCommandTerminal: vscode.Terminal | undefined;

/** Builds Status panel command items outside the main extension controller. */
export function buildStatusCommandCatalog(options: {
  configFiles: readonly string[];
  editConfig: (cfg: string) => Promise<void>;
  showAllBranchLog: (reversed: boolean) => Promise<void>;
  switchRepoItem: GitMenuItem;
}): GitMenuItem[] {
  const cfg = options.configFiles[0];
  return [
    { key: 'o', label: '$(go-to-file) Open lazygit config', description: cfg ?? 'No config loaded', run: async () => { if (cfg) await vscode.env.openExternal(vscode.Uri.file(cfg)); else vscode.window.showInformationMessage('LazyGitVS: lazygit config not found; using defaults.'); } },
    { key: 'e', label: '$(edit) Edit lazygit config', description: cfg ?? 'No config loaded', run: async () => { if (cfg) await options.editConfig(cfg); else vscode.window.showInformationMessage('LazyGitVS: lazygit config not found; using defaults.'); } },
    { key: 'a', label: '$(git-commit) Show all branch log', description: 'git log --all --graph', run: async () => options.showAllBranchLog(false) },
    { key: 'A', label: '$(git-commit) Show all branch log reversed', description: 'git log --all --graph --reverse', run: async () => options.showAllBranchLog(true) },
    { key: 'u', label: '$(cloud-download) Check for updates', description: 'Use VS Code extension updates', run: async () => { await vscode.window.showInformationMessage('LazyGitVS updates are handled by VS Code / Marketplace.'); } },
    options.switchRepoItem,
  ];
}

/** Builds Tags panel command items including `<enter>` to inspect tag commits. */
export function buildTagCommandCatalog(options: {
  tag: Tag | undefined;
  keys: { createTag: string; select: string; new: string; pushTag: string; remove: string; enter: string };
  enterTagCommits: () => Promise<void>;
}): GitMenuItem[] {
  const { tag: t, keys } = options;
  const items: GitMenuItem[] = [
    { key: keys.createTag, label: '$(tag) Create tag at HEAD', description: 'git tag <name>', run: async () => { const name = await vscode.window.showInputBox({ title: 'Create tag at HEAD', validateInput: v => v.trim() ? undefined : 'Tag name required.' }); if (name?.trim()) await git(['tag', name.trim()]); } }
  ];
  if (!t) return items;
  items.unshift(
    { key: keys.enter, label: '$(list-unordered) View commits for tag', description: t.name, run: options.enterTagCommits },
    { key: keys.select, label: '$(debug-step-over) Checkout tag detached', description: t.name, danger: true, confirm: `Checkout ${t.name} as detached HEAD?`, args: ['checkout', t.name] }
  );
  items.push(
    { key: keys.new, label: '$(git-branch) New branch from tag', description: t.name, run: async () => { const name = await vscode.window.showInputBox({ title: `New branch from ${t.name}`, validateInput: v => v.trim() ? undefined : 'Branch name required.' }); if (name?.trim()) await git(['checkout', '-b', name.trim(), t.name]); } },
    { key: keys.pushTag, label: '$(repo-push) Push tag', description: t.name, args: ['push', 'origin', t.name] },
    { key: keys.remove, label: '$(trash) Delete tag', description: t.name, danger: true, confirm: `Delete tag ${t.name}?`, args: ['tag', '-d', t.name] }
  );
  return items;
}

async function promptAndAddRemote(nameTitle: string, placeHolder?: string): Promise<void> {
  const name = await vscode.window.showInputBox({ title: nameTitle, placeHolder, validateInput: v => v.trim() ? undefined : 'Remote name required.' });
  if (!name?.trim()) return;
  const url = await vscode.window.showInputBox({ title: `URL for remote ${name.trim()}`, validateInput: v => v.trim() ? undefined : 'Remote URL required.' });
  if (url?.trim()) await git(['remote', 'add', name.trim(), url.trim()]);
}

/** Builds Remotes panel commands for both the remotes list and remote-branch subview. */
export function buildRemoteCommandCatalog(options: {
  remote: Remote | undefined;
  remoteBranchesFor: Remote | undefined;
  selectedRemoteBranch: Branch | undefined;
  keys: { enter: string; select: string; new: string; edit: string; remove: string; fetchRemote: string; addForkRemote: string };
  enterRemote: () => Promise<void>;
  enterRemoteBranch: (branch: Branch) => Promise<void>;
}): GitMenuItem[] {
  const { remote: r, remoteBranchesFor, selectedRemoteBranch: rb, keys } = options;
  if (remoteBranchesFor) {
    const items: GitMenuItem[] = [
      { key: keys.fetchRemote, label: '$(sync) Fetch remote', description: remoteBranchesFor.name, args: ['fetch', remoteBranchesFor.name] },
    ];
    if (!rb) return items;
    const prefix = `${remoteBranchesFor.name}/`;
    const shortName = rb.name.startsWith(prefix) ? rb.name.slice(prefix.length) : rb.name;
    items.unshift(
      { key: keys.enter, label: '$(list-unordered) View commits', description: rb.name, run: async () => options.enterRemoteBranch(rb) },
      { key: keys.select, label: '$(git-branch) Checkout branch detached', description: rb.name, args: ['checkout', rb.name] }
    );
    items.push(
      { key: keys.new, label: '$(add) New local branch from remote', description: shortName, run: async () => { const name = await vscode.window.showInputBox({ title: `New branch from ${rb.name}`, value: shortName, validateInput: v => v.trim() ? undefined : 'Branch name required.' }); if (name?.trim()) await git(['checkout', '-b', name.trim(), rb.name]); } },
      { key: keys.remove, label: '$(trash) Delete remote branch', description: rb.name, danger: true, confirm: `Delete remote branch ${rb.name}?`, args: ['push', remoteBranchesFor.name, '--delete', shortName] }
    );
    return items;
  }
  const items: GitMenuItem[] = [
    { key: keys.new, label: '$(add) Add remote', description: 'git remote add <name> <url>', run: () => promptAndAddRemote('Add remote name') }
  ];
  if (!r) return items;
  items.unshift(
    { key: keys.enter, label: '$(list-unordered) View remote branches', description: r.name, run: options.enterRemote },
    { key: keys.fetchRemote, label: '$(sync) Fetch remote', description: r.name, args: ['fetch', r.name] }
  );
  items.push(
    { key: keys.edit, label: '$(edit) Edit remote URL', description: r.fetchUrl || r.pushUrl, run: async () => { const url = await vscode.window.showInputBox({ title: `Set URL for ${r.name}`, value: r.fetchUrl || r.pushUrl, validateInput: v => v.trim() ? undefined : 'Remote URL required.' }); if (url?.trim()) await git(['remote', 'set-url', r.name, url.trim()]); } },
    { key: keys.addForkRemote, label: '$(repo-forked) Add fork remote', description: 'git remote add <name> <url>', run: () => promptAndAddRemote('Fork remote name', 'fork') },
    { key: keys.remove, label: '$(trash) Remove remote', description: r.name, danger: true, confirm: `Remove remote ${r.name}?`, args: ['remote', 'remove', r.name] }
  );
  return items;
}

/** Builds Conflicts panel commands without inflating extension.ts line count. */
export function buildConflictCommandCatalog(
  conflict: ConflictFile | undefined,
  openMergeEditor: (filePath: string) => Promise<void>,
  openConflictItem: GitMenuItem,
): GitMenuItem[] {
  if (!conflict) return [];
  return [
    { key: '<enter>', label: '$(merge) Open merge editor', description: conflict.path, run: async () => openMergeEditor(conflict.path) },
    openConflictItem,
    { key: '1', label: '$(arrow-left) Choose ours', description: 'git checkout --ours', danger: true, confirm: `Accept ours for ${conflict.path}?`, args: ['checkout', '--ours', '--', conflict.path] },
    { key: '2', label: '$(arrow-right) Choose theirs', description: 'git checkout --theirs', danger: true, confirm: `Accept theirs for ${conflict.path}?`, args: ['checkout', '--theirs', '--', conflict.path] },
    { key: 'b', label: '$(split-horizontal) Keep both / manual merge', description: 'open merge editor for both sides', run: async () => openMergeEditor(conflict.path) },
    { key: 'm', label: '$(check) Mark resolved', description: 'git add', args: ['add', '--', conflict.path] }
  ];
}

/** Maps active lazygit config.yml customCommands for the current panel into GitMenuItems. */
export function buildCustomCommandMenuItems(
  rawCommands: readonly unknown[],
  panel: ViewPanel,
  commitFilesActive: boolean,
  templateContext: CustomCommandTemplateContext,
  showTextFn: ShowTextFn,
): GitMenuItem[] {
  return customCommandsForPanel(rawCommands, panel, commitFilesActive).map(spec => ({
    key: spec.key,
    label: `$(terminal) ${spec.description}`,
    description: spec.command,
    run: async () => {
      const form: Record<string, string> = {};
      for (const prompt of spec.prompts) {
        if (prompt.type === 'confirm') {
          const ok = await vscode.window.showWarningMessage(prompt.body || prompt.title || spec.description, { modal: true }, 'Confirm');
          if (ok !== 'Confirm') return;
        } else {
          const val = await vscode.window.showInputBox({
            title: prompt.title || spec.description,
            prompt: prompt.body,
            value: prompt.initialValue,
          });
          if (val === undefined) return;
          if (prompt.key) form[prompt.key] = val;
        }
      }
      const rendered = renderCustomCommandTemplate(spec.command, { ...templateContext, form });
      const gitArgv = parseSimpleGitArgv(rendered);
      if (gitArgv && spec.output !== 'terminal') {
        const output = await git(gitArgv);
        if ((spec.output === 'popup' || spec.output === 'log') && output.trim()) {
          await showTextFn(`Custom · ${spec.description}`, output, false, false);
        }
        return;
      }
      const cwd = workspaceRoot();
      if (!customCommandTerminal || customCommandTerminal.exitStatus) {
        customCommandTerminal = vscode.window.createTerminal({ name: 'LazyGitVS Custom Command', cwd });
      }
      customCommandTerminal.show(true);
      customCommandTerminal.sendText(rendered, true);
    },
  }));
}

/** Prompts for a ref (branch, tag, HEAD~1, or arbitrary revision) and opens its working-tree diff. */
export async function pickAndShowDiffAgainstRef(
  gitConfig: LazyGitGitRuntimeConfig,
  branches: readonly Branch[],
  tags: readonly Tag[],
  selectedFile: string | undefined,
  showTextFn: ShowTextFn,
): Promise<void> {
  const candidates: (vscode.QuickPickItem & { ref?: string; custom?: boolean })[] = [
    { label: '$(edit) Enter commit / ref...', description: 'branch, tag, commit SHA, or HEAD~N', custom: true },
    { label: 'HEAD~1', description: 'previous commit', ref: 'HEAD~1' },
    { label: 'HEAD', description: 'current HEAD', ref: 'HEAD' },
    ...branches.map(b => ({ label: b.name, description: `${b.kind} branch`, ref: b.name })),
    ...tags.map(t => ({ label: t.name, description: t.date || 'tag', ref: t.name })),
  ];
  const picked = await vscode.window.showQuickPick(candidates, { title: selectedFile ? `Diff ${selectedFile} against ref` : 'Diff working tree against ref' });
  if (!picked) return;
  let ref = picked.ref;
  if (picked.custom) {
    const typed = await vscode.window.showInputBox({ title: 'Diff against ref', placeHolder: 'e.g. main, v1.0.0, HEAD~2', validateInput: v => !v.trim() ? 'Ref required.' : v.trim().startsWith('-') ? 'Ref cannot start with -.' : undefined });
    if (!typed?.trim()) return;
    ref = typed.trim();
  }
  if (!ref) return;
  const args = ['diff', ...gitDiffConfigArgs(gitConfig, true), ref, ...(selectedFile ? ['--', selectedFile] : [])];
  const output = await git(args);
  await showTextFn(`Diff against ${ref}${selectedFile ? ` · ${selectedFile}` : ''}`, output || '(no differences)', false, false);
}

/** Builds Diffing menu QuickPick items outside the main controller. */
export function buildDiffingMenuItems(options: {
  gitConfig: LazyGitGitRuntimeConfig;
  universalKeymap: Record<string, unknown>;
  keyLabel: (value: unknown) => string;
  setStatus: (text: string) => void;
  diffAgainstRef: () => Promise<void>;
}): GitMenuItem[] {
  const { gitConfig: g, universalKeymap: u, keyLabel, setStatus } = options;
  return [
    { key: keyLabel(u.toggleWhitespaceInDiffView) || '<ctrl+w>', label: '$(whitespace) Toggle whitespace in diff view', description: g.ignoreWhitespaceInDiffView ? 'currently ignoring whitespace' : 'currently showing whitespace', run: async () => { g.ignoreWhitespaceInDiffView = !g.ignoreWhitespaceInDiffView; setStatus(`Whitespace ${g.ignoreWhitespaceInDiffView ? 'ignored' : 'shown'}`); } },
    { key: keyLabel(u.increaseContextInDiffView) || '}', label: '$(add) Increase diff context size', description: String(g.diffContextSize), run: async () => { g.diffContextSize = Math.min(99, Number(g.diffContextSize || 0) + 1); setStatus(`Diff context: ${g.diffContextSize}`); } },
    { key: keyLabel(u.decreaseContextInDiffView) || '{', label: '$(remove) Decrease diff context size', description: String(g.diffContextSize), run: async () => { g.diffContextSize = Math.max(0, Number(g.diffContextSize || 0) - 1); setStatus(`Diff context: ${g.diffContextSize}`); } },
    { key: keyLabel(u.increaseRenameSimilarityThreshold) || ')', label: '$(diff-renamed) Increase rename similarity threshold', description: String(g.renameSimilarityThreshold), run: async () => { g.renameSimilarityThreshold = Math.min(100, Number(g.renameSimilarityThreshold || 0) + 5); setStatus(`Rename similarity: ${g.renameSimilarityThreshold}%`); } },
    { key: keyLabel(u.decreaseRenameSimilarityThreshold) || '(', label: '$(diff-renamed) Decrease rename similarity threshold', description: String(g.renameSimilarityThreshold), run: async () => { g.renameSimilarityThreshold = Math.max(0, Number(g.renameSimilarityThreshold || 0) - 5); setStatus(`Rename similarity: ${g.renameSimilarityThreshold}%`); } },
    { key: 'r', label: '$(git-compare) Diff against ref...', description: 'branch, tag, commit, or HEAD~1', run: options.diffAgainstRef },
  ];
}

/** Picks the Files status filter mode via VS Code QuickPick. */
export async function pickFileStatusFilter(): Promise<'all' | 'staged' | 'unstaged' | 'tracked' | 'untracked' | undefined> {
  const item = await vscode.window.showQuickPick([
    { label: 'r No filter', value: 'all' as const },
    { label: 's Filter staged files', value: 'staged' as const },
    { label: 'u Filter unstaged files', value: 'unstaged' as const },
    { label: 't Filter tracked files', value: 'tracked' as const },
    { label: 'T Filter untracked files', value: 'untracked' as const },
  ], { title: 'Filtering menu' });
  return item?.value;
}

async function pickNamedMode<T extends string>(
  title: string,
  items: readonly (vscode.QuickPickItem & { mode: T })[],
): Promise<{ mode: T; label: string } | undefined> {
  const picked = await vscode.window.showQuickPick([...items], { title });
  return picked ? { mode: picked.mode, label: picked.label } : undefined;
}

/** Picks the Files sort order via VS Code QuickPick. */
export function pickFileSortMode(): Promise<{ mode: 'config' | 'name' | 'status'; label: string } | undefined> {
  return pickNamedMode('Files sort order', [
    { label: 'config', description: 'Use lazygit gui.fileTreeSortOrder', mode: 'config' },
    { label: 'name', description: 'Sort by path/name', mode: 'name' },
    { label: 'status', description: 'Sort by Git short status', mode: 'status' },
  ]);
}

/** Picks the Branches sort order via VS Code QuickPick. */
export function pickBranchSortMode(): Promise<{ mode: 'default' | 'name' | 'recent'; label: string } | undefined> {
  return pickNamedMode('Branch sort order', [
    { label: 'default', description: 'lazygit-style local/worktree/remote grouping', mode: 'default' },
    { label: 'name', description: 'Alphabetical', mode: 'name' },
    { label: 'recent', description: 'Current first, then kind/name', mode: 'recent' },
  ]);
}

/** Formats diagnostic extension runtime health state outside the core controller. */
export function buildHealthSnapshot(state: Record<string, unknown>, configFiles: readonly string[]): Record<string, unknown> {
  const cfg = vscode.workspace.getConfiguration('lazygitvs');
  return {
    ...state,
    config: {
      files: configFiles,
      showStatusBarMode: cfg.get<boolean>('showStatusBarMode', false),
      previewTabs: cfg.get<string>('previewTabs', 'single')
    },
  };
}

