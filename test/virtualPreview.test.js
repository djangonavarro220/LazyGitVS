const fs = require('fs');
const path = require('path');

const extensionSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
const previewSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'previewDocuments.ts'), 'utf8');
const workspaceActionsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'workspaceActions.ts'), 'utf8');
const src = `${extensionSrc}\n${previewSrc}\n${workspaceActionsSrc}`;
const pkg = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(src.includes('class VirtualPreviewProvider implements vscode.TextDocumentContentProvider'), 'missing virtual preview provider');
assert(src.includes("registerTextDocumentContentProvider('lazygitvs-preview'") || (src.includes('registerTextDocumentContentProvider(VIRTUAL_PREVIEW_SCHEME') && src.includes("VIRTUAL_PREVIEW_SCHEME = 'lazygitvs-preview'")), 'missing lazygitvs-preview provider registration');
assert(src.includes("vscode.workspace.openTextDocument(uri)"), 'showText should open virtual preview URI');
assert(!/openTextDocument\s*\(\s*\{\s*content\b/.test(src), 'LGVS generated preview text must not create Untitled content buffers via openTextDocument({ content })');
assert(src.includes('stripAnsi(content)'), 'showText should keep ANSI stripping before preview');
assert(pkg.includes('lazygitvs.previewTabs'), 'missing preview tab policy setting');
assert(pkg.includes('"default": "single"'), 'preview tab policy must default to a single dynamic LazyGitVS viewer');
assert(pkg.includes('"enum": [') && pkg.includes('"single"') && pkg.includes('"multiple"'), 'preview tab policy must preserve native file/diff cleanup choices');
assert(src.includes('closeLazyGitVSPreviewTabsIfSingle'), 'single preview mode must close older LazyGitVS preview tabs before opening a new dynamic one');
assert(src.includes('input?.uri?.scheme === VIRTUAL_PREVIEW_SCHEME'), 'single-preview cleanup must close lazygitvs-preview: virtual tabs without targeting ordinary user files by label only');
assert(src.includes("input?.viewType === 'lazygitvs.preview'"), 'single-preview cleanup must close older LazyGitVS webview preview tabs too');
assert(src.includes('input instanceof vscode.TabInputTextDiff') && src.includes("tab.label.startsWith('LazyGitVS:')"), 'legacy LazyGitVS: label fallback must be restricted to diff tabs, never ordinary user text files');
assert(src.includes('input instanceof vscode.TabInputWebview') && src.includes("tab.label.startsWith('LazyGitVS:')"), 'legacy LazyGitVS: webview preview fallback must be restricted to webview tabs, never ordinary user text files');
assert(src.includes('async function closeRichPreviewPanels()'), 'commit/stash hover previews must clean old rich webviews regardless of file preview policy');
assert(!/\|\|\s*tab\.label\.startsWith\('LazyGitVS:'\)/.test(src), 'single-preview cleanup must not close ordinary tabs by label-only fallback');
assert(src.includes('scheme: VIRTUAL_PREVIEW_SCHEME') && src.includes("VIRTUAL_PREVIEW_SCHEME = 'lazygitvs-preview'"), 'virtual preview URIs must be named lazygitvs-preview: documents');

const dogfood = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'dogfood-ui.js'), 'utf8');
assert(dogfood.includes('LGVS_DOGFOOD_FAST_PREVIEW_TABS'), 'preview-tabs dogfood lane must exist');
assert(dogfood.includes('lazygitvs-preview:'), 'preview-tabs dogfood must document/check the lazygitvs-preview: virtual document contract');
assert(dogfood.includes('Untitled'), 'preview-tabs dogfood must guard against Untitled preview buffer regressions');
assert(dogfood.includes('previewTabs multiple still keeps one transient rich preview'), 'preview-tabs dogfood must reproduce and assert the reported multiple-mode rich preview policy');
assert(dogfood.includes('^LazyGitVS\\b'), 'preview-tabs dogfood must count named virtual tabs like "LazyGitVS Branch ...", not only LazyGitVS: diff/webview tabs');

const Module = require('module');
const originalLoad = Module._load;
Module._load = function mockVscode(request, parent, isMain) {
  if (request === 'vscode') {
    return {
      EventEmitter: class {
        constructor() { this.event = () => ({ dispose() {} }); }
        fire() {}
      },
      Uri: {
        from: ({ scheme, path: p, query }) => ({ scheme, path: p, query, toString: () => `${scheme}:${p}?${query}` }),
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
let VirtualPreviewProvider;
try {
  delete require.cache[require.resolve('../out/previewDocuments')];
  ({ VirtualPreviewProvider } = require('../out/previewDocuments'));
} finally {
  Module._load = originalLoad;
}

const provider = new VirtualPreviewProvider();
const uris = [];
for (let i = 0; i < 52; i++) {
  uris.push(provider.set(`Preview #${i}`, `content-${i}`));
}
assert(uris[51].scheme === 'lazygitvs-preview' && uris[51].path === '/Preview 51.diff', 'virtual preview URI should sanitize filename');
assert(provider.provideTextDocumentContent(uris[0]) === '', 'oldest cached virtual previews beyond 48 entries must be evicted');
assert(provider.provideTextDocumentContent(uris[3]) === '', 'fourth oldest entry must be evicted when 52 previews are inserted');
assert(provider.provideTextDocumentContent(uris[4]) === 'content-4', '48th-newest entry must stay cached');
assert(provider.provideTextDocumentContent(uris[51]) === 'content-51', 'newest entry must stay cached');

console.log('virtualPreview tests passed');
