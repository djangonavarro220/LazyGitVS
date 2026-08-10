import type { Branch } from './gitService';

export type RemoteCheckoutMode = 'tracking' | 'detached';
export type RemoteBranchAction = 'checkout' | 'new';
export type BranchIdentity = { kind: 'local' | 'remote'; name: string };

export type RemoteCheckoutMenuItem = {
  label: string;
  detail: string;
  mode: RemoteCheckoutMode;
};

export type RemoteCheckoutMenu = {
  title: string;
  prompt: string;
  items: readonly [RemoteCheckoutMenuItem, RemoteCheckoutMenuItem];
};

export type RemoteBranchNamePrompt = {
  title: string;
  value: string;
};

export type RemoteBranchCheckoutUi = {
  chooseCheckoutMode: (menu: RemoteCheckoutMenu) => Promise<RemoteCheckoutMode | undefined>;
  promptBranchName: (prompt: RemoteBranchNamePrompt) => Promise<string | undefined>;
  confirmAutostash: (title: string, prompt: string) => Promise<boolean>;
};

export type RemoteBranchCheckoutOptions = {
  action: RemoteBranchAction;
  remoteRef: string;
  cwd: string;
  localBranches: readonly (string | Pick<Branch, 'kind' | 'name'>)[];
  getLocalBranches?: () => Promise<readonly (string | Pick<Branch, 'kind' | 'name'>)[]>;
  runGit: (args: string[], cwd: string) => Promise<string>;
  ui: RemoteBranchCheckoutUi;
  revalidateTarget?: () => Promise<void>;
  revalidateRepository?: () => Promise<void>;
  refreshBranches?: (identity: BranchIdentity) => Promise<void>;
  refreshAndSelect?: (identity: BranchIdentity) => Promise<void>;
};

export type RemoteBranchCheckoutVscodeOptions = Omit<RemoteBranchCheckoutOptions, 'ui'>;

export type RemoteBranchControllerContext = { repoPath: string; head: Promise<{ value?: string; error?: unknown }>; selectionEpoch: number };
export type RemoteBranchControllerOptions = {
  action: RemoteBranchAction;
  branch: Pick<Branch, 'kind' | 'name'>;
  context: RemoteBranchControllerContext;
  getActiveRepository: () => string | undefined;
  getSelectionEpoch: () => number;
  getSelectedBranch: () => Pick<Branch, 'kind' | 'name'> | undefined;
  runGit: (args: string[], cwd: string) => Promise<string>;
  refreshBranchesStrict: (loadBranches: () => Promise<Branch[]>) => Promise<Branch[]>;
  loadBranches: () => Promise<Branch[]>;
  publishBranchesAndSelect: (branches: Branch[], identity: BranchIdentity) => number;
  runCheckout?: (options: RemoteBranchCheckoutVscodeOptions) => Promise<boolean>;
};

export const AUTOSTASH_TITLE = 'Autostash?';
export const AUTOSTASH_PROMPT = 'You must stash and pop your changes to bring them across. Do this automatically? (enter/esc)';
export const REMOTE_CHECKOUT_PROMPT = 'How would you like to check out this branch?';
const AUTOSTASH_STASH_REF = 'refs/stash@{0}';

const TRACKING_TOOLTIP = 'Checkout the remote branch as a local branch, tracking the remote branch.';
const DETACHED_TOOLTIP = 'Checkout the remote branch as a detached head, which can be useful if you just want to test the branch but not work on it yourself. You can still create a local branch from it later.';

export function strippedRemoteBranchName(remoteRef: string): string {
  const separator = remoteRef.indexOf('/');
  return separator < 0 ? remoteRef : remoteRef.slice(separator + 1);
}

export function remoteCheckoutMenu(remoteRef: string): RemoteCheckoutMenu {
  return {
    title: `Checkout ${remoteRef}`,
    prompt: REMOTE_CHECKOUT_PROMPT,
    items: [
      { label: 'New local branch', detail: TRACKING_TOOLTIP, mode: 'tracking' },
      { label: 'Detached head', detail: DETACHED_TOOLTIP, mode: 'detached' },
    ],
  };
}

export function remoteBranchNamePrompt(remoteRef: string): RemoteBranchNamePrompt {
  return {
    title: `New branch name (branch is off of '${remoteRef}')`,
    value: strippedRemoteBranchName(remoteRef),
  };
}

export function trackingBranchArgs(localName: string, remoteRef: string): string[] {
  return ['branch', '--track', localName, remoteRef];
}

export function remoteCheckoutArgs(remoteRef: string, mode: RemoteCheckoutMode, localName = strippedRemoteBranchName(remoteRef)): string[] {
  return mode === 'tracking' ? ['checkout', localName] : ['checkout', remoteRef];
}

export function remoteNewBranchArgs(remoteRef: string, localName: string): string[] {
  return localName === strippedRemoteBranchName(remoteRef)
    ? ['checkout', '-b', localName, remoteRef]
    : ['checkout', '-b', localName, remoteRef, '--no-track'];
}

export function branchIdentityIndex(branches: readonly Pick<Branch, 'kind' | 'name'>[], identity: BranchIdentity): number {
  return branches.findIndex(branch => branch.kind === identity.kind && branch.name === identity.name);
}

function localBranchNames(branches: RemoteBranchCheckoutOptions['localBranches']): Set<string> {
  return new Set(branches.map(branch => typeof branch === 'string' ? branch : branch.kind === 'local' ? branch.name : ''));
}

async function readLocalBranchNames(options: RemoteBranchCheckoutOptions): Promise<Set<string>> {
  return localBranchNames(options.getLocalBranches ? await options.getLocalBranches() : options.localBranches);
}

function sameBranchNames(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every(name => right.has(name));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCheckoutOverwriteError(error: unknown): boolean {
  return /would be overwritten|local changes.*overwrite|untracked working tree file.*would be overwritten/i.test(errorMessage(error));
}

async function trackedWorktreeIsDirty(options: RemoteBranchCheckoutOptions): Promise<boolean> {
  const status = await options.runGit(['status', '--porcelain=v1', '--untracked-files=no'], options.cwd);
  return status.trim().length > 0;
}

async function refresh(options: RemoteBranchCheckoutOptions, identity: BranchIdentity): Promise<void> {
  await options.refreshAndSelect?.(identity);
}

async function checkoutWithAutostash(
  options: RemoteBranchCheckoutOptions,
  checkoutArgs: string[],
  selectedIdentity: BranchIdentity,
  stashMessage: string,
): Promise<boolean> {
  try {
    await options.runGit(checkoutArgs, options.cwd);
  } catch (error) {
    if (!isCheckoutOverwriteError(error)) throw error;
    let dirty = false;
    try { dirty = await trackedWorktreeIsDirty(options); } catch { throw error; }
    if (!dirty) throw error;
    const accepted = await options.ui.confirmAutostash(AUTOSTASH_TITLE, AUTOSTASH_PROMPT);
    if (!accepted) return false;
    await options.revalidateRepository?.();
    await options.runGit(['stash', 'push', '-m', stashMessage], options.cwd);
    await options.revalidateRepository?.();
    await options.runGit(checkoutArgs, options.cwd);
    let popError: unknown;
    try {
      await options.runGit(['stash', 'pop', AUTOSTASH_STASH_REF], options.cwd);
    } catch (errorAfterCheckout) {
      popError = errorAfterCheckout;
    }
    await refresh(options, selectedIdentity);
    if (popError) throw popError;
    return true;
  }
  await refresh(options, selectedIdentity);
  return true;
}

async function checkoutNewBranchWithAutostash(
  options: RemoteBranchCheckoutOptions,
  checkoutArgs: string[],
  localName: string,
): Promise<boolean> {
  return checkoutWithAutostash(
    options,
    checkoutArgs,
    { kind: 'local', name: localName },
    `Auto-stashing changes for creating new branch ${localName}`,
  );
}

export async function runRemoteBranchCheckout(options: RemoteBranchCheckoutOptions): Promise<boolean> {
  await options.revalidateTarget?.();
  const localName = strippedRemoteBranchName(options.remoteRef);
  if (options.action === 'new') {
    const enteredName = await options.ui.promptBranchName(remoteBranchNamePrompt(options.remoteRef));
    const name = enteredName?.trim();
    if (!name) return false;
    await options.revalidateTarget?.();
    await readLocalBranchNames(options);
    return checkoutNewBranchWithAutostash(options, remoteNewBranchArgs(options.remoteRef, name), name);
  }

  const localNamesBeforeMenu = await readLocalBranchNames(options);
  if (localNamesBeforeMenu.has(localName)) {
    return checkoutWithAutostash(options, ['checkout', localName], { kind: 'local', name: localName }, `Auto-stashing changes for checking out ${localName}`);
  }

  const mode = await options.ui.chooseCheckoutMode(remoteCheckoutMenu(options.remoteRef));
  if (!mode) return false;
  await options.revalidateTarget?.();
  const localNamesAfterMenu = await readLocalBranchNames(options);
  if (!sameBranchNames(localNamesBeforeMenu, localNamesAfterMenu)) throw new Error('LazyGitVS: local branches changed while choosing a remote branch action. Try again.');
  if (mode === 'tracking') {
    await options.runGit(trackingBranchArgs(localName, options.remoteRef), options.cwd);
    await options.refreshBranches?.({ kind: 'local', name: localName });
    await options.revalidateRepository?.();
    return checkoutWithAutostash(options, ['checkout', localName], { kind: 'local', name: localName }, `Auto-stashing changes for checking out ${localName}`);
  }
  return checkoutWithAutostash(options, remoteCheckoutArgs(options.remoteRef, mode), { kind: 'remote', name: options.remoteRef }, `Auto-stashing changes for checking out ${options.remoteRef}`);
}

export async function runRemoteBranchCheckoutController(options: RemoteBranchControllerOptions): Promise<boolean> {
  const headResult = await options.context.head;
  if (headResult.error) throw headResult.error;
  const expectedHead = (headResult.value || '').trim();
  const ensureActiveRepository = () => {
    if (options.getActiveRepository() !== options.context.repoPath) throw new Error('LazyGitVS: repository changed while choosing a remote branch action. Try again.');
  };
  const ensureRepository = async () => {
    ensureActiveRepository();
    if ((await options.runGit(['rev-parse', '--verify', 'HEAD'], options.context.repoPath)).trim() !== expectedHead) throw new Error('LazyGitVS: HEAD changed while choosing a remote branch action. Try again.');
  };
  const ensureTarget = async () => {
    await ensureRepository();
    if (options.getSelectionEpoch() !== options.context.selectionEpoch) throw new Error('LazyGitVS: branch selection changed while choosing a remote branch action. Try again.');
    const selected = options.getSelectedBranch();
    if (selected?.kind !== 'remote' || selected.name !== options.branch.name) throw new Error('LazyGitVS: selected remote branch changed while choosing an action. Try again.');
    await options.runGit(['show-ref', '--verify', `refs/remotes/${options.branch.name}`], options.context.repoPath);
  };
  const getLocalBranches = async () => {
    await ensureTarget();
    const names = (await options.runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], options.context.repoPath)).split('\n').filter(Boolean);
    await ensureTarget();
    return names;
  };
  const refreshBranchesStrict = async (identity: BranchIdentity) => {
    const refreshSelectionEpoch = options.getSelectionEpoch();
    ensureActiveRepository();
    const liveBranches = await options.refreshBranchesStrict(options.loadBranches);
    ensureActiveRepository();
    if (options.getSelectionEpoch() !== refreshSelectionEpoch) throw new Error('LazyGitVS: branch selection changed during remote checkout refresh.');
    if (options.publishBranchesAndSelect(liveBranches, identity) < 0) throw new Error(`LazyGitVS: checked-out branch ${identity.name} is missing after refresh.`);
  };
  return (options.runCheckout ?? runRemoteBranchCheckoutWithVscode)({ action: options.action, remoteRef: options.branch.name, cwd: options.context.repoPath, localBranches: [], getLocalBranches, runGit: options.runGit, revalidateTarget: ensureTarget, revalidateRepository: ensureRepository, refreshBranches: refreshBranchesStrict, refreshAndSelect: refreshBranchesStrict });
}

export async function runRemoteBranchCheckoutWithVscode(options: RemoteBranchCheckoutVscodeOptions): Promise<boolean> {
  const vscode = await import('vscode');
  return runRemoteBranchCheckout({ ...options, ui: {
    chooseCheckoutMode: async menu => (await vscode.window.showQuickPick(menu.items.map(item => ({ label: item.label, detail: item.detail, mode: item.mode })), { title: menu.title, placeHolder: menu.prompt }))?.mode,
    promptBranchName: async prompt => vscode.window.showInputBox({ title: prompt.title, value: prompt.value, validateInput: (value: string) => value.trim() ? undefined : 'Branch name required.' }),
    confirmAutostash: async (title, prompt) => await vscode.window.showWarningMessage(title, { modal: true, detail: prompt }, 'Yes') === 'Yes',
  } });
}
