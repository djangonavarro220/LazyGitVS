#!/usr/bin/env node
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { checkReconciliation } = require('./reconcile-parity-census');

const repositoryRoot = path.resolve(__dirname, '..');
const cliArgs = process.argv.slice(2);
const testSchemaOnly = cliArgs.includes('--test-schema-only');
if (testSchemaOnly && process.env.NODE_ENV !== 'test') {
  console.error('--test-schema-only is restricted to the parity test harness after an authoritative full replay');
  process.exit(2);
}
function optionValue(name) {
  const index = cliArgs.indexOf(name);
  return index >= 0 && cliArgs[index + 1] ? cliArgs[index + 1] : null;
}
const positionalArgs = cliArgs.filter((arg, index) => !arg.startsWith('--') && cliArgs[index - 1] !== '--archive-root');
const ledgerPath = path.resolve(positionalArgs[0] || path.join(repositoryRoot, 'docs', 'lazygit-parity-ledger.json'));
const errors = [];
const allowedVerdicts = new Set(['EXACT', 'ADAPTED_EQUIVALENT', 'PARTIAL', 'MISSING', 'VS_CODE_EXCEPTION']);
const hashPattern = /^[0-9a-f]{40}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const evidenceClosureReason = 'semantic-absence-evidence-not-yet-closed';
let ledger;
let census;
let archiveRoot;
let temporaryArchiveRoot;
const reusableArchiveRoot = optionValue('--archive-root');
const sourceContentsCache = new Map();
const treeListingCache = new Map();
const closureArtifactCache = new Map();
const closureOverrideByRowId = new WeakMap();

function fail(message) { errors.push(message); }
function isHash(value) { return hashPattern.test(value || ''); }
function isSha256(value) { return sha256Pattern.test(value || ''); }
function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}
function isIsoTimestamp(value) { return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /T\d{2}:\d{2}:\d{2}/.test(value); }
function git(cwd, args, options = {}) { return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options }); }
function jsonFile(file, label) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { fail(`${label} is not valid JSON: ${error.message}`); return null; } }
function validRelativePath(value) { return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..') && !value.includes('*') && !value.includes('\\'); }
function commitExists(repo, commit, label) { const result = git(repo, ['cat-file', '-e', `${commit}^{commit}`]); if (result.status !== 0) fail(`${label} does not exist as a commit: ${commit}`); return result.status === 0; }
function canonical(value) { if (Array.isArray(value)) return value.map(canonical); if (value && typeof value === 'object') return Object.keys(value).sort().reduce((out, key) => { out[key] = canonical(value[key]); return out; }, {}); return value; }
function sameObject(a, b) { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }
function histogram(items) { return items.reduce((result, row) => { result[row.verdict] = (result[row.verdict] || 0) + 1; return result; }, {}); }
function normalizedClaimLine(line) { return line.trim().replace(/^[-*]\s+/, ''); }
function markdownFiles(dir) { if (!fs.existsSync(dir)) return []; const result = []; for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const entryPath = path.join(dir, entry.name); if (entry.isDirectory()) result.push(...markdownFiles(entryPath)); else if (entry.isFile() && entry.name.endsWith('.md')) result.push(entryPath); } return result; }

ledger = jsonFile(ledgerPath, 'parity ledger');
if (!ledger) process.exit(1);
const censusPath = path.resolve(repositoryRoot, ledger.censusPath || path.join('docs', 'lazygit-parity-census.json'));
const claimsRoot = path.resolve(positionalArgs[1] || path.join(repositoryRoot, 'docs'));
census = jsonFile(censusPath, 'parity census');
if (!census) process.exit(1);

function provisionPinnedArchive() {
  if (reusableArchiveRoot) {
    const candidate = path.resolve(reusableArchiveRoot);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) { fail(`reusable pinned archive root is not a directory: ${reusableArchiveRoot}`); return; }
    archiveRoot = candidate;
    return;
  }
  const pinned = ledger.sources && ledger.sources.upstreamPinned;
  if (!pinned || !validRelativePath(pinned.archive)) { fail('sources.upstreamPinned.archive must be a portable repository-relative path'); return; }
  const archivePath = path.resolve(repositoryRoot, pinned.archive);
  if (!archivePath.startsWith(`${repositoryRoot}${path.sep}`) || !fs.existsSync(archivePath)) { fail(`pinned upstream archive does not exist: ${pinned.archive}`); return; }
  const archive = fs.readFileSync(archivePath);
  const digest = crypto.createHash('sha256').update(archive).digest('hex');
  if (digest !== pinned.archiveSha256) fail(`pinned upstream archive SHA-256 mismatch: expected ${pinned.archiveSha256}, got ${digest}`);
  let tarBytes;
  try { tarBytes = zlib.gunzipSync(archive); } catch (error) { fail(`pinned upstream archive is not valid gzip: ${error.message}`); return; }
  const embedded = spawnSync('git', ['get-tar-commit-id'], { input: tarBytes, encoding: 'utf8', maxBuffer: tarBytes.length + 1024 });
  if (embedded.status !== 0 || embedded.stdout.trim() !== pinned.commit) fail(`pinned archive commit mismatch: expected ${pinned.commit}, got ${embedded.stdout.trim() || 'none'}`);
  temporaryArchiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-audit-'));
  const extracted = spawnSync('tar', ['-xzf', archivePath, '-C', temporaryArchiveRoot, '--strip-components=1'], { encoding: 'utf8' });
  if (extracted.status !== 0) { fail(`cannot extract pinned archive: ${extracted.stderr.trim()}`); return; }
  const initialized = git(temporaryArchiveRoot, ['init', '-q']);
  if (initialized.status !== 0) fail(`cannot initialize extracted archive: ${initialized.stderr.trim()}`);
  git(temporaryArchiveRoot, ['config', 'core.autocrlf', 'false']);
  const added = git(temporaryArchiveRoot, ['add', '-A']);
  const tree = added.status === 0 ? git(temporaryArchiveRoot, ['write-tree']) : added;
  if (tree.status !== 0 || tree.stdout.trim() !== pinned.tree) fail(`pinned archive tree mismatch: expected ${pinned.tree}, got ${tree.stdout.trim() || 'none'}`);
  archiveRoot = temporaryArchiveRoot;
}
function sourceContents(repo, commit, relativePath) {
  if (!validRelativePath(relativePath)) return null;
  const cacheKey = `${repo}\u0000${commit || ''}\u0000${relativePath}`;
  if (sourceContentsCache.has(cacheKey)) return sourceContentsCache.get(cacheKey);
  let value = null;
  if (repo === archiveRoot && !commit) { const absolute = path.resolve(repo, relativePath); if (absolute.startsWith(`${repo}${path.sep}`) && fs.existsSync(absolute)) value = fs.readFileSync(absolute, 'utf8'); }
  else { const result = git(repo, ['show', `${commit}:${relativePath}`]); if (result.status === 0) value = result.stdout; }
  sourceContentsCache.set(cacheKey, value);
  return value;
}
function gitBlobSha1(contents) {
  const bytes = Buffer.from(contents, 'utf8');
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
function boundedFiles(repo, commit, paths) {
  const cacheKey = `${repo}\u0000${commit}\u0000${[...paths].sort().join('\u0000')}`;
  if (treeListingCache.has(cacheKey)) return treeListingCache.get(cacheKey);
  const listing = git(repo, ['ls-tree', '-r', '--name-only', commit, '--', ...paths]);
  const value = { status: listing.status, stderr: listing.stderr, files: [...new Set(listing.stdout.split(/\r?\n/).filter(Boolean))] };
  treeListingCache.set(cacheKey, value);
  return value;
}
function verifyEvidence(repo, expectedCommit, evidence, label, requirement = {}) {
  const entries = Array.isArray(evidence) ? evidence : evidence && typeof evidence === 'object' ? [evidence] : [];
  if (entries.length === 0) { if (!requirement.optional) fail(`${label}: evidence is required`); return; }
  entries.forEach((entry, index) => {
    const item = `${label} evidence ${index + 1}`;
    if (!entry || typeof entry !== 'object' || !validRelativePath(entry.path)) { fail(`${item}: invalid repository-relative path`); return; }
    if (entry.commit !== expectedCommit) fail(`${item}: evidence commit must equal ${expectedCommit}`);
    const startLine = Number.isInteger(entry.startLine) ? entry.startLine : entry.line;
    const endLine = Number.isInteger(entry.endLine) ? entry.endLine : startLine;
    if (Array.isArray(entry.lines)) {
      if (!entry.lines.length || entry.lines.some(line => !Number.isInteger(line?.line) || line.line < 1)) { fail(`${item}: invalid source line records`); return; }
    } else if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) { fail(`${item}: invalid inclusive line range`); return; }
    if ((!Array.isArray(entry.tokens) || entry.tokens.length === 0 || entry.tokens.some(token => typeof token !== 'string' || !token)) && !Array.isArray(entry.lines) && typeof entry.text !== 'string') { fail(`${item}: non-empty evidence tokens or exact captured text are required`); return; }
    if (typeof entry.role !== 'string' || !entry.role.trim()) { if (!requirement.allowMissingRole) fail(`${item}: behavior evidence role is required`); }
    const contents = sourceContents(repo, repo === archiveRoot ? null : expectedCommit, entry.path);
    if (contents === null) { fail(`${item}: path does not exist in evidence source: ${entry.path}`); return; }
    const lines = contents.split(/\r?\n/);
    let range;
    if (Array.isArray(entry.lines)) {
      for (const line of entry.lines) if (line.line > lines.length || (typeof line.text === 'string' && lines[line.line - 1] !== line.text)) fail(`${item}: captured source line does not equal immutable source`);
      range = entry.lines.map(line => lines[line.line - 1]).join('\n');
    } else {
      if (endLine > lines.length) { fail(`${item}: impossible range ${startLine}-${endLine}; ${entry.path} has ${lines.length} lines`); return; }
      range = lines.slice(startLine - 1, endLine).join('\n');
      for (const token of entry.tokens || []) if (!range.includes(token)) fail(`${item}: range is missing expected token ${JSON.stringify(token)}`);
      if (typeof entry.text === 'string' && endLine === startLine && lines[startLine - 1] !== entry.text) fail(`${item}: captured text does not equal source line`);
    }
    if (Array.isArray(entry.tokens)) for (const token of entry.tokens) if (!range.includes(token)) fail(`${item}: cited lines are missing expected token ${JSON.stringify(token)}`);
    const rangeSha = entry.rangeSha256 || entry.textSha256;
    if (rangeSha && crypto.createHash('sha256').update(range).digest('hex') !== rangeSha) fail(`${item}: cited range SHA-256 does not match immutable source`);
    const fileSha = entry.fileSha256 || entry.sha256 || (entry.blobSha256 && /^[0-9a-f]{64}$/.test(entry.blobSha256) ? entry.blobSha256 : null);
    if (fileSha && crypto.createHash('sha256').update(contents).digest('hex') !== fileSha) fail(`${item}: cited file SHA-256 does not match immutable source`);
    const blobSha = entry.blobSha1 || entry.blobHash;
    if (blobSha && /^[0-9a-f]{40}$/.test(blobSha) && gitBlobSha1(contents) !== blobSha) fail(`${item}: cited blob SHA-1 does not match immutable source`);
  });
}
function countPattern(contents, pattern) {
  if (pattern.type === 'literal') { let count = 0; let offset = 0; while (true) { const hit = contents.indexOf(pattern.value, offset); if (hit < 0) return count; count += 1; offset = hit + Math.max(pattern.value.length, 1); } }
  if (pattern.type === 'regex') { let flags = pattern.flags || 'g'; if (!flags.includes('g')) flags += 'g'; const regex = new RegExp(pattern.value, flags); return [...contents.matchAll(regex)].length; }
  return -1;
}
function rowIdDerivedValue(row, value) {
  if (!value) return false;
  const normalizedId = String(row.id || '').replace(/[^A-Za-z0-9]+/g, '_');
  const syntheticRow = /^(?:binding|functional_contract)[._]/.test(String(row.id || ''));
  return value === row.id || value === normalizedId || (syntheticRow && (value.includes(String(row.id || '')) || value.includes(normalizedId)))
    || value === `binding_${normalizedId}` || value === `functional_contract_${normalizedId}` || /^(?:binding|functional_contract)_/.test(value);
}
function rowIdDerivedPattern(row, pattern) { return rowIdDerivedValue(row, typeof pattern?.value === 'string' ? pattern.value : ''); }
function validSemanticAnchors(row, absence) {
  if (!Array.isArray(absence?.semanticAnchors) || absence.semanticAnchors.length === 0) return false;
  const allowedKinds = new Set(['action', 'config-symbol', 'controller-route']);
  const anchors = absence.semanticAnchors.filter(anchor => anchor && typeof anchor === 'object' && allowedKinds.has(anchor.kind) && typeof anchor.value === 'string' && anchor.value.trim());
  if (anchors.length !== absence.semanticAnchors.length) return false;
  const action = String(row.action || '').trim().toLowerCase();
  const actionAnchor = anchors.some(anchor => anchor.kind === 'action' && (anchor.value.trim().toLowerCase() === action || action.includes(anchor.value.trim().toLowerCase())));
  const routeAnchor = anchors.some(anchor => ['config-symbol', 'controller-route'].includes(anchor.kind) && /[A-Za-z]/.test(anchor.value) && !rowIdDerivedValue(row, anchor.value));
  if (!actionAnchor && !routeAnchor) return false;
  return true;
}
function hasClosedSemanticAbsence(row) {
  const absence = row?.lgvs?.absenceEvidence;
  if (!absence || typeof absence !== 'object' || !validSemanticAnchors(row, absence)) return false;
  if (!Array.isArray(absence.checkedFiles) || absence.checkedFiles.length === 0 || absence.checkedFiles.some(value => !validRelativePath(value))) return false;
  if (!Array.isArray(absence.searchTerms) || absence.searchTerms.length === 0 || absence.searchTerms.some(value => typeof value !== 'string' || !value.trim() || rowIdDerivedValue(row, value))) return false;
  if (!Array.isArray(absence.patterns) || absence.patterns.length === 0 || absence.patterns.some(pattern => !pattern || !['literal', 'regex'].includes(pattern.type) || typeof pattern.value !== 'string' || !pattern.value || rowIdDerivedPattern(row, pattern))) return false;
  return absence.expectedMatchCount === 0 && absence.actualMatchCount === 0 && Array.isArray(absence.matches) && absence.matches.length === 0;
}
function missingSetEntries(value, label) {
  if (!Array.isArray(value)) { fail(`${label}: missingSet must be an array of structured evidence-closure entries`); return []; }
  const seen = new Set();
  const entries = value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || typeof entry.rowId !== 'string' || !entry.rowId.trim() || entry.reason !== evidenceClosureReason) { fail(`${label}: entry ${index + 1} must contain rowId and reason ${evidenceClosureReason}`); return null; }
    if (seen.has(entry.rowId)) fail(`${label}: duplicate rowId ${entry.rowId}`);
    seen.add(entry.rowId);
    return { rowId: entry.rowId, reason: entry.reason };
  }).filter(Boolean);
  if (!sameObject(entries, [...entries].sort((a, b) => a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0))) fail(`${label}: rowIds must be unique and sorted`);
  return entries;
}
function verifyAbsenceEvidence(row, expectedCommit, label) {
  const absence = row?.lgvs?.absenceEvidence;
  if (!absence || typeof absence !== 'object') { fail(`${label}: executable absence evidence is required`); return; }
  if (absence.auditedCommit !== expectedCommit) fail(`${label}: absence evidence must bind to audited LGVS commit ${expectedCommit}`);
  if (!validSemanticAnchors(row, absence)) fail(`${label}: semantic absence anchors tied to action/config symbol/controller route are required`);
  if (!Array.isArray(absence.checkedFiles) || absence.checkedFiles.length === 0 || absence.checkedFiles.some(value => !validRelativePath(value))) fail(`${label}: absence checkedFiles must be portable, existing file paths`);
  if (!Array.isArray(absence.searchTerms) || absence.searchTerms.length === 0 || absence.searchTerms.some(value => typeof value !== 'string' || !value.trim() || rowIdDerivedValue(row, value))) fail(`${label}: absence searchTerms must be non-empty semantic terms`);
  if (!Array.isArray(absence.patterns) || absence.patterns.length === 0) fail(`${label}: executable absence patterns are required`);
  for (const pattern of absence.patterns || []) if (rowIdDerivedPattern(row, pattern)) fail(`${label}: synthetic row-ID absence patterns are not semantic evidence`);
  if (absence.expectedMatchCount !== 0 || absence.actualMatchCount !== 0 || !Array.isArray(absence.matches) || absence.matches.length !== 0) fail(`${label}: absence evidence must record expected/actual zero matches`);
  const contents = [];
  const ranges = Array.isArray(absence.checkedRanges) ? absence.checkedRanges : [];
  if (ranges.length) {
    for (const [index, range] of ranges.entries()) {
      const rangeLabel = `${label}: checkedRange ${index + 1}`;
      if (!range || !validRelativePath(range.path) || !absence.checkedFiles.includes(range.path) || !Number.isInteger(range.startLine) || !Number.isInteger(range.endLine) || range.startLine < 1 || range.endLine < range.startLine) { fail(`${rangeLabel}: portable checked file and valid line range are required`); continue; }
      const text = sourceContents(repositoryRoot, expectedCommit, range.path);
      if (text === null) { fail(`${rangeLabel}: source is unavailable`); continue; }
      const lines = text.split(/\r?\n/);
      if (range.endLine > lines.length) { fail(`${rangeLabel}: line range exceeds source`); continue; }
      const selected = lines.slice(range.startLine - 1, range.endLine).join('\n');
      if (typeof range.textSha256 === 'string' && crypto.createHash('sha256').update(selected).digest('hex') !== range.textSha256) fail(`${rangeLabel}: text SHA-256 mismatch`);
      contents.push({ file: range.path, text: selected });
    }
  } else {
    const listing = boundedFiles(repositoryRoot, expectedCommit, absence.checkedFiles || []);
    if (listing.status !== 0) fail(`${label}: cannot enumerate bounded absence paths: ${listing.stderr.trim()}`);
    if (!listing.files.length) fail(`${label}: bounded absence paths contain no audited files`);
    for (const file of listing.files) { const text = sourceContents(repositoryRoot, expectedCommit, file); if (text === null) fail(`${label}: absence checked file does not exist at audited commit: ${file}`); else contents.push({ file, text }); }
  }
  let actual = 0;
  for (const pattern of absence.patterns || []) {
    if (!pattern || !['literal', 'regex'].includes(pattern.type) || typeof pattern.value !== 'string' || !pattern.value) { fail(`${label}: invalid absence literal/regex pattern`); continue; }
    if (rowIdDerivedPattern(row, pattern)) continue;
    for (const file of contents) actual += countPattern(file.text, pattern);
  }
  if (actual !== 0) fail(`${label}: executable absence search found ${actual} matches, not zero`);
}
function meaningfulRationale(value, label) {
  if (typeof value !== 'string' || value.trim().length < 40 || /VS Code-native adaptation|does it differently|platform adaptation$/i.test(value.trim())) fail(`${label}: meaningful platform rationale is required`);
}
function verifyAcceptanceProof(row, label, listedMissingIds, closureClosed = false) {
  const proof = row.acceptanceProof;
  if (!proof || typeof proof !== 'object') { fail(`${label}: acceptance proof is required`); return; }
  if (proof.expectedVerdict !== row.verdict) fail(`${label}: acceptanceProof.expectedVerdict must equal row.verdict`);
  if (closureClosed && row.verdict === 'MISSING' && /absence/i.test(String(proof.kind || ''))) {
    if (!proof.kind || (!Array.isArray(proof.checkedFiles) && !row.lgvs?.absenceEvidence && !proof.absenceQuery)) fail(`${label}: closed MISSING acceptance proof must retain bounded semantic-absence scope`);
    return;
  }
  if (closureClosed && row.verdict === 'PARTIAL' && /runtime|behavior|route|source/i.test(String(proof.kind || ''))) {
    const refs = [...(Array.isArray(proof.directRuntimeRouteRefs) ? proof.directRuntimeRouteRefs : []), ...(Array.isArray(proof.runtimeEvidenceRefs) ? proof.runtimeEvidenceRefs : []), ...(Array.isArray(proof.focusedTestRefs) ? proof.focusedTestRefs : [])];
    if (!refs.length && proof.sourceRouteVerified !== true && proof.realGitProbe !== 'not required' && typeof proof.missingBoundary !== 'string') fail(`${label}: closed PARTIAL acceptance proof must retain canonical runtime/source evidence references or an explicit missing boundary`);
    return;
  }
  if (proof.kind === 'evidence-closure-open') {
    if (row.verdict !== 'MISSING' || !listedMissingIds.has(row.id) || proof.source !== 'docs/lazygit-parity-census.json' || typeof proof.check !== 'string' || !/semantic-absence-evidence-not-yet-closed/i.test(proof.check)) fail(`${label}: open evidence-closure proof must be a listed MISSING row with the canonical closure reason`);
    return;
  }
  if (proof.kind === 'absence-check') { if (row.verdict !== 'MISSING' || typeof proof.source !== 'string' || proof.source !== 'scripts/reconcile-parity-census.js' || typeof proof.check !== 'string' || !/zero-match|absence/i.test(proof.check)) fail(`${label}: MISSING acceptance proof must name the executable semantic absence check`); return; }
  if (proof.kind !== 'behavior') { fail(`${label}: acceptance proof kind must be behavior, absence-check, or evidence-closure-open`); return; }
  const closureRefs = [...(Array.isArray(proof.directRuntimeRouteRefs) ? proof.directRuntimeRouteRefs : []), ...(Array.isArray(proof.runtimeEvidenceRefs) ? proof.runtimeEvidenceRefs : []), ...(Array.isArray(proof.focusedTestRefs) ? proof.focusedTestRefs : [])];
  if (![proof.handler, proof.gitState, proof.uiCheck, ...closureRefs, ...(Array.isArray(proof.tests) ? proof.tests : [])].some(value => typeof value === 'string' && value.trim())) fail(`${label}: acceptance proof must name a real handler, test, Git-state, UI check, or canonical closure reference`);
  if (typeof proof.source !== 'string' || !validRelativePath(proof.source)) fail(`${label}: acceptance proof source must be portable`);
}

function closureArtifactRow(inventory, row, root) {
  let overrideMap = inventory ? closureOverrideByRowId.get(inventory) : null;
  if (inventory && !overrideMap) {
    overrideMap = new Map((inventory.evidenceClosure?.overrides || []).filter(item => item?.rowId).map(item => [item.rowId, item]));
    closureOverrideByRowId.set(inventory, overrideMap);
  }
  const override = overrideMap ? overrideMap.get(row.id) : inventory?.evidenceClosure?.overrides?.find(item => item?.rowId === row.id);
  if (!override || typeof override.artifact !== 'string' || !Number.isInteger(override.artifactRowIndex)) return null;
  const artifactPath = path.resolve(root, 'docs', 'lazygit-parity-evidence-waves', override.artifact);
  if (!artifactPath.startsWith(`${root}${path.sep}`) || (!closureArtifactCache.has(artifactPath) && !fs.existsSync(artifactPath))) { fail(`${row.id}: closure artifact is missing or non-portable`); return null; }
  let artifact = closureArtifactCache.get(artifactPath);
  if (!artifact) {
    artifact = jsonFile(artifactPath, `closure artifact ${override.artifact}`);
    if (artifact) closureArtifactCache.set(artifactPath, artifact);
  }
  const artifactRow = artifact?.rows?.[override.artifactRowIndex - 1];
  if (!artifactRow || artifactRow.id !== row.id) { fail(`${row.id}: closure artifact row index does not resolve to the census row`); return null; }
  return { artifact, artifactRow };
}

function materializePinnedEvidence(value, artifact, label) {
  const entries = [];
  const resolve = (entry, entryLabel) => {
    if (Array.isArray(entry)) { entry.forEach((item, index) => resolve(item, `${entryLabel} ${index + 1}`)); return; }
    if (!entry || typeof entry !== 'object') { if (entry !== undefined && entry !== null) fail(`${entryLabel}: pinned evidence reference must be an object`); return; }
    if (entry.evidence !== undefined) { resolve(entry.evidence, `${entryLabel}.evidence`); return; }
    if (entry.anchor && !entry.path) {
      const anchor = artifact?.anchors?.[entry.anchor];
      if (!anchor) { fail(`${entryLabel}: pinned evidence anchor ${entry.anchor} is missing from closure artifact`); return; }
      resolve({ ...anchor, role: entry.role || anchor.role }, `${entryLabel} -> ${entry.anchor}`); return;
    }
    if (!entry.path) { fail(`${entryLabel}: pinned evidence does not resolve to an immutable path`); return; }
    entries.push(entry);
  };
  resolve(value, label);
  return entries;
}

function parseAuditRows(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex(line => line === '## Full keybindings dump');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## Checklist'));
  if (start < 0 || end < 0) { fail('audit inventory boundaries are missing'); return []; }
  let context;
  const rows = [];
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index];
    if (line.startsWith('### ')) { context = line.slice(4); continue; }
    if (!context || !line.startsWith('- ')) continue;
    const body = line.slice(2);
    const match = body.startsWith('```:') ? body.match(/^```:\s+\*\*(.*?)\*\*(?:\s+—\s+(.*))?$/) : body.match(/^`([^`]*)`:\s+\*\*(.*?)\*\*(?:\s+—\s+(.*))?$/);
    if (!match) continue;
    rows.push({ context, key: body.startsWith('```:') ? '`' : match[1], action: body.startsWith('```:') ? match[1] : match[2], line: index + 1 });
  }
  return rows;
}

function verifySemanticClaim(row, label) {
  const claim = typeof row.semanticClaim === 'string' ? row.semanticClaim : row.lgvs?.semanticClaim;
  if (typeof claim !== 'string' || !claim.trim()) { fail(`${label}: concise semantic claim is required`); return; }
  const generated = claim.match(/normalized from .*? into (EXACT|ADAPTED_EQUIVALENT|PARTIAL|MISSING|VS_CODE_EXCEPTION)\.?/i);
  if (generated) fail(`${label}: generated normalization verdict prose is not a semantic claim`);
  for (const mentioned of claim.match(/\b(EXACT|ADAPTED_EQUIVALENT|PARTIAL|MISSING|VS_CODE_EXCEPTION)\b/g) || []) if (mentioned !== row.verdict) fail(`${label}: semanticClaim mentions ${mentioned}, but verdict is ${row.verdict}`);
}

function validate() {
  if (ledger.schemaVersion !== 2 || ledger.schema !== 'lazygit-vs-parity-ledger/v2') fail('ledger schema/version must be v2');
  if (census.schemaVersion !== 2 || census.schema !== 'lazygit-vs-parity-census/v2') fail('census schema/version must be v2');
  const pinned = ledger.sources && ledger.sources.upstreamPinned;
  const censusPinned = census.sources && census.sources.upstreamPinned;
  if (!pinned || !censusPinned) fail('pinned upstream source metadata is required in ledger and census');
  if (sameObject(pinned, censusPinned) === false) fail('ledger and census pinned source metadata disagree');
  if (!pinned || !isHash(pinned.commit) || pinned.commit !== 'bea025f5b7abbefe306a252826f1ccb2482baa00') fail('pinned upstream commit must preserve the bea025f archive contract');
  if (!pinned || pinned.repository !== 'https://github.com/jesseduffield/lazygit') fail('pinned upstream repository is invalid');
  if (!pinned || !isHash(pinned.tree) || pinned.tree !== 'd75186f512a0cb6e58914a6257be5db6293cc559') fail('pinned upstream tree must preserve the committed archive tree');
  if (!pinned || !isSha256(pinned.archiveSha256) || pinned.archiveSha256 !== '79f8949328b37c3cb380fc6ba5ad6e1315646f9de2bf0b8f53b03b5fca375cd2') fail('pinned archive SHA-256 must preserve the committed archive digest');
  if (!pinned || pinned.offlineReproducible !== true) fail('pinned archive must be marked offlineReproducible');
  if (pinned && /current|tmp|home|saldo/i.test(pinned.provenance || '')) fail('pinned provenance must stay portable and archive-specific');
  provisionPinnedArchive();
  const current = ledger.sources && ledger.sources.upstreamCurrent;
  const censusCurrent = census.sources && census.sources.upstreamCurrent;
  if (!current || !sameObject(current, censusCurrent)) fail('ledger and census current upstream metadata disagree');
  if (!current || current.repository !== 'https://github.com/jesseduffield/lazygit' || !isHash(current.commit) || !isHash(current.tree) || current.commit === pinned?.commit) fail('current upstream metadata must contain a distinct full SHA and tree');
  if (!current || !isIsoDate(current.date) || !isIsoTimestamp(current.commitDate)) fail('current upstream metadata must contain ISO date and commitDate');
  if (!current || current.offlineReproducible !== true || current.archive !== 'test/fixtures/lazygit-ddceff696286811d2adc02e27bad1b275b9b1c75.tar.gz' || current.archiveSha256 !== 'c050ad144406fcc24f2b31c06a3e3e1e1b43047dd84e882d8ce3327d6b0a478f' || !/frozen|archive|replayed mechanically/i.test(current.provenance || '')) fail('current upstream must preserve the committed offline-reproducible archive contract');
  const lgvsSource = ledger.sources && ledger.sources.lgvs;
  const censusLgvs = census.sources && census.sources.lgvs;
  if (!lgvsSource || !sameObject(lgvsSource, censusLgvs)) fail('ledger and census LGVS metadata disagree');
  if (!lgvsSource || !isHash(lgvsSource.commit) || !isHash(lgvsSource.tree) || lgvsSource.repository !== 'https://github.com/djangonavarro220/LazyGitVS') fail('LGVS source metadata is invalid');
  if (lgvsSource && commitExists(repositoryRoot, lgvsSource.commit, 'reviewed LGVS commit')) { const tree = git(repositoryRoot, ['rev-parse', `${lgvsSource.commit}^{tree}`]); if (tree.status !== 0 || tree.stdout.trim() !== lgvsSource.tree) fail('reviewed LGVS tree does not belong to reviewed LGVS commit'); if (git(repositoryRoot, ['merge-base', '--is-ancestor', lgvsSource.commit, 'HEAD']).status !== 0) fail('reviewed LGVS commit is not reachable from HEAD'); }
  if (!isIsoDate(ledger.reviewedAt) || ledger.reviewedAt !== census.generatedAt) fail('reviewedAt/generatedAt must be the same ISO date');

  const auditPath = path.resolve(repositoryRoot, census.provenance?.auditInventory?.path || path.join('docs', 'lazygit-parity-audit.md'));
  if (!auditPath.startsWith(`${repositoryRoot}${path.sep}`) || !fs.existsSync(auditPath)) fail('audit inventory path is missing or non-portable');
  const auditRows = fs.existsSync(auditPath) ? parseAuditRows(auditPath) : [];
  if (auditRows.length !== 294) fail(`audit inventory must contain exactly 294 actions, got ${auditRows.length}`);
  const rows = Array.isArray(census.rows) ? census.rows : [];
  const bindingRows = rows.filter(row => row && row.rowType === 'binding');
  const contractRows = rows.filter(row => row && row.rowType === 'functional-contract');
  const reconciliationPath = path.resolve(repositoryRoot, census.provenance?.reconciliationInventory?.path || path.join('docs', 'lazygit-parity-reconciliation.json'));
  const reconciliationInventory = fs.existsSync(reconciliationPath) ? jsonFile(reconciliationPath, 'reconciliation inventory') : null;
  const closureIds = new Set(reconciliationInventory?.evidenceClosure?.overrides?.map(item => item.rowId) || []);
  const reconciliationErrors = checkReconciliation({ root: repositoryRoot, census, ledger, skipArtifactSourceReplay: testSchemaOnly });
  reconciliationErrors.forEach(fail);
  const censusMissingEntries = missingSetEntries(census.missingSet, 'census missingSet');
  const ledgerMissingEntries = missingSetEntries(ledger.missingSet, 'ledger missingSet');
  if (!sameObject(censusMissingEntries, ledgerMissingEntries)) fail('ledger and census missingSet evidence-closure entries disagree');
  const listedMissingIds = new Set(censusMissingEntries.map(entry => entry.rowId));
  const evidenceDeficientRows = rows.filter(row => row && row.verdict === 'MISSING' && !closureIds.has(row.id) && !hasClosedSemanticAbsence(row));
  const evidenceDeficientIds = evidenceDeficientRows.map(row => row.id).sort();
  if (!sameObject([...listedMissingIds].sort(), evidenceDeficientIds)) fail(`missingSet must exactly equal evidence-deficient MISSING row IDs (${evidenceDeficientIds.length})`);
  if (bindingRows.length !== 294) fail(`census must contain exactly 294 binding rows, got ${bindingRows.length}`);
  if (contractRows.length !== 234) fail(`census must contain 234 normalized functional contracts, got ${contractRows.length}`);
  const rowIds = new Set();
  const bindingTuples = new Set();
  for (const row of rows) {
    const label = row.id || row.rowType || 'row';
    if (typeof row.id !== 'string' || !row.id.trim()) fail(`${label}: id is required`); else if (rowIds.has(row.id)) fail(`duplicate stable census row id: ${row.id}`); else rowIds.add(row.id);
    if (!allowedVerdicts.has(row.verdict)) fail(`${label}: invalid/unclassified verdict ${row.verdict}`);
    verifySemanticClaim(row, label);
    for (const pattern of row.lgvs?.absenceEvidence?.patterns || []) if (rowIdDerivedPattern(row, pattern)) fail(`${label}: synthetic row-ID absence patterns are not accepted as semantic evidence`);
    if (closureIds.has(row.id)) {
      if (!row.acceptanceProof || row.acceptanceProof.expectedVerdict !== row.verdict) fail(`${label}: closure-overridden row acceptanceProof.expectedVerdict must equal row.verdict`);
      verifyAcceptanceProof(row, label, listedMissingIds, true);
      const closure = closureArtifactRow(reconciliationInventory, row, repositoryRoot);
      const finalPinned = materializePinnedEvidence(row.upstream?.pinned, closure?.artifact, `${label}: census pinned`);
      const artifactPinned = materializePinnedEvidence(closure?.artifactRow?.upstream?.pinned, closure?.artifact, `${label}: closure pinned`);
      const evidence = [...finalPinned, ...artifactPinned];
      const deduped = [...new Map(evidence.map(entry => [`${entry.commit}\u0000${entry.path}\u0000${entry.startLine || entry.line || ''}\u0000${entry.endLine || ''}`, entry])).values()];
      verifyEvidence(archiveRoot, pinned.commit, deduped, `${label}: upstream pinned immutable closure`, { allowMissingRole: true });
    } else {
      verifyAcceptanceProof(row, label, listedMissingIds);
      verifyEvidence(archiveRoot, pinned.commit, row.upstream?.pinned?.evidence, `${label}: upstream pinned`, { allowMissingRole: true });
    }
    if (row.rowType === 'binding') {
      if (typeof row.context !== 'string' || !row.context.trim() || typeof row.key !== 'string' || typeof row.action !== 'string' || !row.action.trim()) fail(`${label}: context/key/action are required`);
      const tuple = `${row.context}\u0000${row.key}\u0000${row.action}`; if (bindingTuples.has(tuple)) fail(`duplicate binding context/key/action tuple: ${row.context} ${row.key} ${row.action}`); else bindingTuples.add(tuple);
      if (bindingRows.length === auditRows.length) { const expected = auditRows[bindingRows.indexOf(row)]; if (row.context !== expected.context || row.key !== expected.key || row.action !== expected.action) fail(`${label}: audit context/key/action mismatch`); if (row.auditSource?.path !== 'docs/lazygit-parity-audit.md' || row.auditSource.line !== expected.line) fail(`${label}: stale audit source line`); }
    } else if (row.rowType === 'functional-contract') {
      if (typeof row.category !== 'string' || !row.category.trim() || typeof row.sourceArtifact !== 'string' || !row.sourceArtifact.trim()) fail(`${label}: category/sourceArtifact are required`);
      const currentEvidence = row.upstream?.current?.evidence;
      const currentBound = row.upstream?.current?.revision === current?.commit
        || row.upstream?.current?.commit === current?.commit
        || (Array.isArray(currentEvidence) && currentEvidence.length > 0 && currentEvidence.every(entry => entry.commit === current?.commit));
      if (!currentBound) fail(`${label}: current drift metadata must bind the current upstream SHA`);
    } else fail(`${label}: unsupported rowType`);
    if (row.verdict === 'EXACT' || row.verdict === 'ADAPTED_EQUIVALENT') {
      verifyEvidence(repositoryRoot, lgvsSource.commit, row.lgvs?.evidence, `${label}: LGVS`);
      const roles = row.lgvs.evidence.map(entry => entry.role);
      if (!roles.some(role => /runtime|controller|route|native-menu/.test(role))) fail(`${label}: ${row.verdict} requires direct LGVS runtime route/controller evidence`);
      if (!roles.some(role => role === 'focused-test' || role === 'dogfood')) fail(`${label}: ${row.verdict} requires focused test or dogfood evidence`);
      if (row.lgvs.absenceEvidence) fail(`${label}: positive verdicts must not carry absence evidence`);
    } else if (row.verdict === 'PARTIAL') {
      verifyEvidence(repositoryRoot, lgvsSource.commit, row.lgvs?.evidence, `${label}: LGVS`);
      if (!row.lgvs.evidence.some(entry => /runtime|controller|route|native-menu/.test(entry.role))) fail(`${label}: PARTIAL requires direct runtime slice evidence`);
      if (row.lgvs.evidence.every(entry => entry.path === 'src/lazygitConfig.ts')) fail(`${label}: config-only evidence cannot prove PARTIAL`);
      if (typeof row.missingBoundary !== 'string' && typeof row.acceptanceProof.missingBoundary !== 'string') fail(`${label}: PARTIAL requires explicit missingBoundary`);
      if (row.lgvs.absenceEvidence) fail(`${label}: PARTIAL must not carry boilerplate absence evidence`);
    } else if (row.verdict === 'MISSING') {
      if (Array.isArray(row.lgvs?.evidence) && row.lgvs.evidence.length) fail(`${label}: MISSING must not carry positive LGVS evidence`);
      if (hasClosedSemanticAbsence(row)) {
        if (listedMissingIds.has(row.id)) fail(`${label}: closed semantic absence evidence must not remain in missingSet`);
        verifyAbsenceEvidence(row, lgvsSource.commit, `${label}: LGVS`);
      } else if (!listedMissingIds.has(row.id)) fail(`${label}: MISSING without closed semantic absence evidence must be listed in missingSet`);
    } else if (row.verdict === 'VS_CODE_EXCEPTION') {
      verifyEvidence(repositoryRoot, lgvsSource.commit, row.lgvs?.evidence, `${label}: LGVS`);
      if (!row.lgvs.evidence.some(entry => /runtime|controller|route|native/.test(entry.role))) fail(`${label}: VS_CODE_EXCEPTION requires native replacement evidence`);
      meaningfulRationale(row.platformRationale, label);
      if (row.lgvs.absenceEvidence) fail(`${label}: native replacement rows must not carry boilerplate absence evidence`);
    }
    if (['ADAPTED_EQUIVALENT', 'VS_CODE_EXCEPTION'].includes(row.verdict)) meaningfulRationale(row.platformRationale, label);
  }
  const forbidden = /TARGETED_AUDIT_ACTIVE|PARTIAL_BOUNDED|MISSING_BRANCH_PR_PARTIAL_COMMIT_BROWSER|PLATFORM_REPLACEMENT|(^|[^A-Z])GAP([^A-Z]|$)/;
  if (forbidden.test(JSON.stringify(census)) || forbidden.test(JSON.stringify(ledger))) fail('canonical artifacts contain a forbidden active/custom/unclassified verdict marker');
  if (!['CENSUS_COMPLETE', 'CENSUS_INCOMPLETE'].includes(census.status) || census.status !== ledger.status) fail('ledger and census must agree on CENSUS_COMPLETE or CENSUS_INCOMPLETE');
  const expectedClosureStatus = evidenceDeficientIds.length ? 'OPEN' : 'CLOSED';
  for (const [label, document] of [['census', census], ['ledger', ledger]]) {
    const closureMetadataValid = document.evidenceClosure?.historicalDeficientRowsClosed === 331
      && document.evidenceClosure?.artifactCount === 8
      && document.evidenceClosure?.reconciliationPath === 'docs/lazygit-parity-reconciliation.json'
      && document.evidenceClosure?.productParityClaim === 'NOT_CLAIMED';
    if (!document.evidenceClosure || document.evidenceClosure.label !== 'semantic-absence-evidence-closure' || document.evidenceClosure.status !== expectedClosureStatus || document.evidenceClosure.deficientRows !== evidenceDeficientIds.length || document.evidenceClosure.reason !== (evidenceDeficientIds.length ? evidenceClosureReason : null) || !/not a product-behavior missingness set/i.test(document.evidenceClosure.missingSetMeaning || '') || !closureMetadataValid) fail(`${label}: evidenceClosure metadata does not reconcile with semantic absence closure`);
    const blocker = Array.isArray(document.blockers) && document.blockers.find(item => item && item.type === 'evidence-closure');
    if (evidenceDeficientIds.length && (!blocker || blocker.status !== 'OPEN' || blocker.reason !== evidenceClosureReason || blocker.rowCount !== evidenceDeficientIds.length)) fail(`${label}: evidence-closure blocker does not reconcile with deficient row count`);
  }
  if (census.status === 'CENSUS_COMPLETE') {
    if (evidenceDeficientIds.length !== 0 || censusMissingEntries.length !== 0) fail('CENSUS_COMPLETE requires zero evidence-deficient rows and missingSet: []');
  } else if (census.status === 'CENSUS_INCOMPLETE') {
    if (evidenceDeficientIds.length === 0 || censusMissingEntries.length !== evidenceDeficientIds.length) fail('CENSUS_INCOMPLETE requires an exact non-empty evidence-closure missingSet');
  }
  const bindingCounts = histogram(bindingRows); const contractCounts = histogram(contractRows); const totalCounts = histogram(rows);
  if (!sameObject(census.coverage.bindings.byVerdict, bindingCounts) || !sameObject(census.coverage.functionalContracts.byVerdict, contractCounts)) fail('census verdict histograms do not reconcile');
  if (ledger.summary?.bindingRows !== 294 || ledger.summary?.functionalContracts !== 234 || ledger.summary?.totalRows !== 528 || !sameObject(ledger.summary.byVerdict, totalCounts) || !sameObject(ledger.summary.bindingByVerdict, bindingCounts) || !sameObject(ledger.summary.contractByVerdict, contractCounts)) fail('ledger summary totals do not reconcile');
  if (!Array.isArray(ledger.bindingIndex) || ledger.bindingIndex.length !== 294 || !Array.isArray(ledger.functionalContractIndex) || ledger.functionalContractIndex.length !== 234) fail('ledger executive indexes have incorrect row counts');
  if (!sameObject(ledger.bindingIndex.map(row => row.id), bindingRows.map(row => row.id))) fail('ledger binding index disagrees with census');
  if (!sameObject(ledger.functionalContractIndex.map(row => row.id).sort(), contractRows.map(row => row.id).sort())) fail('ledger functional contract index disagrees with census');
  const expectedProductGapIds = rows.filter(row => row.verdict === 'MISSING').map(row => row.id).sort();
  if (!Array.isArray(census.productGapSet) || !sameObject(census.productGapSet, expectedProductGapIds)) fail('census productGapSet must exactly equal all current product MISSING rows');
  if (!Array.isArray(ledger.productGapSet) || !sameObject(ledger.productGapSet, expectedProductGapIds)) fail('ledger productGapSet must exactly equal all current product MISSING rows');
  if (!sameObject(ledger.coverage, census.coverage) || !sameObject(ledger.provenance, census.provenance) || !sameObject(ledger.evidenceClosure, census.evidenceClosure) || !sameObject(ledger.blockers, census.blockers)) fail('ledger/census coverage, provenance, or evidence-closure metadata disagree');
  if (ledger.externalClaims?.canonicalSurface !== 'docs/lazygit-parity-census.json' || ledger.externalClaims?.markersOptional !== true) fail('external claim policy must designate the census as canonical and markers as optional');
  const censusMarkdownPath = path.join(repositoryRoot, 'docs', 'lazygit-parity-census.md');
  if (!fs.existsSync(censusMarkdownPath)) fail('census summary Markdown is missing'); else { const markdown = fs.readFileSync(censusMarkdownPath, 'utf8'); if (!markdown.includes(`**Status: ${census.status}.**`) || !markdown.includes('294/294') || !markdown.includes('234/237') || !markdown.includes('331') || !markdown.includes('184') || !markdown.includes('341') || !markdown.includes('missingSet: []')) fail('census Markdown summary is stale or incomplete'); }
  const recordedAuditHash = census.provenance?.auditInventory?.sha256; if (!isSha256(recordedAuditHash) || crypto.createHash('sha256').update(fs.readFileSync(auditPath)).digest('hex') !== recordedAuditHash) fail('audit inventory provenance SHA-256 mismatch');
  const claimRecords = new Map((ledger.externalClaims?.records || []).map(record => [record.id, record])); const seenMarkers = new Map();
  for (const file of markdownFiles(claimsRoot)) { const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/); lines.forEach((line, index) => { if (/(?:re-audit(?:ed)?|auditado)/i.test(line)) for (const match of line.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) if (!isIsoDate(match[0]) || match[0] < ledger.reviewedAt) fail(`stale audit claim in ${path.relative(repositoryRoot, file)}:${index + 1}: ${match[0]}`); if (/Source:.*jesseduffield\/lazygit/i.test(line) && !line.includes(pinned.commit)) fail(`stale upstream provenance in ${path.relative(repositoryRoot, file)}:${index + 1}`); const marker = line.match(/<!--\s*parity-claim:\s*(\{.*\})\s*-->/); if (!marker) return; try { const claim = JSON.parse(marker[1]); const record = claimRecords.get(claim.id); const location = `${path.relative(repositoryRoot, file)}:${index + 1}`; if (!record) { fail(`unregistered external parity claim in ${location}: ${claim.id || 'missing id'}`); return; } if (seenMarkers.has(claim.id)) fail(`duplicate external parity claim for ${claim.id}: ${seenMarkers.get(claim.id)} and ${location}`); else seenMarkers.set(claim.id, location); if (claim.verdict !== record.verdict || claim.reviewedAt !== record.reviewedAt || claim.claim !== record.claim) fail(`contradictory external claim in ${location}: ${claim.id}`); const canonicalRow = rows.find(row => row.id === record.rowId); if (!canonicalRow || canonicalRow.verdict !== record.verdict) fail(`external claim ${claim.id} is not bound to the canonical census verdict`); let proseIndex = index + 1; while (proseIndex < lines.length && !lines[proseIndex].trim()) proseIndex += 1; if (proseIndex >= lines.length || normalizedClaimLine(lines[proseIndex]) !== record.claim) fail(`canonical marker/prose disagreement in ${location}: ${claim.id}`); } catch (error) { fail(`invalid external parity claim in ${path.relative(repositoryRoot, file)}:${index + 1}: ${error.message}`); } }); }
  for (const [id, record] of claimRecords) { if (!allowedVerdicts.has(record.verdict) || !isIsoDate(record.reviewedAt) || typeof record.claim !== 'string' || !record.claim.trim()) fail(`invalid external claim record: ${id}`); const row = rows.find(item => item.id === record.rowId); if (!row || row.verdict !== record.verdict) fail(`external claim record is not bound to canonical verdict: ${id}`); }
}

try {
  validate();
} finally {
  if (temporaryArchiveRoot) fs.rmSync(temporaryArchiveRoot, { recursive: true, force: true });
}
if (errors.length) { for (const error of errors) console.error(`parity census: ${error}`); process.exit(1); }
const rows = census.rows || [];
console.log(`Parity census valid: ${rows.filter(row => row.rowType === 'binding').length} bindings + ${rows.filter(row => row.rowType === 'functional-contract').length} functional contracts; ${Object.entries(histogram(rows)).map(([key, value]) => `${key}=${value}`).join(', ')}.`);
