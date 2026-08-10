const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { targetLane } = require('../scripts/dogfood/reporting');

const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const source = fs.readFileSync(path.join(root, 'scripts', 'dogfood-ui.js'), 'utf8');

assert.equal(targetLane({ LGVS_DOGFOOD_REMOTE_CHECKOUT: '1', LGVS_DOGFOOD_REMOTE_SCENARIO: 'help-error' }), 'remote-checkout-help-error');
assert.match(manifest.scripts['dogfood:ui:remote-checkout'], /remote-checkout:direct.*remote-checkout:help-cancel.*remote-checkout:help-error.*remote-checkout:repo-switch/);
for (const scenario of ['direct', 'help-cancel', 'help-error', 'repo-switch']) assert.match(manifest.scripts[`dogfood:ui:remote-checkout:${scenario}`], new RegExp(`LGVS_DOGFOOD_REMOTE_SCENARIO=${scenario}`));
assert(source.includes("git(fixture, 'update-ref', `refs/remotes/origin/${name}`, head)"), 'lane must seed real remote refs without network');
assert(source.includes("git(fixture, 'worktree', 'add', '-b', 'worktree-dogfood', remoteCheckoutWorktree)"), 'lane must seed a real worktree row');
assert(source.includes("git(fixture, 'worktree', 'remove', '--force', remoteCheckoutWorktree)"), 'lane must remove its owned worktree even after failure');
assert(source.includes("git(fixture, 'branch', '--all', '--format=%(HEAD)|%(refname)')") && source.includes("fixtureTargetIndex = fixtureRows.findIndex(row => row.kind === 'remote' && row.name === name)"), 'lane must cross-check physical identity against full Git refs without using Git row indexes to drive selection');
assert(source.includes('Checkout origin\\/remote-dogfood'), 'lane must confirm the selected identity through the real modal title');
assert(source.includes("resolveBranchesFromDirectTargets") && source.includes("CDP.List({ host: '127.0.0.1', port: PORT })") && source.includes("next.selected?.index === expected.index") && source.includes("snapshot.hasFocus"), 'lane must reacquire the exact Branches direct CDP target and acknowledge every physical move by semantic selected identity and focus');
assert(source.includes("step: 'remote-checkout-branches-published'") && source.includes("resolvePhysicalBranches('origin/remote-dogfood')"), 'lane must wait for exact remote publication inside the Branches target, not global workbench text');
assert(source.includes("const eventKey = key === 'Space' ? ' ' : key") && source.includes("key === 'Space' ? ' '"), 'physical Space must use DOM key-space plus code Space so VS Code receives the binding');
assert(source.includes('for (let attempt = 1; attempt <= 3 && !acknowledged; attempt++)') && source.includes("observed.selected?.index !== previous.index") && source.includes('attempt === 3) throw error'), 'lane must use bounded semantic retries: retry only from the unchanged exact row and reject overshoot or a third miss');
assert(source.includes("await key(Input, '3');") && source.includes("snapshot.hasFocus && snapshot.selected"), 'lane must focus Branches through the physical LazyGit panel key and semantic focus acknowledgement before any command-palette fallback');
assert(source.includes('stableSamples >= 3') && source.includes("(await quickInputState(Runtime)).visible"), 'focus restoration must be stable after QuickPick closure before probing the physical Help key');
assert(source.includes("await key(Input, 'Space');") && source.includes("await key(Input, '?', { shift: true });"), 'lane must use physical direct and Help routes');
assert(source.includes("git(fixture, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')"), 'tracking success must be asserted from Git');
assert(source.includes("await key(Input, '9', { ctrl: true, alt: true });") && source.includes('repository changed while choosing a remote branch action'), 'lane must switch repositories while the checkout UI is open and require fail-closed behavior');
assert(source.includes("await key(Input, '0', { ctrl: true, alt: true });") && source.includes("await key(Input, '3', { ctrl: true, alt: true });") && source.includes("await assertRestoredBranchFocus('Repository-switch remote checkout error', 'origin/switch-dogfood', 'origin/switch-dogfood');"), 'repo-switch must physically restore the original repository, explicitly focus Branches from Status, then prove exact identity, stable focus, and Help route');
assert(source.includes("step: 'remote-checkout-focus-restored'") && source.includes('stableSamples >= 3') && source.includes("await key(Input, '?', { shift: true });"), 'repo-switch focus restoration must be reported with stable samples before the physical Help key');
assert(source.includes("finishDogfoodReport({ controllerAcceptance: 'remote-branch-checkout' })"), 'lane must publish a strict report');

console.log('remote branch checkout dogfood contract passed');
