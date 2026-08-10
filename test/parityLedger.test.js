const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const docs = path.join(root, 'docs');
const ledgerPath = path.join(docs, 'lazygit-parity-ledger.json');
const censusPath = path.join(docs, 'lazygit-parity-census.json');
const inventoryPath = path.join(docs, 'lazygit-parity-reconciliation.json');
const validatorPath = path.join(root, 'scripts', 'validate-parity-ledger.js');
const generatorPath = path.join(root, 'scripts', 'reconcile-parity-census.js');
const { buildInventory, checkReconciliation, checkOriginalLayer, closureTarget, sourceReplayRoot, validateArtifactRow } = require(generatorPath);
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const census = JSON.parse(fs.readFileSync(censusPath, 'utf8'));
const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
let reusableArchiveRoot;

function run(file = ledgerPath, claimsDir, archiveRoot = reusableArchiveRoot, schemaOnly = false) {
  const args = [validatorPath, file];
  if (claimsDir) args.push(claimsDir);
  if (archiveRoot) args.push('--archive-root', archiveRoot);
  if (schemaOnly) args.push('--test-schema-only');
  return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: schemaOnly ? { ...process.env, NODE_ENV: 'test' } : process.env });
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
    const result = run(test.localLedger, undefined, reusableArchiveRoot, true);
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
function canonical(value) { if (Array.isArray(value)) return value.map(canonical); if (value && typeof value === 'object') return Object.keys(value).sort().reduce((out, key) => { out[key] = canonical(value[key]); return out; }, {}); return value; }
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }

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
assert.strictEqual(census.status, 'CENSUS_COMPLETE');
assert.strictEqual(ledger.status, 'CENSUS_COMPLETE');
assert.deepStrictEqual(census.missingSet, []);
assert.deepStrictEqual(ledger.missingSet, []);
assert.strictEqual(census.productGapSet.length, 184);
assert.deepStrictEqual(census.productGapSet, census.rows.filter(row => row.verdict === 'MISSING').map(row => row.id).sort());
assert.strictEqual(census.evidenceClosure.status, 'CLOSED');
assert.strictEqual(census.evidenceClosure.historicalDeficientRowsClosed, 331);
assert.strictEqual(census.evidenceClosure.artifactCount, 8);
assert.strictEqual(census.rows.length, 528);
assert.strictEqual(census.rows.filter(row => row.rowType === 'binding').length, 294);
assert.strictEqual(census.rows.filter(row => row.rowType === 'functional-contract').length, 234);
assert.deepStrictEqual(ledger.summary.byVerdict, { EXACT: 2, MISSING: 184, PARTIAL: 341, VS_CODE_EXCEPTION: 1 });
assert.deepStrictEqual(inventory.evidenceClosure.union.rowIds, inventory.evidenceClosure.overrides.map(row => row.rowId).sort());
assert.strictEqual(inventory.evidenceClosure.overrides.length, 331);
assert.strictEqual(inventory.evidenceClosure.artifacts.length, 8);
assert.strictEqual(census.coverage.functionalContracts.rawLaneRows, 237);
assert.strictEqual(census.coverage.functionalContracts.duplicateRawIds, 3);
assert.strictEqual(census.coverage.sourceReconciliation.allStableIdsUnique, true);
assert.deepStrictEqual(Object.keys(inventory.knownSets).sort(), ['behaviorChangingConfig', 'dynamicMenus', 'operationStateVariants']);
assert.strictEqual(inventory.sourceArtifacts.length, 5);
assert.deepStrictEqual(inventory.sourceArtifacts.map(artifact => artifact.rawCount), [132, 42, 20, 14, 29]);
assert.strictEqual(inventory.duplicateGroups.length, 3);
assert.match(inventory.originalInventory.scope, /check.+committed five-lane raw-ID\/count inventory/i);
assert(inventory.duplicateGroups.every(group => group.rawStableIds.length >= 2 && group.owner));
assert(census.rows.some(row => row.context === 'Tags' && row.key === '<enter>' && row.verdict === 'MISSING'));
assert(census.rows.some(row => row.context === 'Remotes' && row.key === '<enter>' && row.verdict === 'MISSING'));
assert(census.rows.some(row => row.context === 'Local branches' && row.key === '<enter>' && row.verdict === 'EXACT'));
assert(census.rows.every(row => row.acceptanceProof.expectedVerdict === row.verdict));
assert(census.rows.filter(row => row.verdict === 'MISSING').every(row => inventory.evidenceClosure.overrides.some(override => override.rowId === row.id && override.canonicalVerdict === 'MISSING' && override.evidenceKind === 'absence')));
assert(!JSON.stringify(census).match(/(?:binding|functional_contract)_[A-Za-z0-9_]+/));
assert(census.rows.filter(row => row.verdict === 'PARTIAL').every(row => {
  const closure = inventory.evidenceClosure.overrides.find(override => override.rowId === row.id);
  return closure ? closure.evidenceKind === 'positive' && closure.canonicalVerdict === 'PARTIAL' : row.lgvs.evidence.some(entry => /runtime|controller|route|native-menu/.test(entry.role)) && row.missingBoundary;
}));
assert(census.rows.filter(row => row.verdict === 'EXACT').every(row => row.lgvs.evidence.some(entry => entry.role === 'focused-test')));
assert(census.rows.filter(row => row.verdict === 'VS_CODE_EXCEPTION').every(row => row.platformRationale.length >= 40));
assert(ledger.externalClaims.records.every(record => census.rows.some(row => row.id === record.rowId && row.verdict === record.verdict)));

// A closed census rerun must preserve the historical raw inventory byte-for-byte.
assert.deepStrictEqual(buildInventory(census, inventory).originalInventory, inventory.originalInventory);
assert.throws(() => buildInventory(census), /closed census requires an existing historical originalInventory/i);

// Every durable artifact/union digest is binding, even when immutable source replay was already completed.
{
  const value = JSON.parse(JSON.stringify(inventory));
  value.evidenceClosure.artifacts[0].artifactSha256 = '0'.repeat(64);
  const errors = checkReconciliation({ root, census, ledger, inventory: value, skipArtifactSourceReplay: true });
  assert.match(errors.join('\n'), /artifact SHA-256 does not match bytes in every durable layer/i);
}
{
  const value = JSON.parse(JSON.stringify(inventory));
  value.evidenceClosure.union.sha256 = '0'.repeat(64);
  const errors = checkReconciliation({ root, census, ledger, inventory: value, skipArtifactSourceReplay: true });
  assert.match(errors.join('\n'), /exact hashed eight-artifact union/i);
}

// Original-layer gates must survive an attacker recomputing the per-lane digest.
{
  const value = JSON.parse(JSON.stringify(inventory));
  for (const layer of [value, value.originalInventory]) {
    const lane = layer.sourceArtifacts[0];
    lane.rawRows[0].owner = 'tampered-owner';
    lane.inventorySha256 = digest(lane.rawRows);
  }
  const errors = [];
  checkOriginalLayer({ inventory: value, census, fail: message => errors.push(message) });
  assert.match(errors.join('\n'), /owner.+does not match/i);
}
{
  const value = JSON.parse(JSON.stringify(inventory));
  for (const layer of [value, value.originalInventory]) layer.knownSets.dynamicMenus.push(layer.knownSets.dynamicMenus[0]);
  const errors = [];
  checkOriginalLayer({ inventory: value, census, fail: message => errors.push(message) });
  assert.match(errors.join('\n'), /known-set membership/i);
}

// The exact artifact-row gate rejects verdict drift, arbitrary refs, and a replayed non-zero absence query.
{
  const replayErrors = [];
  const replay = sourceReplayRoot(root, ledger, message => replayErrors.push(message));
  try {
    const artifactDir = path.join(docs, 'lazygit-parity-evidence-waves');
    const globalArtifact = JSON.parse(fs.readFileSync(path.join(artifactDir, 'global-bindings.json'), 'utf8'));
    const verdictDrift = JSON.parse(JSON.stringify(globalArtifact.rows[0]));
    verdictDrift.acceptanceProof.expectedVerdict = closureTarget(verdictDrift) === 'PARTIAL' ? 'MISSING' : 'PARTIAL';
    const verdictErrors = [];
    validateArtifactRow(verdictDrift, globalArtifact, replay, message => verdictErrors.push(message), 'global-bindings.json');
    assert.match(verdictErrors.join('\n'), /expectedVerdict must equal derived canonical target/i);

    const commitArtifact = JSON.parse(fs.readFileSync(path.join(artifactDir, 'commit-bindings.json'), 'utf8'));
    const unresolvedRef = JSON.parse(JSON.stringify(commitArtifact.rows.find(row => closureTarget(row) === 'PARTIAL')));
    unresolvedRef.lgvs.evidence = ['made-up-runtime-anchor'];
    const refErrors = [];
    validateArtifactRow(unresolvedRef, commitArtifact, replay, message => refErrors.push(message), 'commit-bindings.json');
    assert.match(refErrors.join('\n'), /unresolved evidence reference|citation reference is not registered|did not replay to a direct LGVS runtime citation/i);

    const configArtifact = JSON.parse(fs.readFileSync(path.join(artifactDir, 'config-crosscutting.json'), 'utf8'));
    const nonZeroAbsence = JSON.parse(JSON.stringify(configArtifact.rows.find(row => row.id === 'L5-02')));
    nonZeroAbsence.proof.evidence[0].patterns = ['export'];
    const absenceErrors = [];
    validateArtifactRow(nonZeroAbsence, configArtifact, replay, message => absenceErrors.push(message), 'config-crosscutting.json');
    assert.match(absenceErrors.join('\n'), /expected zero contextual matches|non-zero|found \d+ matches/i);

    const filesArtifact = JSON.parse(fs.readFileSync(path.join(artifactDir, 'files-main.json'), 'utf8'));
    const badCurrent = JSON.parse(JSON.stringify(filesArtifact.rows.find(row => row.id === 'binding.commit-files.y.copy-to-clipboard')));
    let currentMutated = false;
    const mutateCurrent = value => {
      if (!value || currentMutated) return;
      if (Array.isArray(value)) { for (const entry of value) mutateCurrent(entry); return; }
      if (typeof value !== 'object') return;
      if (/current/i.test(value.source || '') && value.commit) {
        value.commit = '0'.repeat(40);
        value.path = 'nonexistent/current-source.ts';
        currentMutated = true;
        return;
      }
      for (const entry of Object.values(value)) mutateCurrent(entry);
    };
    mutateCurrent(badCurrent);
    assert.strictEqual(currentMutated, true, 'fixture row must contain a current-upstream citation');
    const currentErrors = [];
    validateArtifactRow(badCurrent, filesArtifact, replay, message => currentErrors.push(message), 'files-main.json');
    assert.match(currentErrors.join('\n'), /citation commit is not one of the governed immutable source commits|current citation does not use the governed current commit|immutable current/i);

    const missingCurrentSemantics = JSON.parse(JSON.stringify(filesArtifact.rows.find(row => row.id === 'binding.commit-files.y.copy-to-clipboard')));
    let semanticsRemoved = false;
    const removeCurrentSemantics = value => {
      if (!value || semanticsRemoved) return;
      if (Array.isArray(value)) { for (const entry of value) removeCurrentSemantics(entry); return; }
      if (typeof value !== 'object') return;
      if (/current/i.test(value.source || '') && value.commit) {
        delete value.text;
        delete value.tokens;
        delete value.anchor;
        delete value.blobSha256;
        semanticsRemoved = true;
        return;
      }
      for (const entry of Object.values(value)) removeCurrentSemantics(entry);
    };
    removeCurrentSemantics(missingCurrentSemantics);
    assert.strictEqual(semanticsRemoved, true, 'fixture row must expose removable current semantic evidence');
    const semanticErrors = [];
    validateArtifactRow(missingCurrentSemantics, filesArtifact, replay, message => semanticErrors.push(message), 'files-main.json');
    assert.match(semanticErrors.join('\n'), /current citation requires non-empty text\/tokens and a valid range\/file\/blob hash/i);

    const missingCurrentHash = JSON.parse(JSON.stringify(filesArtifact.rows.find(row => row.id === 'binding.commit-files.y.copy-to-clipboard')));
    let hashesRemoved = false;
    const removeCurrentHashes = value => {
      if (!value || hashesRemoved) return;
      if (Array.isArray(value)) { for (const entry of value) removeCurrentHashes(entry); return; }
      if (typeof value !== 'object') return;
      if (/current/i.test(value.source || '') && value.commit) {
        for (const key of ['rangeSha256', 'textSha256', 'fileSha256', 'sha256', 'blobSha256', 'blobSha1', 'blobHash']) delete value[key];
        hashesRemoved = true;
        return;
      }
      for (const entry of Object.values(value)) removeCurrentHashes(entry);
    };
    removeCurrentHashes(missingCurrentHash);
    assert.strictEqual(hashesRemoved, true, 'fixture row must expose removable current hashes');
    const hashErrors = [];
    validateArtifactRow(missingCurrentHash, filesArtifact, replay, message => hashErrors.push(message), 'files-main.json');
    assert.match(hashErrors.join('\n'), /current citation requires non-empty text\/tokens and a valid range\/file\/blob hash/i);
  } finally {
    for (const temporaryRoot of replay.temporaryRoots || []) fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
  assert.deepStrictEqual(replayErrors, []);
}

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
// CENSUS_COMPLETE still fails closed if the deficient-evidence missingSet is reintroduced.
assertFailure(() => {}, value => { value.missingSet = [{ rowId: census.productGapSet[0], reason: 'tampered' }]; }, /missingSet must (?:exactly equal evidence-deficient|be the empty deficient-evidence set after closure)/i);
// Product gap membership is independent from missingSet/evidence closure.
assertFailure(() => {}, value => { value.productGapSet = value.productGapSet.slice(1); }, /productGapSet must exactly equal/i);
// Replacing evidence-closure metadata cannot turn stale semantics into a valid complete census.
assertFailure(value => {
  value.evidenceClosure = { label: 'semantic-absence-evidence-closure', status: 'CLOSED', reason: null, deficientRows: 0, missingSetMeaning: 'Evidence-deficient row IDs; this is not a product-behavior missingness set.' };
}, value => {
  value.evidenceClosure = { label: 'semantic-absence-evidence-closure', status: 'CLOSED', reason: null, deficientRows: 0, missingSetMeaning: 'Evidence-deficient row IDs; this is not a product-behavior missingness set.' };
}, /evidenceClosure metadata/i);
// Artifact membership, hash, and canonical verdict drift fail closed.
assertFailure(() => {}, () => {}, /artifact pendingRowIds|closure union|artifact membership/i, value => { value.evidenceClosure.artifacts[0].pendingRowIds.pop(); });
assertFailure(() => {}, () => {}, /artifact hash|sha-?256/i, value => { value.evidenceClosure.artifacts[0].sha256 = '0'.repeat(64); });
assertFailure(() => {}, () => {}, /canonical target|current census verdict|closure override/i, value => { value.evidenceClosure.overrides[0].canonicalVerdict = value.evidenceClosure.overrides[0].canonicalVerdict === 'PARTIAL' ? 'MISSING' : 'PARTIAL'; });
// CENSUS_COMPLETE must still fail closed if a product-MISSING row loses its semantic absence proof.
assertFailure(() => {}, value => {
  delete missingRow(value).lgvs.absenceEvidence;
}, /MISSING.*absence evidence|absence evidence.*required|semantic absence/i);
assertFailure(() => {}, value => {
  const row = value.rows.find(candidate => candidate.upstream?.pinned?.evidence?.length && inventory.evidenceClosure.overrides.some(override => override.rowId === candidate.id));
  delete row.upstream.pinned.evidence;
}, /upstream pinned.*evidence|pinned.*immutable.*evidence|upstream pinned.*required|pinned evidence does not resolve to an immutable path/i);
// PARTIAL and VS_CODE_EXCEPTION evidence gates are verdict-specific.
assertFailure(() => {}, value => { partialContract(value).lgvs.evidence = [{ source: 'lgvs', commit: partialContract(value).lgvs.evidence[0].commit, path: 'src/lazygitConfig.ts', startLine: 51, endLine: 51, tokens: ['commits:'], role: 'config' }]; }, /config-only evidence cannot prove PARTIAL|requires direct runtime slice/i);
assertFailure(() => {}, value => { delete exceptionContract(value).platformRationale; }, /meaningful platform rationale/i);
assertFailure(() => {}, value => { value.status = 'CENSUS_COMPLETE'; value.rows.find(row => row.verdict === 'PARTIAL').lgvs.evidence = []; }, /LGVS: evidence is required|requires direct runtime slice/i);
// The committed reconciliation inventory is independently checked, not trusted by count.
assertFailure(() => {}, () => {}, /raw stable ID|raw row|normalized census membership|inventorySha256/i, value => { value.sourceArtifacts[0].rawRows[0].rawStableId = 'missing-raw-id'; value.originalInventory.sourceArtifacts[0].rawRows[0].rawStableId = 'missing-raw-id'; });
assertFailure(() => {}, () => {}, /duplicate group|duplicate/i, value => { value.duplicateGroups.pop(); value.originalInventory.duplicateGroups.pop(); });
assertFailure(() => {}, () => {}, /raw ID membership/i, value => {
  const group = value.duplicateGroups[0];
  const unrelated = value.sourceArtifacts.flatMap(artifact => artifact.rawRows)
    .find(row => row.normalizedId !== group.normalizedId && !group.rawStableIds.includes(row.rawStableId));
  group.rawStableIds[0] = unrelated.rawStableId;
  value.originalInventory.duplicateGroups[0].rawStableIds[0] = unrelated.rawStableId;
});
assertFailure(() => {}, () => {}, /duplicate-lane raw ID membership/i, value => {
  const group = value.duplicateGroups[0];
  const unrelated = value.sourceArtifacts.flatMap(artifact => artifact.rawRows)
    .find(row => row.normalizedId !== group.normalizedId && !group.duplicateRawStableIds.includes(row.rawStableId));
  group.duplicateRawStableIds[0] = unrelated.rawStableId;
  value.originalInventory.duplicateGroups[0].duplicateRawStableIds[0] = unrelated.rawStableId;
});
assertFailure(() => {}, () => {}, /known set|knownSets|known-set/i, value => { value.knownSets.dynamicMenus.pop(); value.originalInventory.knownSets.dynamicMenus.pop(); });
assertFailure(() => {}, () => {}, /raw count|rawRows|lane/i, value => { value.sourceArtifacts[0].rawRows.pop(); value.originalInventory.sourceArtifacts[0].rawRows.pop(); });

const claimsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-parity-claims-'));
try {
  assert.strictEqual(run(ledgerPath, claimsDir, reusableArchiveRoot, true).status, 0, 'external markers are optional');
  fs.writeFileSync(path.join(claimsDir, 'stale.md'), 'Branches Enter was re-audited on 2026-06-24.\n');
  let result = run(ledgerPath, claimsDir, reusableArchiveRoot, true);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /stale audit claim/i);
  fs.rmSync(path.join(claimsDir, 'stale.md'));
  const canonical = ledger.externalClaims.records.find(record => record.id === 'commits.C');
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), `<!-- parity-claim: ${JSON.stringify(canonical)} -->\n- ${canonical.claim}\n`);
  assert.strictEqual(run(ledgerPath, claimsDir, reusableArchiveRoot, true).status, 0);
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), `<!-- parity-claim: ${JSON.stringify({ ...canonical, verdict: 'MISSING' })} -->\n- ${canonical.claim}\n`);
  result = run(ledgerPath, claimsDir, reusableArchiveRoot, true);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /contradictory external claim/i);
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), '<!-- parity-claim: {"id":"unknown","verdict":"MISSING","reviewedAt":"2026-08-09","claim":"Unknown."} -->\n- Unknown.\n');
  result = run(ledgerPath, claimsDir, reusableArchiveRoot, true);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /unregistered external parity claim/i);
  fs.writeFileSync(path.join(claimsDir, 'claim.md'), `<!-- parity-claim: ${JSON.stringify(canonical)} -->\n- Different prose.\n`);
  result = run(ledgerPath, claimsDir, reusableArchiveRoot, true);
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
