const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
let changeHandler;
let hideHandler;
let hidden = false;
let disposed = false;

Module._load = function mockVscode(request, parent, isMain) {
  if (request === 'vscode') {
    return {
      ProgressLocation: { Notification: 15 },
      window: {
        createQuickPick: () => ({
          title: '', placeholder: '', items: [], selectedItems: [], activeItems: [],
          onDidChangeValue: handler => { changeHandler = handler; },
          onDidAccept: () => undefined,
          onDidHide: handler => { hideHandler = handler; },
          show: () => queueMicrotask(() => changeHandler('x')),
          hide: () => { hidden = true; hideHandler?.(); },
          dispose: () => { disposed = true; },
        }),
        showWarningMessage: async () => undefined,
        showInformationMessage: () => undefined,
        withProgress: async (_options, task) => task(),
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { pickGitAction } = require('../out/gitMenus');
Module._load = originalLoad;

(async () => {
  const failure = new Error('remote checkout failed from Help');
  await assert.rejects(
    () => pickGitAction('Branches', [{ key: 'x', label: 'Remote checkout', run: async () => { throw failure; } }]),
    error => error === failure,
  );
  assert.equal(hidden, true, 'the Help QuickPick must close before execution');
  assert.equal(disposed, true, 'the Help QuickPick must dispose when hidden');
  console.log('gitMenus error propagation test passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
