import type { ViewPanel } from './panels';

export type CustomCommandPrompt = {
  type: 'confirm' | 'input' | string;
  title?: string;
  body?: string;
  key?: string;
  initialValue?: string;
};

export type CustomCommandSpec = {
  key: string;
  command: string;
  context: string;
  description: string;
  output: 'terminal' | 'popup' | 'log' | 'none';
  prompts: CustomCommandPrompt[];
};

export type CustomCommandTemplateContext = {
  selectedFile?: string;
  selectedLocalBranch?: string;
  selectedRemoteBranch?: string;
  selectedBranch?: string;
  checkedOutBranch?: string;
  selectedCommitHash?: string;
  selectedCommitFile?: string;
  selectedTag?: string;
  selectedRemote?: string;
  selectedStashIndex?: string;
  form?: Record<string, string>;
};

const CONTEXT_PANEL_MAP: Record<string, { panel: ViewPanel; requireCommitFiles?: boolean }> = {
  status: { panel: 'status' },
  files: { panel: 'files' },
  localBranches: { panel: 'branches' },
  remoteBranches: { panel: 'branches' },
  branches: { panel: 'branches' },
  commits: { panel: 'commits', requireCommitFiles: false },
  subCommits: { panel: 'commits', requireCommitFiles: false },
  commitFiles: { panel: 'commits', requireCommitFiles: true },
  stash: { panel: 'stash' },
  tags: { panel: 'tags' },
  remotes: { panel: 'remotes' },
};

function normalizeOutput(value: unknown): CustomCommandSpec['output'] {
  if (value === 'terminal' || value === 'popup' || value === 'log' || value === 'none') return value;
  return 'popup';
}

/** Parses raw lazygit customCommands entries into validated runtime definitions. */
export function parseCustomCommands(rawCommands: readonly unknown[]): CustomCommandSpec[] {
  const specs: CustomCommandSpec[] = [];
  for (const raw of rawCommands) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const key = typeof entry.key === 'string' ? entry.key.trim() : '';
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    const context = typeof entry.context === 'string' && entry.context.trim() ? entry.context.trim() : 'global';
    if (!key || !command) continue;
    const description = typeof entry.description === 'string' && entry.description.trim()
      ? entry.description.trim()
      : command;
    const prompts: CustomCommandPrompt[] = Array.isArray(entry.prompts)
      ? entry.prompts
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map(item => ({
            type: typeof item.type === 'string' ? item.type : 'input',
            title: typeof item.title === 'string' ? item.title : undefined,
            body: typeof item.body === 'string' ? item.body : undefined,
            key: typeof item.key === 'string' ? item.key : undefined,
            initialValue: typeof item.initialValue === 'string' ? item.initialValue : undefined,
          }))
      : [];
    specs.push({
      key,
      command,
      context,
      description,
      output: normalizeOutput(entry.output),
      prompts,
    });
  }
  return specs;
}

/** Checks whether a custom command context applies to the current panel and drilldown state. */
export function customCommandMatchesPanel(context: string, panel: ViewPanel, commitFilesActive = false): boolean {
  const tokens = context.split(',').map(part => part.trim()).filter(Boolean);
  if (!tokens.length) return true;
  for (const token of tokens) {
    if (token === 'global') return true;
    const mapped = CONTEXT_PANEL_MAP[token];
    if (!mapped || mapped.panel !== panel) continue;
    if (mapped.requireCommitFiles !== undefined && mapped.requireCommitFiles !== commitFilesActive) continue;
    return true;
  }
  return false;
}

/** Filters parsed customCommands down to those active for the given panel. */
export function customCommandsForPanel(
  rawCommands: readonly unknown[],
  panel: ViewPanel,
  commitFilesActive = false,
): CustomCommandSpec[] {
  return parseCustomCommands(rawCommands).filter(spec => customCommandMatchesPanel(spec.context, panel, commitFilesActive));
}

/** Collects unique normalized keys configured across all lazygit customCommands entries. */
export function collectCustomCommandKeys(rawCommands: readonly unknown[]): string[] {
  return Array.from(new Set(parseCustomCommands(rawCommands).map(spec => spec.key)));
}

function shellQuote(value: string): string {
  if (!value) return "''";
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function resolveTemplateVariable(expression: string, context: CustomCommandTemplateContext): { value: string; forceQuote: boolean } {
  const parts = expression.split('|').map(part => part.trim()).filter(Boolean);
  const pathExpr = parts[0] ?? '';
  const forceQuote = parts.slice(1).includes('quote');
  let value = '';
  if (pathExpr === '.SelectedFile.Name') value = context.selectedFile ?? '';
  else if (pathExpr === '.SelectedLocalBranch.Name') value = context.selectedLocalBranch ?? '';
  else if (pathExpr === '.SelectedRemoteBranch.Name') value = context.selectedRemoteBranch ?? '';
  else if (pathExpr === '.SelectedBranch.Name') value = context.selectedBranch ?? context.selectedLocalBranch ?? context.selectedRemoteBranch ?? '';
  else if (pathExpr === '.CheckedOutBranch.Name') value = context.checkedOutBranch ?? '';
  else if (pathExpr === '.SelectedCommit.Sha' || pathExpr === '.SelectedCommit.Hash') value = context.selectedCommitHash ?? '';
  else if (pathExpr === '.SelectedCommitFile.Name') value = context.selectedCommitFile ?? '';
  else if (pathExpr === '.SelectedTag.Name') value = context.selectedTag ?? '';
  else if (pathExpr === '.SelectedRemote.Name') value = context.selectedRemote ?? '';
  else if (pathExpr === '.SelectedStash.Index') value = context.selectedStashIndex ?? '';
  else if (pathExpr.startsWith('.Form.')) value = context.form?.[pathExpr.slice(6)] ?? '';
  return { value, forceQuote };
}

/** Expands supported lazygit template placeholders with safe quoting for shell safety. */
export function renderCustomCommandTemplate(template: string, context: CustomCommandTemplateContext): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, expr: string, offset: number, full: string) => {
    const { value, forceQuote } = resolveTemplateVariable(expr, context);
    const prev = offset > 0 ? full[offset - 1] : '';
    const afterOffset = offset + _match.length;
    const next = afterOffset < full.length ? full[afterOffset] : '';
    const alreadySingleQuoted = prev === "'" && next === "'";
    const alreadyDoubleQuoted = prev === '"' && next === '"';
    if (alreadySingleQuoted) return value.replace(/'/g, `'\\''`);
    if (alreadyDoubleQuoted) return value.replace(/([\\"`$])/g, '\\$1');
    return forceQuote ? `'${value.replace(/'/g, `'\\''`)}'` : shellQuote(value);
  });
}

/** Tokenizes a shell command line into words while honoring single/double quotes and backslash escapes. */
export function splitCommandWords(command: string): string[] | undefined {
  const words: string[] = [];
  let current = '';
  let quote: 'single' | 'double' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === 'single') {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') quote = undefined;
      else if (ch === '\\' && i + 1 < command.length) current += command[++i];
      else current += ch;
      continue;
    }
    if (ch === "'") { quote = 'single'; continue; }
    if (ch === '"') { quote = 'double'; continue; }
    if (/\s/.test(ch)) {
      if (current) { words.push(current); current = ''; }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) current += command[++i];
    else current += ch;
  }
  if (quote) return undefined;
  if (current) words.push(current);
  return words;
}

/** Parses simple `git ...` commands into argv when no shell operators are present. */
export function parseSimpleGitArgv(command: string): string[] | undefined {
  if (/[;&|><`\n]|\$\(/.test(command)) return undefined;
  const words = splitCommandWords(command);
  if (!words || words[0] !== 'git' || words.length < 2) return undefined;
  return words.slice(1);
}
