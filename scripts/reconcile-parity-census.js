#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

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
const EVIDENCE_ARTIFACTS = [
  'files-main.json', 'config-crosscutting.json', 'secondary-panels.json', 'global-bindings.json',
  'global-contracts.json', 'branch-bindings.json', 'commit-bindings.json', 'subcommit-contracts.json'
];
const ALLOWED_VERDICTS = new Set(['EXACT', 'ADAPTED_EQUIVALENT', 'PARTIAL', 'MISSING', 'VS_CODE_EXCEPTION']);
const SHA256 = /^[0-9a-f]{64}$/;
const CLOSURE_SCHEMA = 'lazygit-vs-parity-evidence-closure/v1';
const INDEX_SCHEMA = 'lazygit-parity-evidence-wave-index/v3';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.keys(value).sort().reduce((out, key) => { out[key] = canonical(value[key]); return out; }, {});
  return value;
}
function stableJson(value) { return JSON.stringify(canonical(value)); }
function sha256(value) { return crypto.createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex'); }
function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function relativePortable(value) { return typeof value === 'string' && value && !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..') && !/[\\]/.test(value); }
function sortedUnique(values) { return [...new Set(values)].sort(); }
function sameSet(actual, expected) { return JSON.stringify(sortedUnique(actual)) === JSON.stringify(sortedUnique(expected)); }
function sameOrdered(actual, expected) { return JSON.stringify(actual) === JSON.stringify(expected); }
function exactArray(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && new Set(actual).size === actual.length
    && sameOrdered(actual, expected);
}
function sourceArtifactByName(inventory, name) { return inventory.sourceArtifacts.find(item => item.artifact === name); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function fileRelative(root, value) { return path.resolve(root, value); }

function expectedKnownSets(census) {
  const rows = census.rows.filter(row => row && row.rowType === 'functional-contract');
  return {
    dynamicMenus: rows.filter(row => row.category === 'dynamic-menu').map(row => row.id).sort(),
    operationStateVariants: rows.filter(row => row.category === 'operation-state-variant').map(row => row.id).sort(),
    behaviorChangingConfig: rows.filter(row => row.category === 'behavior-changing-config' || row.category === 'config-crosscutting').map(row => row.id).sort()
  };
}

function buildOriginalInventory(census) {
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
  const knownSets = expectedKnownSets(census);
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
    knownSets,
    counts: {
      rawLaneRows: sourceArtifacts.reduce((sum, artifact) => sum + artifact.rawRows.length, 0),
      normalizedRows: contracts.length,
      duplicateRawIds: DUPLICATES.length,
      dynamicMenus: knownSets.dynamicMenus.length,
      operationStateVariants: knownSets.operationStateVariants.length,
      behaviorChangingConfig: knownSets.behaviorChangingConfig.length
    }
  };
}

function buildInventory(census, existingInventory = null) {
  // A closed census is not a source of historical raw provenance. On rerun,
  // preserve the durable original layer byte-for-byte and only carry forward
  // the already-indexed closure layer. A first write may build the v1 layer
  // from an open census, but it must never infer evidence closure from counts.
  let original = existingInventory?.originalInventory
    || (existingInventory?.schema === 'lazygit-vs-parity-reconciliation/v1' ? existingInventory : null);
  if (!original) {
    if (census?.status === 'CENSUS_COMPLETE' || census?.evidenceClosure?.status === 'CLOSED') {
      throw new Error('a closed census requires an existing historical originalInventory; refusing to rebuild provenance from transformed rows');
    }
    original = buildOriginalInventory(census);
  }
  const closure = existingInventory?.evidenceClosure || null;
  return {
    schemaVersion: 2,
    schema: 'lazygit-vs-parity-reconciliation/v2',
    generatedFrom: 'docs/lazygit-parity-census.json',
    scope: 'Checks the original five-lane raw-to-normalized inventory and the complete evidence-closure override union; closure is evidence completeness, not product parity.',
    originalInventory: original,
    sourceArtifacts: original.sourceArtifacts,
    duplicateGroups: original.duplicateGroups,
    knownSets: original.knownSets,
    counts: original.counts,
    evidenceClosure: closure
  };
}

function closureOverrideMap(inventory) {
  const overrides = inventory.evidenceClosure?.overrides;
  return new Map(Array.isArray(overrides) ? overrides.map(item => [item.rowId, item]) : []);
}

function recursiveFind(value, predicate) {
  if (!value || typeof value !== 'object') return false;
  if (predicate(value)) return true;
  return Object.values(value).some(child => child && typeof child === 'object' && recursiveFind(child, predicate));
}
function hasPortableScope(value) {
  return recursiveFind(value, object => {
    for (const key of ['checkedFiles', 'checkedFileSet']) {
      if (Array.isArray(object[key]) && object[key].length && object[key].every(item => relativePortable(item))) return true;
      if (typeof object[key] === 'string' && object[key].trim()) return true;
    }
    return typeof object.checkedFile === 'string' && relativePortable(object.checkedFile)
      || object.checkedRange && Number.isInteger(object.checkedRange.startLine) && Number.isInteger(object.checkedRange.endLine);
  });
}
function hasSemanticQuery(value) {
  return recursiveFind(value, object => Boolean(
    (typeof object.query === 'string' && object.query.trim()) ||
    (typeof object.pattern === 'string' && object.pattern.trim()) ||
    (Array.isArray(object.patterns) && object.patterns.length) ||
    (Array.isArray(object.queries) && object.queries.length) ||
    (typeof object.executedQuery === 'string' && object.executedQuery.trim()) ||
    (Array.isArray(object.command) && object.command.length) ||
    (typeof object.command === 'string' && object.command.trim()) ||
    (Array.isArray(object.semanticAnchors) && object.semanticAnchors.length)
  ));
}
function hasZeroResult(value) {
  return recursiveFind(value, object => {
    if (object.expectedMatchCount === 0 && object.actualMatchCount === 0 && Array.isArray(object.matches) && object.matches.length === 0) return true;
    if (object.contextMatchCount === 0 && Array.isArray(object.contextMatches) && object.contextMatches.length === 0) return true;
    if (object.matchCount === 0 && (object.stdout === '' || (Array.isArray(object.matches) && object.matches.length === 0))) return true;
    if (object.exitCode === 1 && object.stdout === '') return true;
    if (object.processExitCode === 1 && object.matchCount === 0) return true;
    if (object.result === 'zero matches' || object.executedZeroMatches === true) return true;
    return false;
  });
}
function absenceCandidates(row) {
  return [
    row?.lgvs?.absenceEvidence,
    row?.lgvs?.semanticAbsence,
    row?.lgvs?.absenceProof,
    row?.absenceEvidence,
    row?.evidence && row.evidence.kind === 'semantic-absence' ? row.evidence : null,
    row?.acceptanceProof?.absenceQuery,
    row?.acceptanceProof?.kind && /absence/i.test(row.acceptanceProof.kind) ? row.acceptanceProof : null,
    row?.proof?.kind && /absence/i.test(row.proof.kind) ? row.proof : null
  ].filter(value => value && typeof value === 'object');
}
function hasBehaviorEvidence(row, kind) {
  if (kind === 'absence') {
    return absenceCandidates(row).some(candidate => hasPortableScope(candidate) && hasSemanticQuery(candidate) && hasZeroResult(candidate));
  }
  const evidenceArrays = [
    row?.lgvs?.evidence, row?.lgvs?.runtimeRouteRefs, row?.lgvsEvidenceRefs,
    row?.acceptanceProof?.runtimeEvidenceRefs, row?.acceptanceProof?.directRuntimeRouteRefs,
    row?.evidence?.lgvsEvidenceRefs
  ];
  return evidenceArrays.some(value => Array.isArray(value) && value.some(entry => entry && typeof entry === 'object' && typeof entry.path === 'string'))
    || recursiveFind(row?.evidence, object => object.kind === 'runtime-found' && hasSemanticQuery(object));
}
function hasPositiveEvidence(row) {
  const direct = [row?.lgvs?.evidence, row?.lgvs?.runtimeRouteRefs, row?.lgvsEvidenceRefs,
    row?.acceptanceProof?.runtimeEvidenceRefs, row?.acceptanceProof?.directRuntimeRouteRefs,
    row?.evidence?.lgvsEvidenceRefs].filter(value => Array.isArray(value)).flat();
  return direct.some(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const role = `${entry.role || ''} ${entry.kind || ''}`;
    if (/near.?miss|parser-only|focused-test-source/i.test(role)) return false;
    return /runtime|controller|route|handler|native-menu|focused-test|dogfood/i.test(role);
  }) || recursiveFind(row?.evidence, object => object.kind === 'runtime-found');
}
function closureTarget(row) {
  for (const key of ['parityVerdict', 'recommendedVerdict']) if (ALLOWED_VERDICTS.has(row?.[key])) return row[key];
  if (row?.closureOutcome && ALLOWED_VERDICTS.has(row.verdict)) return row.verdict;
  if (row?.classification === 'ABSENT') return 'MISSING';
  if (row?.classification === 'PARTIAL') return 'PARTIAL';
  if (ALLOWED_VERDICTS.has(row?.verdict)) return row.verdict;
  return null;
}
function closureEvidenceKind(row) {
  const state = row?.evidenceStatus || row?.classification || row?.closureOutcome || row?.verdict;
  if (state === 'SEMANTIC_ABSENCE_CLOSED' || state === 'ABSENT' || row?.verdict === 'MISSING') return 'absence';
  if (state === 'RUNTIME_FOUND' || state === 'PARTIAL' || row?.verdict === 'PARTIAL') return 'positive';
  return null;
}
function expectedArtifactPendingIds(name, data) {
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const rowIds = new Set(rows.map(row => row && row.id));
  if (name === 'files-main.json') return rows.filter(row => row.originalMissingSet === true).map(row => row.id).sort();
  if (['config-crosscutting.json', 'secondary-panels.json', 'commit-bindings.json', 'subcommit-contracts.json'].includes(name)) {
    const scoped = data.scope?.inputMissingSet;
    const ids = Array.isArray(scoped) ? scoped : scoped?.rowIds;
    return (ids || []).filter(id => rowIds.has(id)).sort();
  }
  if (name === 'global-bindings.json') return (data.scope?.rowIds || []).slice().sort();
  if (name === 'global-contracts.json') return (data.scope?.rowIds || []).slice().sort();
  if (name === 'branch-bindings.json') return (data.scope?.expectedIds || []).slice().sort();
  return [];
}

function git(cwd, args, options = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
}

function provisionReplayArchive(root, source, label, fail, replay) {
  if (!source || typeof source.archive !== 'string' || path.isAbsolute(source.archive) || source.archive.includes('..') || !SHA256.test(source.archiveSha256 || '') || !/^[0-9a-f]{40}$/.test(source.commit || '') || !/^[0-9a-f]{40}$/.test(source.tree || '')) {
    fail(`immutable ${label} source archive metadata is missing or non-portable`);
    return null;
  }
  const archivePath = path.resolve(root, source.archive);
  if (!archivePath.startsWith(`${root}${path.sep}`) || !fs.existsSync(archivePath)) { fail(`immutable ${label} source archive is missing: ${source.archive}`); return null; }
  const archiveBytes = fs.readFileSync(archivePath);
  if (crypto.createHash('sha256').update(archiveBytes).digest('hex') !== source.archiveSha256) fail(`immutable ${label} source archive SHA-256 does not match ledger`);
  let tarBytes;
  try { tarBytes = zlib.gunzipSync(archiveBytes); } catch (error) { fail(`immutable ${label} source archive is not gzip: ${error.message}`); return null; }
  const embedded = spawnSync('git', ['get-tar-commit-id'], { input: tarBytes, encoding: 'utf8', maxBuffer: tarBytes.length + 1024 });
  if (embedded.status !== 0 || embedded.stdout.trim() !== source.commit) fail(`immutable ${label} source archive embedded commit does not match ledger`);
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lgvs-parity-${label}-replay-`));
  replay.temporaryRoots.push(temporaryRoot);
  const extracted = spawnSync('tar', ['-xzf', archivePath, '-C', temporaryRoot, '--strip-components=1'], { encoding: 'utf8' });
  if (extracted.status !== 0) { fail(`cannot extract immutable ${label} source archive: ${extracted.stderr.trim()}`); return temporaryRoot; }
  if (git(temporaryRoot, ['init', '-q']).status !== 0) { fail(`cannot initialize immutable ${label} source replay repository`); return temporaryRoot; }
  git(temporaryRoot, ['config', 'core.autocrlf', 'false']);
  const added = git(temporaryRoot, ['add', '-A']);
  const tree = added.status === 0 ? git(temporaryRoot, ['write-tree']) : added;
  if (tree.status !== 0 || tree.stdout.trim() !== source.tree) fail(`immutable ${label} source replay tree does not match ledger`);
  return temporaryRoot;
}

function sourceReplayRoot(root, ledger, fail) {
  const replay = {
    root,
    cache: new Map(),
    lsTreeCache: new Map(),
    pinnedRoot: null,
    currentRoot: null,
    temporaryRoots: [],
    pinnedCommit: ledger?.sources?.upstreamPinned?.commit,
    currentCommit: ledger?.sources?.upstreamCurrent?.commit,
    lgvsCommit: ledger?.sources?.lgvs?.commit,
    rootCommit: ledger?.sources?.lgvs?.commit
  };
  replay.pinnedRoot = provisionReplayArchive(root, ledger?.sources?.upstreamPinned, 'pinned', fail, replay);
  replay.currentRoot = provisionReplayArchive(root, ledger?.sources?.upstreamCurrent, 'current', fail, replay);
  return replay;
}

function replaySourceText(replay, commit, relativePath) {
  if (!relativePortable(relativePath)) return null;
  const cacheKey = `${commit || ''}\u0000${relativePath}`;
  if (replay.cache.has(cacheKey)) return replay.cache.get(cacheKey);
  let text = null;
  if (commit === replay.rootCommit && replay.root) {
    const result = git(replay.root, ['show', `${commit}:${relativePath}`]);
    if (result.status === 0) text = result.stdout;
  } else if (replay.pinnedRoot && commit === replay.pinnedCommit) {
    const absolute = path.resolve(replay.pinnedRoot, relativePath);
    if (absolute.startsWith(`${replay.pinnedRoot}${path.sep}`) && fs.existsSync(absolute)) text = fs.readFileSync(absolute, 'utf8');
  } else if (replay.currentRoot && commit === replay.currentCommit) {
    const absolute = path.resolve(replay.currentRoot, relativePath);
    if (absolute.startsWith(`${replay.currentRoot}${path.sep}`) && fs.existsSync(absolute)) text = fs.readFileSync(absolute, 'utf8');
  } else if (replay.root && commit) {
    const result = git(replay.root, ['show', `${commit}:${relativePath}`]);
    if (result.status === 0) text = result.stdout;
  }
  replay.cache.set(cacheKey, text);
  return text;
}

function blobSha1(text) {
  const bytes = Buffer.from(text, 'utf8');
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function citationValues(value, artifact, label, fail) {
  const result = [];
  const seen = new Set();
  const resolve = (entry, entryLabel) => {
    if (typeof entry === 'string') {
      const table = artifact?.evidenceIndex || artifact?.anchors || {};
      const resolved = table[entry] || table[`lgvs.${entry}`];
      if (!resolved || typeof resolved !== 'object') { fail(`${entryLabel}: citation reference is not registered in the immutable artifact index`); return; }
      resolve(resolved, `${entryLabel} -> ${entry}`);
      return;
    }
    if (!entry || typeof entry !== 'object') { fail(`${entryLabel}: citation must be an object or registered reference`); return; }
    if (entry.anchor && !entry.path) {
      const resolved = artifact?.anchors?.[entry.anchor];
      if (!resolved || typeof resolved !== 'object') { fail(`${entryLabel}: anchor ${entry.anchor} is not registered`); return; }
      resolve({ ...resolved, role: entry.role || resolved.role }, `${entryLabel} -> anchor ${entry.anchor}`);
      return;
    }
    if (!entry.path) { fail(`${entryLabel}: citation does not resolve to a concrete repository path`); return; }
    const identity = `${entry.commit || ''}\u0000${entry.path}\u0000${entry.startLine || entry.line || ''}\u0000${entry.endLine || ''}\u0000${entry.role || ''}`;
    if (!seen.has(identity)) { seen.add(identity); result.push(entry); }
  };
  if (Array.isArray(value)) value.forEach((entry, index) => resolve(entry, `${label} ${index + 1}`));
  else resolve(value, label);
  return result;
}

function artifactCitations(row, artifact, fail) {
  const citations = [];
  const add = (value, label) => citations.push(...citationValues(value, artifact, label, fail));
  for (const side of ['pinned', 'current']) {
    const source = row?.upstream?.[side];
    if (!source) continue;
    add(source.evidence || (source.path ? source : source.anchor ? source : source), `${row.id}: upstream ${side}`);
  }
  const lgvs = row?.lgvs || {};
  for (const [key, value] of Object.entries({
    evidence: lgvs.evidence,
    runtimeRouteRefs: lgvs.runtimeRouteRefs,
    contextEvidence: lgvs.contextEvidence,
    lgvsEvidenceRefs: row?.lgvsEvidenceRefs,
    focusedTestRefs: row?.focusedTestRefs,
    acceptanceRuntimeEvidenceRefs: row?.acceptanceProof?.runtimeEvidenceRefs,
    acceptanceDirectRuntimeRouteRefs: row?.acceptanceProof?.directRuntimeRouteRefs,
    acceptanceFocusedTestRefs: row?.acceptanceProof?.focusedTestRefs
  })) if (value) add(value, `${row.id}: ${key}`);
  const rootEvidence = row?.evidence;
  if (rootEvidence && rootEvidence.kind !== 'semantic-absence') {
    if (rootEvidence.lgvsEvidenceRefs) add(rootEvidence.lgvsEvidenceRefs, `${row.id}: evidence LGVS refs`);
    if (rootEvidence.focusedTestRefs) add(rootEvidence.focusedTestRefs, `${row.id}: evidence focused tests`);
    if (rootEvidence.path) add(rootEvidence, `${row.id}: evidence`);
  }
  if (Array.isArray(row?.proof?.evidence) && row.proof.kind !== 'semantic-absence') add(row.proof.evidence, `${row.id}: proof evidence`);
  for (const nearMiss of row?.nearMisses || []) if (nearMiss?.evidence) add(nearMiss.evidence, `${row.id}: near-miss evidence`);
  return citations;
}

function rangeValues(record, key) {
  const values = [];
  if (Array.isArray(record?.[key])) values.push(...record[key]);
  if (record?.[key] && typeof record[key] === 'object' && !Array.isArray(record[key])) values.push(record[key]);
  const singular = key === 'checkedRanges' ? 'checkedRange' : 'contextRange';
  if (record?.[singular] && typeof record[singular] === 'object') values.push(record[singular]);
  return values;
}

function artifactCheckedFiles(artifact, record) {
  const files = [];
  const add = value => {
    if (Array.isArray(value)) value.forEach(add);
    else if (typeof value === 'string' && value.trim()) files.push(value);
    else if (value && typeof value === 'object' && typeof value.path === 'string') files.push(value.path);
  };
  add(record?.checkedFiles);
  add(record?.checkedFile);
  const names = [];
  if (typeof record?.checkedFileSet === 'string') names.push(record.checkedFileSet);
  for (const name of names) {
    const sets = artifact?.checkedFileSets;
    const set = Array.isArray(sets) ? sets.find(item => item?.name === name) : sets?.[name];
    if (Array.isArray(set)) add(set);
    else if (set?.files) add(set.files);
    else if (Array.isArray(sets) && /source.*tests|tests.*source/i.test(name)) {
      for (const component of sets.filter(item => item?.name === 'lgvs-source' || item?.name === 'lgvs-tests')) add(component.files);
    }
  }
  if (!files.length && typeof record?.command === 'string') {
    const afterSeparator = record.command.split(/\s+--\s+/)[1] || '';
    for (const token of afterSeparator.match(/(?:^|\s)(src|test|src\/[^\s]+|test\/[^\s]+)/g) || []) add(token.trim());
  }
  for (const range of [...rangeValues(record, 'checkedRanges'), ...rangeValues(record, 'contextRanges')]) add(range?.path || range?.file || range?.checkedFile);
  return sortedUnique(files);
}

function executablePatterns(record) {
  const patterns = [];
  if (Array.isArray(record?.patterns)) {
    for (const pattern of record.patterns) {
      if (typeof pattern === 'string') patterns.push({ type: 'regex', value: pattern, flags: record.flags || '' });
      else if (pattern && typeof pattern === 'object') patterns.push({ type: pattern.type === 'fixed' ? 'literal' : pattern.type || 'regex', value: pattern.value ?? pattern.query, flags: pattern.flags || record.flags || '', matchCount: pattern.matchCount });
    }
  }
  if (typeof record?.pattern === 'string') patterns.push({ type: 'regex', value: record.pattern, flags: record.flags || '' });
  if (record?.pattern && typeof record.pattern === 'object') patterns.push({ type: record.pattern.type || 'regex', value: record.pattern.value, flags: record.pattern.flags || '' });
  if (!patterns.length && typeof record?.term === 'string') patterns.push({ type: 'literal', value: record.term, flags: '' });
  if (!patterns.length && typeof record?.query === 'string') patterns.push({ type: 'regex', value: record.query, flags: record.flags || '' });
  if (!patterns.length && typeof record?.authoredPattern === 'string') patterns.push({ type: 'regex', value: record.authoredPattern, flags: record.flags || '' });
  if (!patterns.length && typeof record?.posixEre === 'string') patterns.push({ type: 'regex', value: record.posixEre, flags: record.flags || '' });
  return patterns.filter(pattern => typeof pattern.value === 'string' && pattern.value.length > 0);
}

function countMatches(text, pattern) {
  if (pattern.type === 'literal') { let count = 0; let offset = 0; while (true) { const hit = text.indexOf(pattern.value, offset); if (hit < 0) return count; count += 1; offset = hit + Math.max(pattern.value.length, 1); } }
  let flags = pattern.flags || '';
  if (/case-insensitive|ignorecase|re\.IGNORECASE/i.test(pattern.flags || '')) flags += 'i';
  if (!flags.includes('g')) flags += 'g';
  try { return [...text.matchAll(new RegExp(pattern.value.replace(/\(\?:/g, '('), flags))].length; } catch { return -1; }
}

function rowIdDerived(row, value) {
  if (typeof value !== 'string' || !value) return false;
  const normalized = String(row?.id || '').replace(/[^A-Za-z0-9]+/g, '_');
  const syntheticRow = /^(?:binding|functional_contract)[._]/.test(String(row?.id || ''));
  return value === row.id || value === normalized || (syntheticRow && (value.includes(String(row.id || '')) || value.includes(normalized)))
    || value === `binding_${normalized}` || value === `functional_contract_${normalized}` || /^(?:binding|functional_contract)_/.test(value);
}

function replayAbsenceRecord(row, artifact, replay, record, label, fail, inherited = {}) {
  if (!record || typeof record !== 'object') return 0;
  const base = { ...inherited, ...record };
  let replayed = 0;
  if (Array.isArray(record.queries)) {
    for (const [index, query] of record.queries.entries()) replayed += replayAbsenceRecord(row, artifact, replay, query, `${label} query ${index + 1}`, fail, base);
    return replayed;
  }
  if (Array.isArray(record.evidence) && !executablePatterns(record).length) {
    for (const [index, item] of record.evidence.entries()) replayed += replayAbsenceRecord(row, artifact, replay, item, `${label} evidence ${index + 1}`, fail, base);
    if (replayed) return replayed;
  }
  const requestedFiles = artifactCheckedFiles(artifact, base);
  const patterns = executablePatterns(base);
  if (!requestedFiles.length || !patterns.length) return 0;
  if (patterns.some(pattern => rowIdDerived(row, pattern.value))) { fail(`${label}: synthetic row-ID absence query is not replayable semantic evidence`); return 1; }
  const expected = base.expectedMatchCount ?? base.actualMatchCount ?? base.matchCount ?? base.result?.matchCount ?? base.contextMatchCount;
  const declaredPatternCounts = patterns.filter(pattern => pattern.matchCount !== undefined).map(pattern => pattern.matchCount);
  const actualClaim = base.actualMatchCount ?? base.matchCount ?? base.result?.matchCount ?? base.contextMatchCount ?? (declaredPatternCounts.length === patterns.length ? declaredPatternCounts.reduce((sum, value) => sum + value, 0) : undefined);
  const expectedFromPatterns = declaredPatternCounts.length === patterns.length ? declaredPatternCounts.reduce((sum, value) => sum + value, 0) : undefined;
  const effectiveExpected = expected ?? expectedFromPatterns;
  if (effectiveExpected !== 0 || actualClaim !== 0) fail(`${label}: absence query must declare expected and actual zero matches`);
  const ranges = [...rangeValues(base, 'checkedRanges')];
  const contextRanges = [...rangeValues(base, 'contextRanges')];
  const contexts = contextRanges.length ? contextRanges : (base.contextRange ? [base.contextRange] : []);
  const selected = ranges.length ? ranges : (base.checkedRange ? [base.checkedRange] : contexts.length ? contexts : []);
  const files = [];
  const lsCommit = base.auditedCommit || base.commit || replay.lgvsCommit;
  for (const requested of requestedFiles) {
    const lsKey = `${lsCommit}\u0000${requested}`;
    let listed = replay.lsTreeCache?.get(lsKey);
    if (!listed) {
      const listing = git(replay.root, ['ls-tree', '-r', '--name-only', lsCommit, '--', requested]);
      listed = listing.status === 0 ? listing.stdout.split(/\r?\n/).filter(Boolean) : [];
      replay.lsTreeCache?.set(lsKey, listed);
    }
    files.push(...(listed.length ? listed : [requested]));
  }
  const concreteFiles = sortedUnique(files);
  const fileTexts = new Map();
  for (const file of concreteFiles) {
    const text = replaySourceText(replay, base.auditedCommit || base.commit || replay.lgvsCommit, file);
    if (text === null) { fail(`${label}: checked file is unavailable in immutable replay: ${file}`); continue; }
    fileTexts.set(file, text);
  }
  const readRange = (range, rangeLabel) => {
    const file = range?.path || range?.file || range?.checkedFile || concreteFiles[0];
    const text = fileTexts.get(file);
    if (!text || !Number.isInteger(range?.startLine) || !Number.isInteger(range?.endLine) || range.startLine < 1 || range.endLine < range.startLine) { fail(`${label} ${rangeLabel}: invalid or unavailable immutable line range`); return null; }
    const lines = text.split(/\r?\n/);
    if (range.endLine > lines.length) { fail(`${label} ${rangeLabel}: line range exceeds immutable source`); return null; }
    const selectedText = lines.slice(range.startLine - 1, range.endLine).join('\n');
    const rangeHash = range.rangeSha256 || range.textSha256;
    if (rangeHash && sha256(selectedText) !== rangeHash) fail(`${label} ${rangeLabel}: immutable range SHA-256 mismatch`);
    return { file, text: selectedText };
  };
  const selectedTexts = selected.length ? selected.map((range, index) => readRange(range, `checkedRange ${index + 1}`)).filter(Boolean) : [...fileTexts.entries()].map(([file, text]) => ({ file, text }));
  const contextTexts = contexts.map((range, index) => readRange(range, `contextRange ${index + 1}`)).filter(Boolean);
  const count = texts => texts.reduce((sum, item) => sum + patterns.reduce((inner, pattern) => inner + countMatches(item.text, pattern), 0), 0);
  const actual = count(selectedTexts);
  if (actual !== 0) fail(`${label}: immutable absence replay found ${actual} matches, not zero`);
  if (contextTexts.length) {
    const contextActual = count(contextTexts);
    const contextExpected = base.contextMatchCount ?? 0;
    if (contextActual !== contextExpected) fail(`${label}: contextual replay found ${contextActual} matches, expected ${contextExpected}`);
  }
  if (base.wholeTreeMatchCount !== undefined) {
    const whole = count([...fileTexts.entries()].map(([file, text]) => ({ file, text })));
    if (whole !== base.wholeTreeMatchCount) fail(`${label}: whole-file replay found ${whole} matches, recorded ${base.wholeTreeMatchCount}`);
  }
  if (base.stdout !== undefined && base.stdout !== '' && (base.actualMatchCount === 0 || base.matchCount === 0)) fail(`${label}: zero-match absence claim has non-empty stdout`);
  const exitCode = base.exitCode ?? base.processExitCode ?? base.result?.exitCode;
  if (exitCode !== undefined && exitCode !== 1 && (effectiveExpected === 0 || actualClaim === 0)) fail(`${label}: zero-match absence claim must use exit code 1`);
  replayed += 1;
  return replayed;
}

function absenceRecords(row) {
  const canonical = [
    row?.lgvs?.absenceEvidence, row?.lgvs?.semanticAbsence, row?.lgvs?.absenceProof,
    row?.absenceEvidence, row?.evidence?.kind === 'semantic-absence' ? row.evidence : null,
    row?.acceptanceProof?.absenceQuery, row?.proof?.kind === 'semantic-absence' ? row.proof : null
  ].filter(value => value && typeof value === 'object');
  if (canonical.length) return canonical;
  return [row?.acceptanceProof?.kind && /absence/i.test(row.acceptanceProof.kind) ? row.acceptanceProof : null]
    .filter(value => value && typeof value === 'object');
}

function replayCitation(replay, citation, expectedCommit, label, fail) {
  if (!citation || citation.commit !== expectedCommit) { fail(`${label}: citation commit is not the frozen audited commit`); return false; }
  const text = replaySourceText(replay, expectedCommit, citation.path);
  if (text === null) { fail(`${label}: cited immutable source path is unavailable: ${citation.path}`); return false; }
  const lines = text.split(/\r?\n/);
  const entries = Array.isArray(citation.lines) ? citation.lines : null;
  const startLine = Number.isInteger(citation.startLine) ? citation.startLine : Number.isInteger(citation.line) ? citation.line : null;
  const endLine = Number.isInteger(citation.endLine) ? citation.endLine : startLine;
  if (entries) {
    for (const line of entries) {
      if (!Number.isInteger(line.line) || line.line < 1 || line.line > lines.length || (typeof line.text === 'string' && lines[line.line - 1] !== line.text)) fail(`${label}: captured source line does not match immutable source`);
    }
  } else {
    if (!startLine || !endLine || startLine < 1 || endLine < startLine || endLine > lines.length) { fail(`${label}: citation line range is invalid in immutable source`); return false; }
    const range = lines.slice(startLine - 1, endLine).join('\n');
    if (typeof citation.text === 'string' && range !== citation.text) fail(`${label}: captured citation text does not match immutable source`);
    for (const token of citation.tokens || []) if (typeof token !== 'string' || !token || !range.includes(token)) fail(`${label}: immutable citation is missing token ${JSON.stringify(token)}`);
    const rangeHash = citation.rangeSha256 || citation.textSha256;
    if (rangeHash && sha256(range) !== rangeHash) fail(`${label}: immutable citation range SHA-256 mismatch`);
  }
  if (Array.isArray(citation.tokens) && entries) {
    const all = entries.map(line => lines[line.line - 1]).join('\n');
    for (const token of citation.tokens) if (typeof token !== 'string' || !token || !all.includes(token)) fail(`${label}: immutable citation is missing token ${JSON.stringify(token)}`);
  }
  const fileHash = citation.fileSha256 || citation.sha256 || (citation.blobSha256 && /^[0-9a-f]{64}$/.test(citation.blobSha256) ? citation.blobSha256 : null);
  if (fileHash && sha256(text) !== fileHash) fail(`${label}: immutable cited file SHA-256 mismatch`);
  const blobHash = citation.blobSha1 || citation.blobHash;
  if (blobHash && /^[0-9a-f]{40}$/.test(blobHash) && blobSha1(text) !== blobHash) fail(`${label}: immutable cited blob SHA-1 mismatch`);
  return true;
}

function replayArtifactRow(row, artifact, replay, fail) {
  const citations = artifactCitations(row, artifact, fail);
  for (const [index, citation] of citations.entries()) {
    const label = `${row.id}: citation ${index + 1}`;
    if (citation.commit === replay.pinnedCommit || citation.commit === replay.lgvsCommit || citation.commit === replay.currentCommit) {
      if (citation.commit === replay.currentCommit) {
        if (/current/i.test(citation.source || '') === false) fail(`${label}: governed current citation is missing its current source identity`);
        const hasSemanticEvidence = (typeof citation.text === 'string' && citation.text.trim().length > 0)
          || (Array.isArray(citation.tokens) && citation.tokens.some(token => typeof token === 'string' && token.trim().length > 0));
        const hasStrongHash = [citation.rangeSha256, citation.textSha256, citation.fileSha256, citation.sha256, citation.blobSha256].some(value => SHA256.test(value || ''))
          || [citation.blobSha1, citation.blobHash].some(value => /^[0-9a-f]{40}$/.test(value || ''));
        if (!hasSemanticEvidence || !hasStrongHash) fail(`${label}: current citation requires non-empty text/tokens and a valid range/file/blob hash`);
      } else if (/current/i.test(citation.source || '')) {
        fail(`${label}: current citation does not use the governed current commit`);
      }
      replayCitation(replay, citation, citation.commit, label, fail);
    } else {
      fail(`${row.id}: citation commit is not one of the governed immutable source commits`);
    }
  }
  let absenceCount = 0;
  for (const [index, record] of absenceRecords(row).entries()) absenceCount += replayAbsenceRecord(row, artifact, replay, record, `${row.id}: absence ${index + 1}`, fail);
  return { citations, absenceCount };
}

function validateArtifactRow(row, artifact, replay, fail, artifactName = 'evidence artifact') {
  const artifactReplay = replayArtifactRow(row, artifact, replay, fail);
  const target = closureTarget(row);
  const kind = closureEvidenceKind(row);
  const label = `${artifactName}:${row?.id || 'unknown'}`;
  if (!ALLOWED_VERDICTS.has(target) || !kind) fail(`${label}: artifact row has no canonical target/evidence kind`);
  if (row?.acceptanceProof?.expectedVerdict !== target) fail(`${label}: acceptanceProof.expectedVerdict must equal derived canonical target ${target}`);
  if (kind === 'positive') {
    const direct = artifactReplay.citations.some(entry => entry.commit === replay.lgvsCommit && !/near.?miss|parser-only|focused-test-source/i.test(`${entry.role || ''} ${entry.kind || ''}`));
    if (!direct) fail(`${label}: positive closure evidence did not replay to a direct LGVS runtime citation`);
  } else if (artifactReplay.absenceCount === 0) {
    fail(`${label}: absence closure has no replayable checked-file/query proof`);
  }
  if (kind === 'absence' && hasPositiveEvidence(row)) fail(`${label}: absence closure carries contradictory positive behavior evidence`);
  if (kind === 'positive' && absenceRecords(row).length) fail(`${label}: positive closure carries contradictory absence evidence`);
  return { target, kind, ...artifactReplay };
}

function checkOriginalLayer({ inventory, census, fail }) {
  const original = inventory.originalInventory;
  if (!original || original.schemaVersion !== 1 || original.schema !== 'lazygit-vs-parity-reconciliation/v1') fail('originalInventory layer must preserve reconciliation v1 provenance');
  if (!original || original.generatedFrom !== 'docs/lazygit-parity-census.json') fail('originalInventory generatedFrom is not portable/canonical');
  if (!original || original.scope !== 'Checks the committed five-lane raw-ID/count inventory, normalized memberships, duplicate ownership, and known-set membership; it does not regenerate census rows or close semantic absence evidence.') fail('originalInventory scope must preserve check-only provenance');
  if (!sameOrdered(inventory.sourceArtifacts, original?.sourceArtifacts) || !sameOrdered(inventory.duplicateGroups, original?.duplicateGroups) || !sameOrdered(inventory.knownSets, original?.knownSets) || !sameOrdered(inventory.counts, original?.counts)) fail('legacy reconciliation fields must exactly mirror originalInventory');
  if (!Array.isArray(original?.sourceArtifacts) || original.sourceArtifacts.length !== EXPECTED_ARTIFACTS.length) fail('original inventory must contain exactly five source artifacts');
  const contracts = census.rows.filter(row => row && row.rowType === 'functional-contract');
  const normalizedById = new Map(contracts.map(row => [row.id, row]));
  const overrides = closureOverrideMap(inventory);
  const rawRows = [];
  for (const [artifact, expectedRawCount, originalSha256] of EXPECTED_ARTIFACTS) {
    const item = sourceArtifactByName(original, artifact);
    if (!item) { fail(`original inventory is missing ${artifact}`); continue; }
    if (!SHA256.test(item.originalSha256) || item.originalSha256 !== originalSha256) fail(`${artifact}: original SHA-256 does not preserve the lane artifact identity`);
    if (item.rawCount !== expectedRawCount || !Array.isArray(item.rawRows) || item.rawRows.length !== expectedRawCount) fail(`${artifact}: raw count does not match committed raw rows`);
    if (!Array.isArray(item.normalizedIds)) fail(`${artifact}: normalizedIds must be an array`);
    if (item.inventorySha256 !== sha256(item.rawRows)) fail(`${artifact}: inventorySha256 does not match rawRows`);
    for (const row of item.rawRows || []) {
      rawRows.push({ ...row, artifact });
      if (!row || typeof row !== 'object' || !relativePortable(row.rawStableId) || !relativePortable(row.normalizedId)) fail(`${artifact}: raw row IDs must be portable non-empty strings`);
      if (!normalizedById.has(row.normalizedId)) fail(`${artifact}: raw row ${row.rawStableId} points to an unknown normalized ID`);
      if (!ALLOWED_VERDICTS.has(row.originalVerdict) || !ALLOWED_VERDICTS.has(row.normalizedVerdict)) fail(`${artifact}: raw row ${row.rawStableId} has an invalid verdict`);
      const normalized = normalizedById.get(row.normalizedId);
      const override = overrides.get(row.normalizedId);
      const duplicate = DUPLICATES.find(candidate => candidate.normalizedId === row.normalizedId && row.rawStableId === `${candidate.duplicateArtifact}::duplicate::${candidate.normalizedId}`);
      const expectedOwner = duplicate?.owner || normalized?.owner;
      if (expectedOwner && row.owner !== expectedOwner) fail(`${artifact}: raw row ${row.rawStableId} owner ${row.owner} does not match normalized/duplicate owner ${expectedOwner}`);
      if (normalized && override) {
        if (row.category !== override.sourceCategory || normalized.category !== override.canonicalCategory) fail(`${artifact}: closure-overridden raw row ${row.rawStableId} does not reconcile through its closure mapping`);
        if (row.originalVerdict !== override.sourceVerdict || row.normalizedVerdict !== override.sourceVerdict) fail(`${artifact}: closure-overridden raw row ${row.rawStableId} does not preserve historical source verdict`);
      } else if (normalized) {
        if (row.category !== normalized.category) fail(`${artifact}: raw row ${row.rawStableId} disagrees with normalized category ${row.normalizedId}`);
        if (row.normalizedVerdict !== normalized.verdict) fail(`${artifact}: raw row ${row.rawStableId} disagrees with normalized row ${row.normalizedId}`);
      }
    }
    const expectedNormalized = contracts.filter(row => row.sourceArtifact === artifact).map(row => row.id).sort();
    if (!exactArray(item.normalizedIds, expectedNormalized)) fail(`${artifact}: normalized membership does not match census rows`);
  }
  const rawIdSet = new Set();
  for (const row of rawRows) { if (rawIdSet.has(row.rawStableId)) fail(`duplicate raw stable ID: ${row.rawStableId}`); rawIdSet.add(row.rawStableId); }
  if (rawRows.length !== 237) fail(`reconciliation raw lane total must be 237, got ${rawRows.length}`);
  if (original.counts?.rawLaneRows !== rawRows.length || original.counts?.normalizedRows !== contracts.length || original.counts?.duplicateRawIds !== 3) fail('original inventory summary counts do not reconcile');
  if (!Array.isArray(original.duplicateGroups) || original.duplicateGroups.length !== 3) fail('original inventory must contain exactly three duplicate groups');
  for (const expected of DUPLICATES) {
    const group = original.duplicateGroups.find(item => item.normalizedId === expected.normalizedId);
    if (!group || group.owner !== expected.owner || !Array.isArray(group.rawStableIds) || group.rawStableIds.length !== 2 || !Array.isArray(group.duplicateRawStableIds) || group.duplicateRawStableIds.length !== 1) fail(`duplicate group ${expected.normalizedId} is missing explicit ownership/raw IDs`);
    const matches = rawRows.filter(row => row.normalizedId === expected.normalizedId);
    if (matches.length !== 2) fail(`duplicate group ${expected.normalizedId} must reconcile exactly two raw rows`);
    const expectedRawStableIds = matches.map(row => row.rawStableId);
    const expectedDuplicateRawStableIds = matches.filter(row => row.artifact === expected.duplicateArtifact && row.rawStableId.includes('::duplicate::')).map(row => row.rawStableId);
    if (!exactArray(group?.rawStableIds, expectedRawStableIds)) fail(`duplicate group ${expected.normalizedId} raw ID membership does not match derived raw rows`);
    if (!exactArray(group?.duplicateRawStableIds, expectedDuplicateRawStableIds)) fail(`duplicate group ${expected.normalizedId} duplicate-lane raw ID membership does not match derived raw rows`);
    if (matches.some(row => row.artifact !== expected.duplicateArtifact && row.artifact !== contracts.find(item => item.id === expected.normalizedId)?.sourceArtifact)) fail(`duplicate group ${expected.normalizedId} has an unexpected lane owner`);
  }
  const known = expectedKnownSets(census);
  if (!original.knownSets || !exactArray(original.knownSets.dynamicMenus, known.dynamicMenus) || !exactArray(original.knownSets.operationStateVariants, known.operationStateVariants) || !exactArray(original.knownSets.behaviorChangingConfig, known.behaviorChangingConfig)) fail('known-set membership does not exactly match normalized census categories');
  if (original.counts.dynamicMenus !== known.dynamicMenus.length || original.counts.operationStateVariants !== known.operationStateVariants.length || original.counts.behaviorChangingConfig !== known.behaviorChangingConfig.length) fail('known-set counts do not match explicit arrays');
  return rawRows;
}

function checkEvidenceClosure({ root, census, ledger, inventory, fail, skipArtifactSourceReplay = false }) {
  const closure = inventory.evidenceClosure;
  if (!closure || closure.schema !== CLOSURE_SCHEMA || closure.status !== 'CLOSED' || closure.deficientEvidenceCount !== 0) fail('evidenceClosure must be CLOSED with zero deficient evidence');
  const evidenceDir = path.join(root, 'docs', 'lazygit-parity-evidence-waves');
  const indexPath = path.join(evidenceDir, 'index.json');
  if (!fs.existsSync(indexPath)) { fail('evidence-wave index is missing'); return; }
  const index = readJson(indexPath);
  const indexRef = closure.index;
  const actualIndexSha = sha256File(indexPath);
  if (!indexRef || indexRef.path !== 'docs/lazygit-parity-evidence-waves/index.json' || indexRef.sha256 !== actualIndexSha) fail('evidence-wave index path/hash is not exact and portable');
  if (index.schema !== INDEX_SCHEMA || index.status !== 'COMPLETE' || indexRef.schema !== INDEX_SCHEMA || indexRef.status !== 'COMPLETE') fail('evidence-wave index must be COMPLETE with the pinned schema');
  if (!sameOrdered(index.canonicalArtifacts, EVIDENCE_ARTIFACTS) || !sameOrdered(indexRef.canonicalArtifacts, EVIDENCE_ARTIFACTS)) fail('evidence-wave canonical artifact membership is not exact');
  if (index.expectedPendingCount !== 331 || index.pendingCoveredCount !== 331 || index.pendingUncoveredCount !== 0 || !Array.isArray(index.pendingUncoveredIds) || index.pendingUncoveredIds.length !== 0 || Object.keys(index.crossArtifactDuplicateIds || {}).length !== 0) fail('evidence-wave index pending union/count metadata is not closed');
  const entries = Array.isArray(index.artifacts) ? index.artifacts : [];
  if (entries.length !== EVIDENCE_ARTIFACTS.length || entries.some((entry, index) => entry.artifact !== EVIDENCE_ARTIFACTS[index])) fail('evidence-wave index artifact entries are incomplete or reordered');
  const directoryNames = fs.readdirSync(evidenceDir).sort();
  if (!sameOrdered(directoryNames, [...EVIDENCE_ARTIFACTS, 'index.json'].sort())) fail('evidence-wave directory contains unindexed, missing, or foreign artifacts');
  const artifactRecords = Array.isArray(closure.artifacts) ? closure.artifacts : [];
  if (artifactRecords.length !== EVIDENCE_ARTIFACTS.length) fail('evidence closure must contain exactly eight artifact records');
  const artifactRecordByName = new Map(artifactRecords.map(item => [item.artifact, item]));
  const union = [];
  const replay = skipArtifactSourceReplay ? null : sourceReplayRoot(root, ledger, fail);
  const artifactDataCache = new Map();
  const replayedArtifactRows = new Map();
  for (const name of EVIDENCE_ARTIFACTS) {
    const file = path.join(evidenceDir, name);
    const entry = entries.find(item => item.artifact === name);
    const record = artifactRecordByName.get(name);
    if (!entry || !record) { fail(`evidence closure is missing artifact ${name}`); continue; }
    const data = readJson(file);
    artifactDataCache.set(name, data);
    const actualSha = sha256File(file);
    if (entry.status !== 'COMPLETE' || record.status !== 'COMPLETE' || data.status !== 'COMPLETE') fail(`${name}: artifact status is not COMPLETE in every layer`);
    if (!SHA256.test(entry.sha256 || '') || !SHA256.test(record.sha256 || '') || !SHA256.test(record.artifactSha256 || '') || entry.sha256 !== actualSha || record.sha256 !== actualSha || record.artifactSha256 !== actualSha) fail(`${name}: artifact SHA-256 does not match bytes in every durable layer`);
    if (entry.rowCount !== data.rows?.length || record.rowCount !== data.rows?.length || entry.pendingCoveredCount !== record.pendingCoveredCount) fail(`${name}: artifact row/count metadata does not match bytes`);
    if (record.path !== `docs/lazygit-parity-evidence-waves/${name}` || record.artifactId !== name) fail(`${name}: artifact identity/path is not portable and exact`);
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const rowIds = rows.map(row => row && row.id);
    if (rowIds.some(id => typeof id !== 'string' || !id) || new Set(rowIds).size !== rowIds.length) fail(`${name}: artifact row IDs must be non-empty and unique`);
    const expectedPending = expectedArtifactPendingIds(name, data);
    if (!sameOrdered(record.pendingRowIds, expectedPending) || record.pendingRowIds.length !== expectedPending.length) fail(`${name}: pending membership does not match its declared scope`);
    const contextOnly = rowIds.filter(id => !expectedPending.includes(id)).sort();
    if (!sameOrdered(record.contextOnlyRowIds, contextOnly)) fail(`${name}: context-only membership does not match artifact rows`);
    if (record.pendingCoveredCount !== expectedPending.length) fail(`${name}: pending covered count is not independently derived`);
    if (record.scopeDigest !== sha256(data.scope)) fail(`${name}: scope digest does not match artifact scope`);
    for (const artifactRow of rows) {
      if (!skipArtifactSourceReplay) {
        const validated = validateArtifactRow(artifactRow, data, replay, fail, name);
        if (artifactRow?.id) replayedArtifactRows.set(`${name}\u0000${artifactRow.id}`, validated);
      } else {
        const target = closureTarget(artifactRow);
        const kind = closureEvidenceKind(artifactRow);
        const label = `${name}:${artifactRow?.id || 'unknown'}`;
        if (!ALLOWED_VERDICTS.has(target) || !kind) fail(`${label}: artifact row has no canonical target/evidence kind`);
        if (artifactRow?.acceptanceProof?.expectedVerdict !== target) fail(`${label}: acceptanceProof.expectedVerdict must equal derived canonical target ${target}`);
        if (kind === 'absence' && hasPositiveEvidence(artifactRow)) fail(`${label}: absence closure carries contradictory positive behavior evidence`);
        if (kind === 'positive' && absenceRecords(artifactRow).length) fail(`${label}: positive closure carries contradictory absence evidence`);
      }
    }
    for (const id of expectedPending) union.push(id);
  }
  const input = closure.inputMissingSet;
  const unionIds = sortedUnique(union);
  if (!input || input.count !== 331 || !sameOrdered(input.rowIds, unionIds) || input.sha256 !== sha256(unionIds)) fail('evidence closure inputMissingSet is not the exact eight-artifact union');
  if (union.length !== 331 || unionIds.length !== 331) fail(`evidence closure union must contain 331 unique rows, got ${union.length}/${unionIds.length}`);
  const durableUnion = closure.union;
  if (!durableUnion || durableUnion.count !== 331 || !sameOrdered(durableUnion.rowIds, unionIds) || durableUnion.sha256 !== sha256(unionIds) || !Array.isArray(durableUnion.duplicateIds) || durableUnion.duplicateIds.length !== 0 || !Array.isArray(durableUnion.foreignIds) || durableUnion.foreignIds.length !== 0) fail('evidenceClosure.union is not the exact hashed eight-artifact union');
  const currentRows = new Map(census.rows.map(row => [row.id, row]));
  for (const id of unionIds) if (!currentRows.has(id)) fail(`evidence closure row is foreign to census: ${id}`);
  const overrides = Array.isArray(closure.overrides) ? closure.overrides : [];
  if (overrides.length !== 331) fail(`evidence closure must contain exactly 331 overrides, got ${overrides.length}`);
  const overrideIds = new Set();
  for (const item of overrides) {
    const label = `closure override ${item?.rowId || 'unknown'}`;
    if (!item || typeof item.rowId !== 'string' || overrideIds.has(item.rowId)) { fail(`${label}: override row IDs must be unique`); continue; }
    overrideIds.add(item.rowId);
    const record = artifactRecordByName.get(item.artifact);
    if (!record || item.artifactId !== item.artifact || item.artifactSha256 !== record.sha256 || !record.pendingRowIds.includes(item.rowId)) fail(`${label}: artifact membership/hash is not exact`);
    const row = currentRows.get(item.rowId);
    if (!row || item.sourceVerdict !== 'MISSING' || !ALLOWED_VERDICTS.has(item.canonicalVerdict) || item.expectedVerdict !== item.canonicalVerdict) fail(`${label}: source/canonical/expected verdict mapping is invalid`);
    if (row && row.verdict !== item.canonicalVerdict) fail(`${label}: canonical verdict does not match current census product verdict`);
    const file = path.join(evidenceDir, item.artifact || '');
    if (!artifactDataCache.has(item.artifact) && !fs.existsSync(file)) { fail(`${label}: artifact file is missing`); continue; }
    const data = artifactDataCache.get(item.artifact) || readJson(file);
    const artifactRow = data.rows?.[item.artifactRowIndex - 1];
    if (!artifactRow || artifactRow.id !== item.rowId || item.rowDigest !== sha256(artifactRow)) fail(`${label}: row index/digest does not match evidence bytes`);
    const target = closureTarget(artifactRow);
    const kind = closureEvidenceKind(artifactRow);
    let replayable;
    if (skipArtifactSourceReplay) replayable = true;
    else {
      const artifactReplay = replayedArtifactRows.get(`${item.artifact}\u0000${artifactRow.id}`) || replayArtifactRow(artifactRow, data, replay, fail);
      replayable = kind === 'absence'
        ? artifactReplay.absenceCount > 0
        : artifactReplay.citations.some(entry => entry.commit === replay.lgvsCommit && !/near.?miss|parser-only|focused-test-source/i.test(`${entry.role || ''} ${entry.kind || ''}`));
    }
    if (target !== item.canonicalVerdict || kind !== item.evidenceKind || artifactRow.acceptanceProof?.expectedVerdict !== target || !replayable) fail(`${label}: canonical target, acceptance proof, or behavior-grade evidence shape is invalid`);
    if (kind === 'absence' && hasPositiveEvidence(artifactRow)) fail(`${label}: absence evidence row carries positive behavior evidence`);
    if (kind === 'positive' && absenceCandidates(artifactRow).some(candidate => hasPortableScope(candidate) && hasSemanticQuery(candidate) && hasZeroResult(candidate))) fail(`${label}: positive evidence row carries contradictory absence proof`);
  }
  if (!sameOrdered([...overrideIds].sort(), unionIds)) fail('evidence closure overrides do not cover the exact union once');
  const productGap = census.rows.filter(row => row.verdict === 'MISSING').map(row => row.id).sort();
  if (!sameOrdered(census.productGapSet, productGap) || census.productGapSet.length !== 184) fail('productGapSet must exactly equal all current product MISSING rows');
  const expectedClosureMetadata = {
    historicalDeficientRowsClosed: 331,
    artifactCount: 8,
    reconciliationPath: 'docs/lazygit-parity-reconciliation.json',
    productParityClaim: 'NOT_CLAIMED'
  };
  for (const [label, document] of [['census', census], ['ledger', ledger]]) {
    if (!document.evidenceClosure || document.evidenceClosure.status !== 'CLOSED' || document.evidenceClosure.deficientRows !== 0 || document.evidenceClosure.reason !== null || !/not a product-behavior missingness set/i.test(document.evidenceClosure.missingSetMeaning || '')) fail(`${label}: CENSUS_COMPLETE evidenceClosure metadata is invalid`);
    for (const [key, value] of Object.entries(expectedClosureMetadata)) if (document.evidenceClosure[key] !== value) fail(`${label}: evidenceClosure.${key} does not preserve closure metadata`);
    if (!Array.isArray(document.missingSet) || document.missingSet.length !== 0) fail(`${label}: missingSet must be the empty deficient-evidence set after closure`);
  }
  if (ledger.productGapSet && (!sameOrdered(ledger.productGapSet, productGap) || ledger.productGapSet.length !== 184)) fail('ledger productGapSet does not match census productGapSet');
  for (const temporaryRoot of replay?.temporaryRoots || []) fs.rmSync(temporaryRoot, { recursive: true, force: true });
  return unionIds;
}

function checkReconciliation({ root, census, ledger, inventory: suppliedInventory, skipArtifactSourceReplay = false } = {}) {
  const errors = [];
  root = root || path.resolve(__dirname, '..');
  census = census || readJson(path.join(root, 'docs', 'lazygit-parity-census.json'));
  ledger = ledger || readJson(path.join(root, 'docs', 'lazygit-parity-ledger.json'));
  const inventoryPath = suppliedInventory ? null : path.resolve(root, census.provenance?.reconciliationInventory?.path || path.join('docs', 'lazygit-parity-reconciliation.json'));
  const inventory = suppliedInventory || (inventoryPath && fs.existsSync(inventoryPath) ? readJson(inventoryPath) : null);
  const fail = message => errors.push(message);
  if (!inventory) return ['reconciliation inventory is missing'];
  if (inventory.schemaVersion !== 2 || inventory.schema !== 'lazygit-vs-parity-reconciliation/v2') fail('reconciliation inventory schema/version is invalid');
  if (inventory.generatedFrom !== 'docs/lazygit-parity-census.json') fail('reconciliation inventory generatedFrom is not portable/canonical');
  if (inventory.scope !== 'Checks the original five-lane raw-to-normalized inventory and the complete evidence-closure override union; closure is evidence completeness, not product parity.') fail('reconciliation inventory scope must document both layers and product boundary');
  const rawRows = checkOriginalLayer({ inventory, census, fail });
  if (!ledger.provenance || stableJson(ledger.provenance) !== stableJson(census.provenance)) fail('ledger/census provenance differs from reconciliation source');
  const contracts = census.rows.filter(row => row && row.rowType === 'functional-contract');
  if (census.coverage?.functionalContracts?.rawLaneRows !== rawRows.length || census.coverage?.functionalContracts?.duplicateRawIds !== 3 || census.coverage?.functionalContracts?.uniqueNormalized !== contracts.length) fail('census functional coverage does not reconcile with original raw inventory');
  if (census.coverage?.sourceReconciliation?.duplicateStableIdsResolved !== 3 || census.coverage?.sourceReconciliation?.allStableIdsUnique !== true) fail('census source reconciliation does not preserve duplicate ownership');
  const known = expectedKnownSets(census);
  const coverageKnown = census.coverage?.knownSets;
  if (!coverageKnown || coverageKnown.dynamicMenus !== known.dynamicMenus.length || coverageKnown.operationStateVariants !== known.operationStateVariants.length || coverageKnown.behaviorChangingConfig !== known.behaviorChangingConfig.length || coverageKnown.represented !== true) fail('census known-set counts/representation do not reconcile');
  checkEvidenceClosure({ root, census, ledger, inventory, fail, skipArtifactSourceReplay });
  return errors;
}

function main() {
  const root = path.resolve(__dirname, '..');
  const censusPath = path.join(root, 'docs', 'lazygit-parity-census.json');
  const inventoryPath = path.join(root, 'docs', 'lazygit-parity-reconciliation.json');
  const census = readJson(censusPath);
  if (process.argv.includes('--write')) {
    const existing = fs.existsSync(inventoryPath) ? readJson(inventoryPath) : null;
    fs.writeFileSync(inventoryPath, `${JSON.stringify(buildInventory(census, existing), null, 2)}\n`);
    console.log(`wrote ${path.relative(root, inventoryPath)} (original inventory preserved; evidence closure carried forward without inference)`);
  }
  const errors = checkReconciliation({ root, census });
  if (errors.length) { errors.forEach(error => console.error(`parity reconciliation: ${error}`)); process.exitCode = 1; return; }
  console.log('Parity reconciliation valid: original 237 raw rows -> 234 normalized contracts, 3 duplicate groups; evidence closure 331/331 across 8 COMPLETE artifacts; product gap set remains explicit (184 MISSING).');
}

if (require.main === module) main();
module.exports = { buildInventory, checkReconciliation, checkOriginalLayer, expectedKnownSets, hasBehaviorEvidence, closureTarget, sourceReplayRoot, validateArtifactRow };
