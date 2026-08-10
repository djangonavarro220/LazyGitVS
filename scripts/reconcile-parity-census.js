#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EXPECTED_ARTIFACTS = [
  ['lane1-global-status.json', 132, '62d58411bcfc753253f4966a6b724318c093b5621a6a3a5110bf319ab3a3ad1d'],
  ['lane2-files-main.json', 42, 'd2b01bfdc5e779ea3197b4babb96fb281a0df7bd97e3f0b9f3335223a7ef00a8'],
  ['lane3-branches-commits.json', 20, 'fea739f87d97b17b10327b85d5dc92074d4edb86982781c04bd296452e086c40'],
  ['lane4-secondary-panels.json', 14, 'cdc7f0b2ea1d2d4cbd81b1541c4344fef1f27ddf34915a81b79af2071d815b80'],
  ['lane5-config-crosscutting.json', 29, 'ff2048c9456feff35b901f00c1dbf0b5b32d251a5ba36883873bff9a675acdb8']
];
const DUPLICATES = [
  { normalizedId: 'commit-files.checkout', owner: 'files-main', duplicateArtifact: 'lane3-branches-commits.json' },
  { normalizedId: 'commit-files.discard', owner: 'files-main', duplicateArtifact: 'lane3-branches-commits.json' },
  { normalizedId: 'worktrees', owner: 'secondary-panels', duplicateArtifact: 'lane3-branches-commits.json' }
];
const ALLOWED_VERDICTS = new Set(['EXACT', 'ADAPTED_EQUIVALENT', 'PARTIAL', 'MISSING', 'VS_CODE_EXCEPTION']);
const SHA256 = /^[0-9a-f]{64}$/;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.keys(value).sort().reduce((out, key) => { out[key] = canonical(value[key]); return out; }, {});
  return value;
}
function stableJson(value) { return JSON.stringify(canonical(value)); }
function sha256(value) { return crypto.createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex'); }
function relativePortable(value) { return typeof value === 'string' && value && !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..') && !/[\\]/.test(value); }
function sameSet(actual, expected) { return JSON.stringify([...new Set(actual)].sort()) === JSON.stringify([...new Set(expected)].sort()); }
function sourceArtifactByName(inventory, name) { return inventory.sourceArtifacts.find(item => item.artifact === name); }

function expectedKnownSets(census) {
  const rows = census.rows.filter(row => row && row.rowType === 'functional-contract');
  return {
    dynamicMenus: rows.filter(row => row.category === 'dynamic-menu').map(row => row.id).sort(),
    operationStateVariants: rows.filter(row => row.category === 'operation-state-variant').map(row => row.id).sort(),
    behaviorChangingConfig: rows.filter(row => row.category === 'behavior-changing-config').map(row => row.id).sort()
  };
}

function buildInventory(census) {
  const contracts = census.rows.filter(row => row && row.rowType === 'functional-contract');
  const sourceArtifacts = EXPECTED_ARTIFACTS.map(([artifact, rawCount, originalSha256]) => {
    const normalized = contracts.filter(row => row.sourceArtifact === artifact);
    const rawRows = normalized.map(row => ({
      rawStableId: `${artifact}::${row.id}`,
      normalizedId: row.id,
      owner: row.owner,
      category: row.category,
      originalVerdict: row.verdict,
      normalizedVerdict: row.verdict
    }));
    for (const duplicate of DUPLICATES.filter(item => item.duplicateArtifact === artifact)) {
      const row = contracts.find(item => item.id === duplicate.normalizedId);
      if (!row) throw new Error(`cannot build duplicate inventory row for ${duplicate.normalizedId}`);
      rawRows.push({
        rawStableId: `${artifact}::duplicate::${duplicate.normalizedId}`,
        normalizedId: duplicate.normalizedId,
        owner: duplicate.owner,
        category: row.category,
        originalVerdict: row.verdict,
        normalizedVerdict: row.verdict
      });
    }
    return {
      artifact,
      originalSha256,
      rawCount,
      rawRows,
      normalizedIds: normalized.map(row => row.id).sort(),
      inventorySha256: sha256(rawRows)
    };
  });
  return {
    schemaVersion: 1,
    schema: 'lazygit-vs-parity-reconciliation/v1',
    generatedFrom: 'docs/lazygit-parity-census.json',
    scope: 'Checks the committed five-lane raw-ID/count inventory, normalized memberships, duplicate ownership, and known-set membership; it does not regenerate census rows or close semantic absence evidence.',
    sourceArtifacts,
    duplicateGroups: DUPLICATES.map(item => ({
      normalizedId: item.normalizedId,
      owner: item.owner,
      rawStableIds: sourceArtifacts.flatMap(artifact => artifact.rawRows.filter(row => row.normalizedId === item.normalizedId).map(row => row.rawStableId)),
      duplicateRawStableIds: sourceArtifacts.find(artifact => artifact.artifact === item.duplicateArtifact).rawRows.filter(row => row.normalizedId === item.normalizedId && row.rawStableId.includes('::duplicate::')).map(row => row.rawStableId)
    })),
    knownSets: expectedKnownSets(census),
    counts: {
      rawLaneRows: sourceArtifacts.reduce((sum, artifact) => sum + artifact.rawRows.length, 0),
      normalizedRows: contracts.length,
      duplicateRawIds: DUPLICATES.length,
      dynamicMenus: expectedKnownSets(census).dynamicMenus.length,
      operationStateVariants: expectedKnownSets(census).operationStateVariants.length,
      behaviorChangingConfig: expectedKnownSets(census).behaviorChangingConfig.length
    }
  };
}

function checkReconciliation({ root, census, ledger, inventory: suppliedInventory } = {}) {
  const errors = [];
  root = root || path.resolve(__dirname, '..');
  census = census || JSON.parse(fs.readFileSync(path.join(root, 'docs', 'lazygit-parity-census.json'), 'utf8'));
  ledger = ledger || JSON.parse(fs.readFileSync(path.join(root, 'docs', 'lazygit-parity-ledger.json'), 'utf8'));
  const inventoryPath = suppliedInventory ? null : path.resolve(root, census.provenance?.reconciliationInventory?.path || path.join('docs', 'lazygit-parity-reconciliation.json'));
  const inventory = suppliedInventory || (inventoryPath && fs.existsSync(inventoryPath) ? JSON.parse(fs.readFileSync(inventoryPath, 'utf8')) : null);
  const fail = message => errors.push(message);
  if (!inventory) return ['reconciliation inventory is missing'];
  if (inventory.schemaVersion !== 1 || inventory.schema !== 'lazygit-vs-parity-reconciliation/v1') fail('reconciliation inventory schema/version is invalid');
  if (inventory.generatedFrom !== 'docs/lazygit-parity-census.json') fail('reconciliation inventory generatedFrom is not portable/canonical');
  if (inventory.scope !== 'Checks the committed five-lane raw-ID/count inventory, normalized memberships, duplicate ownership, and known-set membership; it does not regenerate census rows or close semantic absence evidence.') fail('reconciliation inventory scope must document check-only behavior');
  if (!Array.isArray(inventory.sourceArtifacts) || inventory.sourceArtifacts.length !== EXPECTED_ARTIFACTS.length) fail('reconciliation inventory must contain exactly five source artifacts');
  const contracts = census.rows.filter(row => row && row.rowType === 'functional-contract');
  const normalizedById = new Map(contracts.map(row => [row.id, row]));
  const rawRows = [];
  for (const [artifact, expectedRawCount, originalSha256] of EXPECTED_ARTIFACTS) {
    const item = sourceArtifactByName(inventory, artifact);
    if (!item) { fail(`reconciliation inventory is missing ${artifact}`); continue; }
    if (!SHA256.test(item.originalSha256) || item.originalSha256 !== originalSha256) fail(`${artifact}: original SHA-256 does not preserve the lane artifact identity`);
    if (item.rawCount !== expectedRawCount || !Array.isArray(item.rawRows) || item.rawRows.length !== expectedRawCount) fail(`${artifact}: raw count does not match committed raw rows`);
    if (!Array.isArray(item.normalizedIds)) fail(`${artifact}: normalizedIds must be an array`);
    if (item.inventorySha256 !== sha256(item.rawRows)) fail(`${artifact}: inventorySha256 does not match rawRows`);
    if (item.rawRows) for (const row of item.rawRows) { rawRows.push({ ...row, artifact });
      if (!row || typeof row !== 'object' || !relativePortable(row.rawStableId) || !relativePortable(row.normalizedId)) fail(`${artifact}: raw row IDs must be portable non-empty strings`);
      if (!normalizedById.has(row.normalizedId)) fail(`${artifact}: raw row ${row.rawStableId} points to an unknown normalized ID`);
      if (!ALLOWED_VERDICTS.has(row.originalVerdict) || !ALLOWED_VERDICTS.has(row.normalizedVerdict)) fail(`${artifact}: raw row ${row.rawStableId} has an invalid verdict`);
      const normalized = normalizedById.get(row.normalizedId);
      if (normalized && (row.category !== normalized.category || row.normalizedVerdict !== normalized.verdict)) fail(`${artifact}: raw row ${row.rawStableId} disagrees with normalized row ${row.normalizedId}`);
    }
    const expectedNormalized = contracts.filter(row => row.sourceArtifact === artifact).map(row => row.id).sort();
    if (!sameSet(item.normalizedIds, expectedNormalized)) fail(`${artifact}: normalized membership does not match census rows`);
  }
  const rawIdSet = new Set();
  for (const row of rawRows) { if (rawIdSet.has(row.rawStableId)) fail(`duplicate raw stable ID: ${row.rawStableId}`); rawIdSet.add(row.rawStableId); }
  if (rawRows.length !== 237) fail(`reconciliation raw lane total must be 237, got ${rawRows.length}`);
  if (inventory.counts?.rawLaneRows !== rawRows.length || inventory.counts?.normalizedRows !== contracts.length || inventory.counts?.duplicateRawIds !== 3) fail('reconciliation inventory summary counts do not reconcile');
  if (!Array.isArray(inventory.duplicateGroups) || inventory.duplicateGroups.length !== 3) fail('reconciliation inventory must contain exactly three duplicate groups');
  for (const expected of DUPLICATES) {
    const group = inventory.duplicateGroups.find(item => item.normalizedId === expected.normalizedId);
    if (!group || group.owner !== expected.owner || !Array.isArray(group.rawStableIds) || group.rawStableIds.length !== 2 || !Array.isArray(group.duplicateRawStableIds) || group.duplicateRawStableIds.length !== 1) fail(`duplicate group ${expected.normalizedId} is missing explicit ownership/raw IDs`);
    const matches = rawRows.filter(row => row.normalizedId === expected.normalizedId);
    if (matches.length !== 2) fail(`duplicate group ${expected.normalizedId} must reconcile exactly two raw rows`);
    const expectedRawStableIds = matches.map(row => row.rawStableId);
    const expectedDuplicateRawStableIds = matches
      .filter(row => row.artifact === expected.duplicateArtifact && row.rawStableId.includes('::duplicate::'))
      .map(row => row.rawStableId);
    if (!sameSet(group?.rawStableIds || [], expectedRawStableIds)) fail(`duplicate group ${expected.normalizedId} raw ID membership does not match derived raw rows`);
    if (!sameSet(group?.duplicateRawStableIds || [], expectedDuplicateRawStableIds)) fail(`duplicate group ${expected.normalizedId} duplicate-lane raw ID membership does not match derived raw rows`);
    if (matches.some(row => row.artifact !== expected.duplicateArtifact && row.artifact !== contracts.find(item => item.id === expected.normalizedId)?.sourceArtifact)) fail(`duplicate group ${expected.normalizedId} has an unexpected lane owner`);
  }
  const known = expectedKnownSets(census);
  if (!inventory.knownSets || !sameSet(inventory.knownSets.dynamicMenus || [], known.dynamicMenus) || !sameSet(inventory.knownSets.operationStateVariants || [], known.operationStateVariants) || !sameSet(inventory.knownSets.behaviorChangingConfig || [], known.behaviorChangingConfig)) fail('known-set membership does not exactly match normalized census categories');
  if (inventory.counts.dynamicMenus !== known.dynamicMenus.length || inventory.counts.operationStateVariants !== known.operationStateVariants.length || inventory.counts.behaviorChangingConfig !== known.behaviorChangingConfig.length) fail('known-set counts do not match explicit arrays');
  if (!ledger.provenance || stableJson(ledger.provenance) !== stableJson(census.provenance)) fail('ledger/census provenance differs from reconciliation source');
  if (census.coverage?.functionalContracts?.rawLaneRows !== rawRows.length || census.coverage?.functionalContracts?.duplicateRawIds !== 3 || census.coverage?.functionalContracts?.uniqueNormalized !== contracts.length) fail('census functional coverage does not reconcile with committed raw inventory');
  if (census.coverage?.sourceReconciliation?.duplicateStableIdsResolved !== 3 || census.coverage?.sourceReconciliation?.allStableIdsUnique !== true) fail('census source reconciliation does not preserve duplicate ownership');
  const coverageKnown = census.coverage?.knownSets;
  if (!coverageKnown || coverageKnown.dynamicMenus !== known.dynamicMenus.length || coverageKnown.operationStateVariants !== known.operationStateVariants.length || coverageKnown.behaviorChangingConfig !== known.behaviorChangingConfig.length || coverageKnown.represented !== true) fail('census known-set counts/representation do not reconcile');
  return errors;
}

function main() {
  const root = path.resolve(__dirname, '..');
  const censusPath = path.join(root, 'docs', 'lazygit-parity-census.json');
  const inventoryPath = path.join(root, 'docs', 'lazygit-parity-reconciliation.json');
  const census = JSON.parse(fs.readFileSync(censusPath, 'utf8'));
  if (process.argv.includes('--write')) {
    fs.writeFileSync(inventoryPath, `${JSON.stringify(buildInventory(census), null, 2)}\n`);
    console.log(`wrote ${path.relative(root, inventoryPath)}`);
  }
  const errors = checkReconciliation({ root, census });
  if (errors.length) { errors.forEach(error => console.error(`parity reconciliation: ${error}`)); process.exitCode = 1; return; }
  console.log(`Parity reconciliation inventory valid: ${census.rows.filter(row => row.rowType === 'functional-contract').length} normalized contracts, 237 raw rows, 3 duplicate groups; check-only scope (does not regenerate census rows or close semantic absence evidence).`);
}

if (require.main === module) main();
module.exports = { buildInventory, checkReconciliation, expectedKnownSets };
