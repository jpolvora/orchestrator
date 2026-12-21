'use strict';

// Spec 00138 (issue #208): fail fast when the test suite or an sdw-run
// verification gate starts under a Node version outside the pinned range,
// instead of failing deep inside unrelated tests on a green tree.
// Single-sourced check shared by every entry point:
//   - the package.json `pretest` lifecycle script runs this file before
//     `npm test` starts `node --test` (the `test` script itself stays the
//     exact full-suite command);
//   - sdw_run.cjs calls assertNodeVersion() at its CLI entry (main) and at
//     the start of runVerificationGates().
// The required range is read from the nearest ancestor package.json
// `engines.node` where feasible. FALLBACK_RANGE only applies when no
// declaring package.json is found above this file (for example an
// installed skills tree with no package.json above it).

const fs = require('fs');
const path = require('path');

const FALLBACK_RANGE = '>=22.20.0 <23';
const MAX_ANCESTOR_LEVELS = 8;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)];
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// Supports space-separated comparators such as ">=22.20.0 <23" (a partial
// version like "23" compares as 23.0.0). No other range syntax is needed.
function satisfiesRange(version, range) {
  const actual = Array.isArray(version) ? version : parseVersion(version);
  if (!actual || typeof range !== 'string') return false;
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) return false;
  return comparators.every((token) => {
    const match = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
    const operator = match[1] || '=';
    const target = parseVersion(match[2]);
    if (!target) return false;
    const cmp = compareVersions(actual, target);
    switch (operator) {
      case '>=': return cmp >= 0;
      case '<=': return cmp <= 0;
      case '>': return cmp > 0;
      case '<': return cmp < 0;
      default: return cmp === 0;
    }
  });
}

function findDeclaredRange(startDir) {
  let dir = startDir ? path.resolve(startDir) : __dirname;
  for (let level = 0; level <= MAX_ANCESTOR_LEVELS; level += 1) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && pkg.engines && typeof pkg.engines.node === 'string' && pkg.engines.node.trim()) {
        return pkg.engines.node.trim();
      }
    } catch (e) {
      // No readable package.json at this level: keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return FALLBACK_RANGE;
}

function formatNodeVersionError(actualVersion, range) {
  return `Error: Node ${actualVersion} is outside the pinned range ${range}; run "nvm use" (per .nvmrc) and retry.`;
}

// Returns null when `version` (default: the running process.version)
// satisfies the required range (default: the declared range), otherwise
// the single actionable error line. Accepting an injected version keeps
// the regression test independent of the runner host Node.
function checkNodeVersion(version, range) {
  const actual = version === undefined || version === null ? process.version : version;
  const required = range ? range : findDeclaredRange();
  return satisfiesRange(actual, required) ? null : formatNodeVersionError(actual, required);
}

function assertNodeVersion(version, range) {
  const error = checkNodeVersion(version, range);
  if (error) {
    console.error(error);
    process.exit(1);
  }
}

module.exports = {
  FALLBACK_RANGE,
  parseVersion,
  satisfiesRange,
  findDeclaredRange,
  formatNodeVersionError,
  checkNodeVersion,
  assertNodeVersion
};

if (require.main === module) {
  assertNodeVersion();
}
