'use strict';

const { splitCanonical, REWRITE_INSTRUCTION } = require('../../sdw-spec/scripts/validate_spec.cjs');

// Spec 00166 canonical format: the human area is the content between the H1
// title and the exact `## Implementation Plan` heading, and the agent area is
// the content after that heading. The canonical parser is the single format
// authority; the retired Part 1 / Part 2 headings are never recognized.
const CANONICAL_FORMAT_CODES = new Set([
  'title-missing',
  'title-not-first',
  'title-mismatch',
  'plan-missing',
  'area-legacy-heading',
  'area-malformed'
]);
const EARS_AC_RE = /^- AC\d+:\s*(?:The\s+.+\s+shall|When\s+.+,\s*the\s+.+\s+shall|While\s+.+,\s*the\s+.+\s+shall|Where\s+.+,\s*the\s+.+\s+shall|If\s+.+,\s*then\s+the\s+.+\s+shall)/im;

function formatFindingsOfSplit(split) {
  return (split.findings || []).filter((finding) => CANONICAL_FORMAT_CODES.has(finding.code));
}

function canonicalFormatFindings(content) {
  return formatFindingsOfSplit(splitCanonical(String(content || '')));
}

function canonicalFormatError(content) {
  const findings = canonicalFormatFindings(content);
  if (findings.length === 0) return null;
  const codes = [...new Set(findings.map((finding) => finding.code))].join(', ');
  return `Specification is not in the canonical format (${codes}): ${REWRITE_INSTRUCTION} before running sdw-run.`;
}

function canonicalAreas(content) {
  const split = splitCanonical(content);
  if (formatFindingsOfSplit(split).length > 0) return null;
  if (!split.h1 || split.planOffset < 0 || split.planCount !== 1) return null;
  if (split.legacyHeadings.length > 0 || split.malformedHeadings.length > 0) return null;
  return { area1: split.humanBody, area2: split.planBody };
}

function dualLayerArea2(content) {
  const areas = canonicalAreas(content);
  return areas ? areas.area2 : null;
}

function isAgentReadySpec(content) {
  const text = String(content || '');
  const hasYamlFm = /^---\s*\n[\s\S]*?\n---\s*\n?/.test(text);
  const areas = canonicalAreas(text);
  if (!areas) return false;
  return hasYamlFm && EARS_AC_RE.test(areas.area2);
}

function deriveAgentSpec(humanSpecContent, options) {
  if (isAgentReadySpec(humanSpecContent)) {
    return {
      derivationNeeded: false,
      reason: 'Spec is already formatted with canonical areas and EARS acceptance criteria in the Implementation Plan.',
      specContent: humanSpecContent
    };
  }
  throw new Error(`Specification is not in the canonical format: ${REWRITE_INSTRUCTION} before running sdw-run.`);
}

module.exports = {
  isAgentReadySpec,
  canonicalFormatFindings,
  canonicalFormatError,
  deriveAgentSpec
};
