'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

const DEFAULT_TEST_PATTERNS = ['tests/**', '**/*.test.*', '**/*.spec.*'];

function globToRegex(pattern) {
  const norm = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let reStr = '^';
  let i = 0;
  while (i < norm.length) {
    if (norm.slice(i, i + 3) === '**/') {
      reStr += '(?:.*/)?';
      i += 3;
    } else if (norm.slice(i, i + 2) === '**') {
      reStr += '.*';
      i += 2;
    } else if (norm[i] === '*') {
      reStr += '[^/]*';
      i++;
    } else if (norm[i] === '?') {
      reStr += '[^/]';
      i++;
    } else if (['.', '+', '(', ')', '[', ']', '{', '}', '^', '$', '|'].includes(norm[i])) {
      reStr += '\\' + norm[i];
      i++;
    } else {
      reStr += norm[i];
      i++;
    }
  }
  reStr += '$';
  return new RegExp(reStr);
}

function isTestFile(filePath, patterns) {
  if (!filePath || typeof filePath !== 'string') return false;
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const pats = (Array.isArray(patterns) && patterns.length > 0)
    ? patterns
    : DEFAULT_TEST_PATTERNS;
  return pats.some(pat => globToRegex(pat).test(norm));
}

function resolveThroughSymlinks(absPath) {
  const resolved = path.resolve(absPath);
  let current = resolved;
  const remainder = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    remainder.unshift(path.basename(current));
    current = parent;
  }
  let realCurrent = current;
  try {
    realCurrent = fs.realpathSync(current);
  } catch (e) {}
  return remainder.length > 0 ? path.join(realCurrent, ...remainder) : realCurrent;
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function isGitTracked(root, rel) {
  try {
    const r = spawnSync('git', ['ls-files', '--error-unmatch', rel], { cwd: root, encoding: 'utf8', stdio: 'ignore' });
    return r.status === 0;
  } catch (e) {
    return false;
  }
}

/**
 * Validates task evidence against canonical SDW task evidence schema (Spec 015).
 * 
 * @param {object} evidence - Parsed evidence JSON object
 * @param {object} options - Validation context:
 *   - expectedTaskId {string}: Expected DAG task ID
 *   - specAcs {string[]|object[]}: Known AC IDs from specification
 *   - assignedAcIds {string[]}: AC IDs the evidence may claim (the dispatched task's assigned ACs, plus any the caller allows); evidence outside this set is rejected (spec 00097 AC22)
 *   - projectRoot {string}: Root directory of project
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateEvidence(evidence, options = {}) {
  const errors = [];

  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return { valid: false, errors: ['Evidence must be a JSON object.'] };
  }

  const { expectedTaskId, specAcs, assignedAcIds, projectRoot, allowEmptyFilesChanged, taskRole, testPatterns, sandboxRoot, fenceRoot } = options;
  const root = projectRoot ? path.resolve(projectRoot) : process.cwd();
  const fenceResolved = (fenceRoot || sandboxRoot) ? path.resolve(String(fenceRoot || sandboxRoot)) : null;
  const fenceReal = fenceResolved ? resolveThroughSymlinks(fenceResolved) : null;

  // 1. taskId
  if (!evidence.taskId || typeof evidence.taskId !== 'string') {
    errors.push('Missing or invalid "taskId": must be a non-empty string.');
  } else if (expectedTaskId && evidence.taskId !== expectedTaskId) {
    errors.push(`"taskId" mismatch: expected "${expectedTaskId}", got "${evidence.taskId}".`);
  }

  // 2. acIds
  const validAcIds = new Set();
  if (Array.isArray(specAcs)) {
    for (const a of specAcs) {
      if (typeof a === 'string') {
        validAcIds.add(a.trim());
      } else if (a && typeof a.id === 'string') {
        validAcIds.add(a.id.trim());
      }
    }
  }

  // Empty array is an explicit empty fence; only undefined legacy callers skip it.
  const assignedSet = Array.isArray(assignedAcIds)
    ? new Set(assignedAcIds.map((a) => String(a).trim()))
    : null;

  if (!Array.isArray(evidence.acIds) || evidence.acIds.length === 0) {
    errors.push('"acIds" must be a non-empty array of acceptance criterion identifiers.');
  } else {
    for (const acId of evidence.acIds) {
      if (typeof acId !== 'string' || acId.trim().length === 0) {
        errors.push(`Invalid AC ID in "acIds": must be a non-empty string.`);
      } else if (validAcIds.size > 0 && !validAcIds.has(acId.trim())) {
        errors.push(`Unknown acceptance criterion "${acId}": not found in specification.`);
      } else if (assignedSet && !assignedSet.has(acId.trim())) {
        errors.push(`Acceptance criterion "${acId}" is outside the dispatched task's assigned criteria.`);
      }
    }
  }

  // 3. filesChanged (a second-pass refinement may honestly change nothing;
  // spec 00123: a non-refine task may also finish with filesChanged: [] when
  // it explicitly claims noChange with a non-empty noChangeReason and a
  // passing named verifying test; fail closed on a missing or null status:
  // only an explicit "success" status may claim no change. A failed test beside
  // the passing one is a contradiction, so the claim fails closed too)
  const isNoChangeClaim = evidence.noChange === true;
  const noChangeReasonValid = typeof evidence.noChangeReason === 'string' && evidence.noChangeReason.trim().length > 0;
  const namedTests = Array.isArray(evidence.tests) ? evidence.tests : [];
  const hasFailedNamedTest = namedTests.some((t) => t && typeof t === 'object' && t.status === 'failed');
  const hasPassingNamedTest = !hasFailedNamedTest && namedTests.some((t) => (
    t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim().length > 0 && t.status === 'passed'
  ));
  const noChangeStatusOk = String(evidence.status || '').trim().toLowerCase() === 'success';
  if (isNoChangeClaim) {
    if (!noChangeReasonValid) {
      errors.push('"noChangeReason" must be a non-empty string when "noChange" is true: state why the criteria were already satisfied.');
    }
    if (hasFailedNamedTest) {
      errors.push('"tests" must not record a failed test for a "noChange" completion: a failed verification contradicts the claim.');
    } else if (!hasPassingNamedTest) {
      errors.push('"tests" must name at least one passing verifying test for a "noChange" completion.');
    }
    if (!noChangeStatusOk) {
      errors.push('"status" must be "success" for a "noChange" completion.');
    }
  }
  const noChangeEligible = isNoChangeClaim && noChangeReasonValid && hasPassingNamedTest && noChangeStatusOk;
  const effectiveAllowEmptyFilesChanged = Boolean(allowEmptyFilesChanged) || noChangeEligible;
  if (!Array.isArray(evidence.filesChanged) || (evidence.filesChanged.length === 0 && !effectiveAllowEmptyFilesChanged)) {
    errors.push(effectiveAllowEmptyFilesChanged
      ? '"filesChanged" must be an array of project-relative file paths.'
      : '"filesChanged" must be a non-empty array of project-relative file paths.');
  } else {
    for (const relPath of evidence.filesChanged) {
      if (typeof relPath !== 'string' || relPath.trim().length === 0) {
        errors.push(`Invalid file path in "filesChanged": must be a non-empty string.`);
        continue;
      }

      const normalized = normalizePath(relPath.trim());

      // Absolute path check (POSIX leading / or Windows C:/)
      if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized) || normalized.startsWith('/')) {
        errors.push(`File path "${relPath}" must be relative to the project root, not absolute.`);
        continue;
      }

      // Traversal check
      const segments = normalized.split('/');
      if (segments.includes('..')) {
        errors.push(`File path "${relPath}" must not contain path traversal ("..").`);
        continue;
      }

      // .git directory check
      if (segments[0] === '.git') {
        errors.push(`File path "${relPath}" cannot reference files inside ".git/".`);
        continue;
      }

      // Existence check on disk
      const absPath = path.resolve(root, normalized);
      // Ensure resolved path is strictly inside project root
      const relativeToRoot = path.relative(root, absPath);
      if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
        errors.push(`File path "${relPath}" resolves outside of project root.`);
        continue;
      }

      if (fenceResolved) {
        const realAbs = resolveThroughSymlinks(absPath);
        let junctionEscape = false;
        if (segments[0] === 'node_modules') {
          try {
            junctionEscape = fs.lstatSync(path.join(fenceResolved, 'node_modules')).isSymbolicLink();
          } catch (e) {}
        }
        if (junctionEscape || !isInsideRoot(fenceReal, realAbs)) {
          errors.push(`Sandbox fence escape: file path "${relPath}" resolves outside the clone fence "${normalizePath(fenceResolved)}" (resolved: "${normalizePath(realAbs)}").`);
          continue;
        }
      }

      if (!fs.existsSync(absPath) && !isGitTracked(root, normalized)) {
        errors.push(`File "${relPath}" listed in "filesChanged" does not exist on disk.`);
      }

      if (taskRole === 'implementation' && isTestFile(normalized, testPatterns)) {
        errors.push(`Rejecting task: implementation worker modified test file ${normalized}`);
      }
      if (taskRole === 'test_author' && !isTestFile(normalized, testPatterns)) {
        errors.push(`Rejecting task: test author worker modified production file ${normalized}`);
      }
    }
  }

  // 4. tests (optional, can be empty array for non-testable tasks per AC16)
  if ('tests' in evidence && evidence.tests !== undefined && evidence.tests !== null) {
    if (!Array.isArray(evidence.tests)) {
      errors.push('"tests" must be an array when provided.');
    } else {
      const allowedStatuses = ['passed', 'failed', 'skipped'];
      evidence.tests.forEach((t, idx) => {
        if (!t || typeof t !== 'object' || Array.isArray(t)) {
          errors.push(`Test entry at index ${idx} must be an object.`);
          return;
        }
        if (!t.name || typeof t.name !== 'string' || t.name.trim().length === 0) {
          errors.push(`Test entry at index ${idx} must contain a non-empty "name".`);
        }
        if (!t.status || typeof t.status !== 'string' || !allowedStatuses.includes(t.status)) {
          errors.push(`Test entry at index ${idx} has invalid status "${t.status}": must be one of ${allowedStatuses.join(', ')}.`);
        }
        if ('command' in t && t.command !== null && typeof t.command !== 'string') {
          errors.push(`Test entry at index ${idx} "command" must be a string if provided.`);
        }
      });
    }
  }

  // 5. summary
  if (!evidence.summary || typeof evidence.summary !== 'string' || evidence.summary.trim().length === 0) {
    errors.push('"summary" must be a non-empty string.');
  }

  return {
    valid: errors.length === 0,
    errors,
    data: errors.length === 0 ? evidence : null
  };
}

/**
 * Reads and validates a task evidence JSON file from disk.
 * 
 * @param {string} evidenceFilePath - Path to evidence JSON file
 * @param {object} options - Validation options
 * @returns {{ valid: boolean, errors: string[], data: object|null }}
 */
function validateEvidenceFile(evidenceFilePath, options = {}) {
  const root = options.projectRoot ? path.resolve(options.projectRoot) : process.cwd();
  const absPath = path.isAbsolute(evidenceFilePath) ? evidenceFilePath : path.resolve(root, evidenceFilePath);

  if (!fs.existsSync(absPath)) {
    return {
      valid: false,
      errors: [`Evidence file does not exist: "${normalizePath(evidenceFilePath)}".`],
      data: null
    };
  }

  let parsed = null;
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      valid: false,
      errors: [`Failed to parse evidence JSON file: ${err.message}.`],
      data: null
    };
  }

  const result = validateEvidence(parsed, options);
  return {
    valid: result.valid,
    errors: result.errors,
    data: parsed
  };
}

module.exports = {
  DEFAULT_TEST_PATTERNS,
  globToRegex,
  isTestFile,
  validateEvidence,
  validateEvidenceFile
};
