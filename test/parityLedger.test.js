const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const docs = path.join(root, 'docs');
const ledgerPath = path.join(docs, 'lazygit-parity-ledger.json');
const censusPath = path.join(docs, 'lazygit-parity-census.json');
const inventoryPath = path.join(docs, 'lazygit-parity-reconciliation.json');
const validatorPath = path.join(root, 'scripts', 'validate-parity-ledger.js');
const generatorPath = path.join(root, 'scripts', 'reconcile-parity-census.js');
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const census = JSON.parse(fs.readFileSync(censusPath, 'utf8'));
const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
let reusableArchiveRoot;

function run(file = ledgerPath, claimsDir, archiveRoot = reusableArchiveRoot) {
  const args = [validatorPath, file];
  if (claimsDir) args.push(claimsDir);
  if (archiveRoot) args.push('--archive-root', archiveRoot);
  return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
}
function runGenerator(args = ['--check']) {
  return spawnSync(process.execPath, [generatorPath, ...args], { cwd: root, encoding: 'utf8' });
}
function fixture(mutateLedger = () => {}, mutateCensus = () => {}, mutateInventory = () => {}) {
  const dir = fs.mkdtempSync(path.join(docs, '.parity-validator-test-'));
  const localCensus = path.join(dir, 'census.json');
  const localLedger = path.join(dir, 'ledger.json');
  const localInventory = path.join(dir, 'reconciliation.json');
  const nextLedger = JSON.parse(JSON.stringify(ledger));
  const nextCensus = JSON.parse(JSON.stringify(census));
  const nextInventory = JSON.parse(JSON.stringify(inventory));
  const inventoryRelative = path.relative(root, localInventory).split(path.sep).join('/');
  nextLedger.censusPath = path.relative(root, localCensus).split(path.sep).join('/');
  nextCensus.provenance.reconciliationInventory.path = inventoryRelative;
  nextLedger.provenance.reconciliationInventory.path = inventoryRelative;
  mutateInventory(nextInventory);
  mutateLedger(nextLedger);
  mutateCensus(nextCensus);
  fs.writeFileSync(localInventory, `${JSON.stringify(nextInventory, null, 2)}\n`);
  fs.writeFileSync(localCensus, `${JSON.stringify(nextCensus, null, 2)}\n`);
  fs.writeFileSync(localLedger, `${JSON.stringify(nextLedger, null, 2)}\n`);
  return { dir, localLedger };
}
function assertFailure(mutateLedger, mutateCensus, pattern, mutateInventory = () => {}) {
  const test = fixture(mutateLedger, mutateCensus, mutateInventory);
  try {
    const result = run(test.localLedger);
    assert.notStrictEqual(result.status, 0, `expected validator failure, got: ${result.stdout}`);
    assert.match(result.stderr, pattern, `unexpected validator failure: ${result.stderr}`);
  } finally {
    fs.rmSync(test.dir, { recursive: true, force: true });
  }
}
function exactRow(value = census) { return value.rows.find(row => row.verdict === 'EXACT'); }
function missingRow(value = census) { return value.rows.find(row => row.verdict === 'MISSING'); }
function partialContract(value = census) { return value.rows.find(row => row.rowType === 'functional-contract' && row.verdict === 'PARTIAL'); }
function exceptionContract(value = census) { return value.rows.find(row => row.rowType === 'functional-contract' && row.verdict === 'VS_CODE_EXCEPTION'); }

const authoritativeValidation = run();
assert.strictEqual(authoritativeValidation.status, 0, authoritativeValidation.stderr);
const archivePath = path.join(root, ledger.sources.upstreamPinned.archive);
reusableArchiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-parity-archive-cache-'));
const archiveExtraction = spawnSync('tar', ['-xzf', archivePath, '-C', reusableArchiveRoot, '--strip-components=1'], { cwd: root, encoding: 'utf8' });
assert.strictEqual(archiveExtraction.status, 0, archiveExtraction.stderr);
process.on('exit', () => fs.rmSync(reusableArchiveRoot, { recursive: true, force: true }));
const generatorValidation = runGenerator();
assert.strictEqual(generatorValidation.status, 0, generatorValidation.stderr);
assert.strictEqual(ledger.schemaVersion, 2);
assert.strictEqual(census.schemaVersion, 2);
assert.strictEqual(census.status, 'CENSUS_INCOMPLETE');
assert.strictEqual(ledger.status, 'CENSUS_INCOMPLETE');
assert.strictEqual(census.missingSet.length, 331);
assert.deepStrictEqual(new Set(census.missingSet.map(entry => entry.rowId)), new Set(census.rows.filter(row => row.verdict === 'MISSING').map(row => row.id)));
assert(census.missingSet.every(entry => entry.reason === 'semantic-absence-evidence-not-yet-closed'));
assert.strictEqual(census.rows.length, 528);
assert.strictEqual(census.rows.filter(row => row.rowType === 'binding').length, 294);
assert.strictEqual(census.rows.filter(row => row.rowType === 'functional-contract').length, 234);
assert.deepStrictEqual(ledger.summary.byVerdict, { EXACT: 2, MISSING: 331, PARTIAL: 194, VS_CODE_EXCEPTION: 1 });
assert.strictEqual(census.coverage.functionalContracts.rawLaneRows, 237);
assert.strictEqual(census.coverage.functionalContracts.duplicateRawIds, 3);
assert.strictEqual(census.coverage.sourceReconciliation.allStableIdsUnique, true);
assert.deepStrictEqual(Object.keys(inventory.knownSets).sort(), ['behaviorChangingConfig', 'dynamicMenus', 'operationStateVariants']);
assert.strictEqual(inventory.sourceArtifacts.length, 5);
assert.deepStrictEqual(inventory.sourceArtifacts.map(artifact => artifact.rawCount), [132, 42, 20, 14, 29]);
assert.strictEqual(inventory.duplicateGroups.length, 3);
assert.match(inventory.scope, /check.+committed five-lane raw-ID\/count inventory/i);
assert(inventory.duplicateGroups.every(group => group.rawStableIds.length >= 2 && group.owner));
assert(census.rows.some(row => row.context === 'Tags' && row.key === '<enter>' && row.verdict === 'MISSING'));
assert(census.rows.some(row => row.context === 'Remotes' && row.key === '<enter>' && row.verdict === 'MISSING'));
assert(census.rows.some(row => row.context === 'Local branches' && row.key === '<enter>' && row.verdict === 'EXACT'));
assert(census.rows.every(row => row.acceptanceProof.expectedVerdict === row.verdict));
assert(census.rows.filter(row => row.verdict === 'MISSING').every(row => row.lgvs.evidence.length === 0 && !row.lgvs.absenceEvidence && row.lgvs.researchProbe));
assert(!JSON.stringify(census).match(/(?:binding|functional_contract)_[A-Za-z0-9_]+/));
assert(census.rows.filter(row => row.verdict === 'PARTIAL').every(row => row.lgvs.evidence.some(entry => /runtime|controller|route|native-menu/.test(entry.role)) && row.missingBoundary));
assert(census.rows.filter(row => row.verdict === 'EXACT').every(row => row.lgvs.evidence.some(entry => entry.role === 'focused-test')));
assert(census.rows.filter(row => row.verdict === 'VS_CODE_EXCEPTION').every(row => row.platformRationale.length >= 40));
assert(ledger.externalClaims.records.every(record => census.rows.some(row => row.id === record.rowId && row.verdict === record.verdict)));

// Verdict/proof contradiction must fail closed.
assertFailure(() => {}, value => { exactRow(value).acceptanceProof.expectedVerdict = 'PARTIAL'; }, /acceptanceProof\.expectedVerdict/i);
assertFailure(() => {}, value => { partialContract(value).semanticClaim += ' MISSING'; }, /semanticClaim mentions MISSING/i);
// Config/keymap evidence cannot prove EXACT or ADAPTED_EQUIVALENT behavior.
assertFailure(() => {}, value => {
  const row = exactRow(value);
  row.lgvs.evidence = [{ source: 'lgvs', commit: row.lgvs.evidence[0].commit, path: 'src/lazygitConfig.ts', startLine: 51, endLine: 51, tokens: ['commits:'], role: 'config' }];
}, /requires direct LGVS runtime route\/controller/i);
assertFailure(() => {}, value => {
  const row = exactRow(value);
  row.verdict = 'ADAPTED_EQUIVALENT';
  row.platformRationale = 'This is a meaningful host-specific replacement because the VS Code surface owns the transition.';
  row.acceptanceProof.expectedVerdict = 'ADAPTED_EQUIVALENT';
  row.lgvs.evidence = [{ source: 'lgvs', commit: row.lgvs.evidence[0].commit, path: 'src/lazygitConfig.ts', startLine: 51, endLine: 51, tokens: ['commits:'], role: 'config' }];
}, /requires direct LGVS runtime route\/controller/i);
// Synthetic row-ID absence probes are rejected, even while the census is incomplete.
assertFailure(() => {}, value => {
  const row = missingRow(value);
  row.lgvs.absenceEvidence = {
    auditedCommit: ledger.sources.lgvs.commit,
    checkedFiles: ['src/extension.ts'],
    searchTerms: [row.action],
    patterns: [{ type: 'literal', value: `binding_${row.id.replace(/[^A-Za-z0-9]+/g, '_')}` }],
    expectedMatchCount: 0,
    actualMatchCount: 0,
    matches: []
  };
}, /synthetic row-ID absence patterns/i);
// Flipping an evidence-incomplete census to COMPLETE must fail closed.
assertFailure(value => {
  value.status = 'CENSUS_COMPLETE';
  value.missingSet = [];
  value.evidenceClosure = { label: 'semantic-absence-evidence-closure', status: 'CLOSED', reason: null, deficientRows: 0, missingSetMeaning: 'Evidence-deficient row IDs; this is not a product-behavior missingness set.' };
  value.blockers = [];
}, value => {
  value.status = 'CENSUS_COMPLETE';
  value.missingSet = [];
  value.evidenceClosure = { label: 'semantic-absence-evidence-closure', status: 'CLOSED', reason: null, deficientRows: 0, missingSetMeaning: 'Evidence-deficient row IDs; this is not a product-behavior missingness set.' };
  value.blockers = [];
}, /missingSet must exactly equal evidence-deficient|CENSUS_COMPLETE requires/i);
// PARTIAL and VS_CODE_EXCEPTION evidence gates are verdict-specific.
assertFailure(() => {}, value => { partialContract(value).lgvs.evidence = [{ source: 'lgvs', commit: partialContract(value).lgvs.evidence[0].commit, path: 'src/lazygitConfig.ts', startLine: 51, endLine: 51, tokens: ['commits:'], role: 'config' }]; }, /config-only evidence cannot prove PARTIAL|requires direct runtime slice/i);
assertFailure(() => {}, value => { delete exceptionContract(value).platformRationale; }, /meaningful platform rationale/i);
assertFailure(() => {}, value => { value.status = 'CENSUS_COMPLETE'; value.rows.find(row => row.verdict === 'PARTIAL').lgvs.evidence = []; }, /LGVS: evidence is required|requires direct runtime slice/i);
// The committed reconciliation inventory is independently checked, not trusted by count.
assertFailure(() => {}, () => {}, /raw stable ID|raw row|normalized census membership|inventorySha256/i, value => { value.sourceArtifacts[0].rawRows[0].rawStableId = 'missing-raw-id'; });
assertFailure(() => {}, () => {}, /duplicate group|duplicate/i, value => { value.duplicateGroups.pop(); });
assertFailure(() => {}, () => {}, /raw ID membership/i, value => {
  const group = value.duplicateGroups[0];
  const unrelated = value.sourceArtifacts.flatMap(artifact => artifact.rawRows)
    .find(row => row.normalizedId !== group.normalizedId && !group.rawStableIds.includes(row.rawStableId));
  group.rawStableIds[0] = unrelated.rawStableId;
});
assertFailure(() => {}, () => {}, /duplicate-lane raw ID membership/i, value => {
  const group = value.duplicateGroups[0];
  const unrelated = value.sourceArtifacts.flatMap(artifact => artifact.rawRows)
    .find(row => row.normalizedId !== group.normalizedId && !group.duplicateRawStableIds.includes(row.rawStableId));
  group.duplicateRawStableIds[0] = unrelated.rawStableId;
});
assertFailure(() => {}, () => {}, /known set|knownSets|known-set/i, value => { value.knownSets.dynamicMenus.pop(); });
assertFailure(() => {}, () => {}, /raw count|rawRows|lane/i, value => { value.sourceArtifacts[0].rawRows.pop(); });

const claimsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-parity-claims-'));
try {
  assert.strictEqual(run(ledgerPath, claimsDir).status, 0, 'external markers are optional');
  fs.writeFileSync(path.join(claimsDir, 'stale.md'), 'Branches Enter was re-audited on 2026-06-24.\n');
  let result = run(ledgerPath, claimsDir);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /stale audit claim/i);
  fs.rmSync(path.join(claimsDir, 'stale.md'));
  const canonical = ledger.externalClaims.records.find(record => record.id === 'commits.C');
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), `<!-- parity-claim: ${JSON.stringify(canonical)} -->\n- ${canonical.claim}\n`);
  assert.strictEqual(run(ledgerPath, claimsDir).status, 0);
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), `<!-- parity-claim: ${JSON.stringify({ ...canonical, verdict: 'MISSING' })} -->\n- ${canonical.claim}\n`);
  result = run(ledgerPath, claimsDir);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /contradictory external claim/i);
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), '<!-- parity-claim: {"id":"unknown","verdict":"MISSING","reviewedAt":"2026-08-09","claim":"Unknown."} -->\n- Unknown.\n');
  result = run(ledgerPath, claimsDir);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /unregistered external parity claim/i);
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), `<!-- parity-claim: ${JSON.stringify(canonical)} -->\n- Different prose.\n`);
  result = run(ledgerPath, claimsDir);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /marker\/prose disagreement/i);
} finally {
  fs.rmSync(claimsDir, { recursive: true, force: true });
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.strictEqual(pkg.scripts['check:parity-ledger'], 'node scripts/validate-parity-ledger.js');
const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
assert.match(ci, /npm run check:parity-ledger/);
assert.match(ci, /uses: actions\/checkout@v4[\s\S]*?with:\s*\n\s*fetch-depth: 0/);
const hostPathPrefix = `/${'ho'}me/`;
assert(!fs.readFileSync(validatorPath, 'utf8').includes(hostPathPrefix));
assert(!fs.readFileSync(generatorPath, 'utf8').includes(hostPathPrefix));
assert(!fs.readFileSync(__filename, 'utf8').includes(hostPathPrefix));

console.log('parity ledger tests passed');
