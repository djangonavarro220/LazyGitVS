const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const vm = require('vm');
const { normalizeWebviewMessage } = require('../out/webviewSecurity');
const { VIEW_IDS } = require('../out/panels');

assert.deepStrictEqual(normalizeWebviewMessage({ type: 'webviewReady' }), { type: 'webviewReady' });

function runIncrementalWebviewHarness() {
  const originalLoad = Module._load;
  const providers = {};
  const commandsMap = {};
  const subscriptions = [];
  const noopDisposable = { dispose() {} };
  const mockVscode = {
    ViewColumn: { Active: 1 },
    OverviewRulerLane: { Right: 2 },
    TreeItemCollapsibleState: { None: 0 },
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    EventEmitter: class {
      constructor() { this.event = () => noopDisposable; }
      fire() {}
      dispose() {}
    },
    Uri: {
      parse: value => ({ toString: () => value, scheme: 'http', fsPath: value }),
      file: value => ({ toString: () => `file://${value}`, scheme: 'file', fsPath: value }),
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    workspace: {
      workspaceFolders: [],
      getConfiguration: () => ({ get: (_k, d) => d }),
      createFileSystemWatcher: () => ({
        onDidChange: () => noopDisposable,
        onDidCreate: () => noopDisposable,
        onDidDelete: () => noopDisposable,
        dispose: () => {},
      }),
      onDidChangeConfiguration: () => noopDisposable,
      registerTextDocumentContentProvider: () => noopDisposable,
    },
    window: {
      state: { focused: true },
      visibleTextEditors: [],
      createTextEditorDecorationType: () => noopDisposable,
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '', name: '' }),
      onDidChangeActiveTextEditor: () => noopDisposable,
      onDidChangeWindowState: () => noopDisposable,
      registerWebviewViewProvider: (id, provider) => { providers[id] = provider; return noopDisposable; },
      showErrorMessage: () => undefined,
      showInformationMessage: () => undefined,
    },
    commands: {
      executeCommand: async () => undefined,
      registerCommand: (id, fn) => { commandsMap[id] = fn; return noopDisposable; },
    },
  };

  let extModule;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../out/extension')];
    extModule = require('../out/extension');
  } finally {
    Module._load = originalLoad;
  }

  const fakeContext = {
    subscriptions,
    workspaceState: {
      get: (_k, d) => d,
      update: async () => undefined,
    },
  };

  extModule.activate(fakeContext);
  const filesProvider = providers[VIEW_IDS.files];
  const branchesProvider = providers[VIEW_IDS.branches];
  const statusProvider = providers[VIEW_IDS.status];
  assert(filesProvider && branchesProvider && statusProvider, 'WebviewViewProviders must register via VIEW_IDS');

  function createMockView() {
    const view = {
      visible: true,
      htmlSetCount: 0,
      lastHtml: '',
      postedMessages: [],
      messageHandler: undefined,
      visibilityHandler: undefined,
      disposeHandler: undefined,
      webview: {
        options: {},
        cspSource: 'vscode-webview://test',
        get html() { return view.lastHtml; },
        set html(value) { view.htmlSetCount++; view.lastHtml = value; },
        onDidReceiveMessage: fn => { view.messageHandler = fn; return noopDisposable; },
        postMessage: async msg => { view.postedMessages.push(msg); return true; },
      },
      onDidChangeVisibility: fn => { view.visibilityHandler = fn; return noopDisposable; },
      onDidDispose: fn => { view.disposeHandler = fn; return noopDisposable; },
      show: () => {},
    };
    return view;
  }

  const fakeWebviewView = createMockView();
  const fakeBranchesView = createMockView();
  const fakeStatusView = createMockView();

  filesProvider.resolveWebviewView(fakeWebviewView);
  branchesProvider.resolveWebviewView(fakeBranchesView);
  statusProvider.resolveWebviewView(fakeStatusView);
  assert.strictEqual(fakeWebviewView.htmlSetCount, 1, 'initial attach sets HTML once');
  assert(fakeWebviewView.lastHtml.includes("event.data.type==='renderUpdate'"), 'initial HTML handles incremental renderUpdate messages');
  assert(fakeWebviewView.lastHtml.includes("vscode.postMessage({type:'webviewReady'})"), 'initial HTML notifies extension when ready');
  assert(fakeWebviewView.lastHtml.includes("Home:'<home>',End:'<end>'"), 'webview key normalizer must map Home and End to <home>/<end>');
  assert(fakeStatusView.lastHtml.includes('status-repo'), 'Status webview must render repository rows');
  assert(fakeWebviewView.lastHtml.includes("if(d.activeRowId)syncPanelSelection();else{document.body.removeAttribute('aria-activedescendant')"), 'clearing panel focus must clear stale aria-selected row highlight');

  const scriptMatch = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(fakeStatusView.lastHtml);
  assert(scriptMatch, 'generated webview HTML must include inline script');
  const vmListeners = {};
  const vmPosted = [];
  const noopEl = {
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    querySelector() { return null; },
    scrollIntoView() {},
  };
  const sandbox = {
    acquireVsCodeApi: () => Object.freeze({ postMessage: msg => vmPosted.push(msg), getState: () => undefined, setState() {} }),
    window: { addEventListener: (type, fn) => { (vmListeners[type] ||= []).push(fn); } },
    document: {
      body: { ...noopEl, focus() {}, getAttribute() { return ''; } },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  vm.runInNewContext(scriptMatch[1], sandbox);
  for (const fn of vmListeners.message || []) {
    fn({ data: { type: 'renderUpdate', panel: 'commits', title: 'Commit files', showTitle: false, keyboardEnabled: true, commitFilesCapability: 'cap-frozen-test', selectedRowId: 'lgvs-row-0', activeRowId: 'lgvs-row-0' } });
  }
  for (const fn of vmListeners.keydown || []) {
    fn({ key: 'ArrowDown', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, preventDefault() {} });
  }
  assert(
    vmPosted.some(m => m.type === 'move' && m.delta === 1 && m.capability === 'cap-frozen-test'),
    'frozen acquireVsCodeApi() must still forward commitFilesCapability on webview messages'
  );

  return (async () => {
    await fakeWebviewView.messageHandler({ type: 'webviewReady' });
    await fakeBranchesView.messageHandler({ type: 'webviewReady' });
    const countBefore = fakeWebviewView.htmlSetCount;
    // Focus branches view -> re-renders previous panel (files) incrementally via renderUpdate
    await fakeBranchesView.messageHandler({ type: 'focusArea', area: 'panel' });
    assert.strictEqual(fakeWebviewView.htmlSetCount, countBefore, 'subsequent updates must NOT rebuild full HTML once webviewReady arrived');
    assert(fakeWebviewView.postedMessages.some(m => m.type === 'renderUpdate'), 'must post incremental renderUpdate messages');

    // Hidden panel defers updates cleanly until visible again
    const updatesBeforeHide = fakeWebviewView.postedMessages.filter(m => m.type === 'renderUpdate').length;
    fakeWebviewView.visible = false;
    fakeWebviewView.visibilityHandler();
    await fakeWebviewView.messageHandler({ type: 'focusArea', area: 'panel' });
    // Now switching back to branches attempts to render hidden files -> deferred in dirtyPanels until visible
    await fakeBranchesView.messageHandler({ type: 'focusArea', area: 'panel' });
    assert.strictEqual(
      fakeWebviewView.postedMessages.filter(m => m.type === 'renderUpdate').length,
      updatesBeforeHide,
      'hidden ready panel must defer renderUpdate messages until visible'
    );
    fakeWebviewView.visible = true;
    fakeWebviewView.visibilityHandler();
    assert.strictEqual(
      fakeWebviewView.postedMessages.filter(m => m.type === 'renderUpdate').length,
      updatesBeforeHide + 1,
      'becoming visible must flush deferred dirty panel incrementally'
    );

    // Pre-webviewReady updates on Status must coalesce without rewriting HTML and block stray panel focus steals.
    await commandsMap['lazygitvs.focusPanel1']();
    assert.strictEqual(fakeStatusView.htmlSetCount, 1, 'pre-webviewReady render must not overwrite initial status HTML');
    assert.strictEqual(fakeStatusView.postedMessages.filter(m => m.type === 'renderUpdate').length, 0, 'pre-webviewReady updates must wait for webviewReady before postMessage');
    await fakeStatusView.messageHandler({ type: 'webviewReady' });
    assert.strictEqual(fakeStatusView.htmlSetCount, 1, 'webviewReady flush must not rebuild initial HTML');
    assert(fakeStatusView.postedMessages.some(m => m.type === 'renderUpdate'), 'webviewReady must flush coalesced dirty renderUpdate');
    const statusUpdatesBeforeStray = fakeStatusView.postedMessages.filter(m => m.type === 'renderUpdate').length;
    await fakeWebviewView.messageHandler({ type: 'focusArea', area: 'panel' });
    assert.strictEqual(
      fakeStatusView.postedMessages.filter(m => m.type === 'renderUpdate').length,
      statusUpdatesBeforeStray,
      'pendingFocusOwner guard must block async focusArea steals from non-owner views'
    );

    // Cleanup timer & subscriptions cleanly on deactivate/dispose
    const controller = subscriptions.find(s => typeof s.dispose === 'function' && s !== noopDisposable && s.constructor?.name === 'LazyGitVSController');
    assert(controller, 'controller must be registered in context.subscriptions for cleanup');
    controller.dispose();
    fakeWebviewView.disposeHandler();
    fakeBranchesView.disposeHandler();
    fakeStatusView.disposeHandler();
  })();
}

(async () => {
  await runIncrementalWebviewHarness();
  const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  assert(extensionSource.includes('this.runtimeIntervalRegistered'), 'ensureRuntimeInterval must register cleanup once instead of leaking subscriptions');
  assert(extensionSource.includes('this.focusTimers'), 'focus setTimeout handles must be tracked and cleared on dispose/reset');
  assert.strictEqual((extensionSource.match(/this\.virtualRows\(/g) || []).length >= 7, true, 'all large panel lists must render through virtualRows');
  const postedTypes = Array.from(extensionSource.matchAll(/vscode\.postMessage\(\{\s*type:\s*'([^']+)'/g), m => m[1]);
  assert(postedTypes.length >= 20, 'expected webview postMessage call sites');
  for (const type of new Set(postedTypes)) {
    assert.deepStrictEqual(normalizeWebviewMessage({ type }), { type }, `webview message type '${type}' must be allowed in webviewSecurity.ts`);
  }
  console.log('incrementalWebviewRender tests passed');
})();
