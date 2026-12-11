import * as vscode from 'vscode';
import { gutterBadge } from './gutterBadge';
import { hunkBodyLines, hunkChangedEditorLine, hunkSelectableLineIndexes, hunkStartLine, type Hunk } from './hunkPatch';

export type HunkDecorationSet = {
  unstagedHunk: vscode.TextEditorDecorationType;
  stagedHunk: vscode.TextEditorDecorationType;
  activeUnstagedHunk: vscode.TextEditorDecorationType;
  activeStagedHunk: vscode.TextEditorDecorationType;
  activeUnstagedLine: vscode.TextEditorDecorationType;
  activeStagedLine: vscode.TextEditorDecorationType;
  deletedGhost: vscode.TextEditorDecorationType;
  unstagedGutter: vscode.TextEditorDecorationType;
  stagedGutter: vscode.TextEditorDecorationType;
};

/** Allocates and registers all editor hunk/line decoration types on extension activation. */
export function createHunkDecorationSet(context: vscode.ExtensionContext): HunkDecorationSet {
  const set: HunkDecorationSet = {
    unstagedHunk: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: 'rgba(210, 153, 34, 0.13)', borderWidth: '0 0 0 2px', borderStyle: 'solid', borderColor: '#d29922' }),
    stagedHunk: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: 'rgba(46, 160, 67, 0.13)', borderWidth: '0 0 0 2px', borderStyle: 'solid', borderColor: '#2ea043' }),
    activeUnstagedHunk: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: 'rgba(210, 153, 34, 0.22)', overviewRulerColor: '#d29922', overviewRulerLane: vscode.OverviewRulerLane.Right, borderWidth: '1px 1px 1px 4px', borderStyle: 'solid', borderColor: '#d29922' }),
    activeStagedHunk: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: 'rgba(46, 160, 67, 0.22)', overviewRulerColor: '#2ea043', overviewRulerLane: vscode.OverviewRulerLane.Right, borderWidth: '1px 1px 1px 4px', borderStyle: 'solid', borderColor: '#2ea043' }),
    activeUnstagedLine: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: 'rgba(210, 153, 34, 0.32)', border: '1px solid #d29922' }),
    activeStagedLine: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: 'rgba(46, 160, 67, 0.30)', border: '1px solid #2ea043' }),
    deletedGhost: vscode.window.createTextEditorDecorationType({ isWholeLine: true }),
    unstagedGutter: vscode.window.createTextEditorDecorationType({ gutterIconPath: gutterBadge('U', '#d29922'), gutterIconSize: 'contain' }),
    stagedGutter: vscode.window.createTextEditorDecorationType({ gutterIconPath: gutterBadge('S', '#2ea043'), gutterIconSize: 'contain' }),
  };
  context.subscriptions.push(...Object.values(set));
  return set;
}

/** Clears every hunk, line, ghost, and gutter decoration from an editor. */
export function clearHunkDecorationsForEditor(set: HunkDecorationSet, editor: vscode.TextEditor): void {
  for (const decoration of Object.values(set)) editor.setDecorations(decoration, []);
}

export function editorLineRange(editor: vscode.TextEditor, lineIndex: number): vscode.Range {
  const line = Math.min(Math.max(0, lineIndex), Math.max(0, editor.document.lineCount - 1));
  return new vscode.Range(line, 0, line, editor.document.lineAt(line).range.end.character);
}

export function hunkChangedEditorRanges(hunk: Hunk, editor: vscode.TextEditor): vscode.Range[] {
  const changed = hunkSelectableLineIndexes(hunk);
  if (!changed.length) return [editorLineRange(editor, hunkStartLine(hunk))];
  const lines = Array.from(new Set(changed.map(index => hunkChangedEditorLine(hunk, index)))).sort((a, b) => a - b);
  return lines.map(line => editorLineRange(editor, line));
}

export function deletedGhostDecorations(hunk: Hunk, editor: vscode.TextEditor): vscode.DecorationOptions[] {
  const body = hunkBodyLines(hunk);
  const groups = new Map<number, string[]>();
  let newLine = hunkStartLine(hunk);
  for (const line of body) {
    if (line.startsWith('-')) {
      const anchor = Math.min(Math.max(0, newLine), Math.max(0, editor.document.lineCount - 1));
      const deleted = line.slice(1) || '␠';
      groups.set(anchor, [...(groups.get(anchor) ?? []), deleted]);
    } else if (!line.startsWith('\\')) newLine++;
  }
  return [...groups.entries()].map(([line, deleted]) => ({
    range: editorLineRange(editor, line),
    hoverMessage: `Deleted staged text:\n\n${deleted.map(text => `- ${text}`).join('\n')}`,
    renderOptions: { before: { contentText: deleted.map(text => `− ${text}`).join('  ⏎  '), color: '#f85149', backgroundColor: 'rgba(248,81,73,0.14)', fontStyle: 'italic', textDecoration: 'line-through; margin-right: 1ch;' } }
  }));
}

export function rangeLineSet(ranges: vscode.Range[]): Set<number> {
  return new Set(ranges.map(range => range.start.line));
}

export function excludeRangeLines(ranges: vscode.Range[], blocked: Set<number>): vscode.Range[] {
  return blocked.size ? ranges.filter(range => !blocked.has(range.start.line)) : ranges;
}
