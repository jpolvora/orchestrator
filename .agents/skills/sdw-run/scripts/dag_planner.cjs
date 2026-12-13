'use strict';

const fs = require('fs');
const path = require('path');
const specGrilling = require('./spec_grilling.cjs');
const { isTestFile, DEFAULT_TEST_PATTERNS } = require('./evidence_validator.cjs');

// A plan that resolves no target file promises nothing, so it is refused and
// the author is told the declaration the specification must add.
const NO_TARGET_FILES_DECLARATION = 'name the implementation files in backticks, or declare the files this work creates under a `New files` note';

// The only remaining fallback: a known real-file bucket, named by the skill it
// describes. A bucket file the repository lacks refuses the plan instead of
// dispatching a slice that cannot exist.
const FALLBACK_RULES = [
  {
    rule: 'run',
    matches: (slug) => slug.includes('sdw-run') || slug.includes('implement'),
    files: [
      'skills/sdw-run/scripts/sdw_run.cjs',
      'skills/sdw-run/scripts/state_manager.cjs',
      'skills/sdw-run/scripts/spec_derivation.cjs',
      'skills/sdw-run/scripts/spec_grilling.cjs',
      'skills/sdw-run/scripts/dag_planner.cjs',
      'skills/sdw-run/scripts/score_evaluator.cjs',
      'skills/sdw-code-review/scripts/sdw_code_review.cjs'
    ]
  },
  {
    rule: 'config',
    matches: (slug) => slug.includes('sdw-config'),
    files: ['skills/sdw-config/scripts/sdw_config.cjs']
  },
  {
    rule: 'router',
    matches: (slug) => slug.includes('sdw-router'),
    files: [
      'skills/sdw-router/SKILL.md',
      'skills/sdw-router/references/routing_table.md',
      'skills/sdw-router/references/consumer_agents_setup.md',
      'skills/sdw-router/scripts/sdw_router.cjs'
    ]
  },
  {
    rule: 'spec',
    matches: (slug) => slug.includes('sdw-spec'),
    files: [
      'skills/sdw-spec/SKILL.md',
      'skills/sdw-spec/scripts/sdw_spec.cjs',
      'skills/sdw-spec/scripts/validate_spec.cjs',
      'skills/sdw-spec/scripts/spec_index.cjs',
      'skills/sdw-spec/scripts/spec_creator.cjs',
      'skills/sdw-spec/scripts/scm_provider_contract.cjs',
      'skills/sdw-spec/scripts/spec_sync.cjs',
      'skills/sdw-spec/references/spec_standard.md',
      'skills/sdw-spec/references/scm_contract.md'
    ]
  }
];

/** Resolves the fallback bucket for a slug, or null when no bucket matches. */
function inferFallbackTargetFiles(slug) {
  const value = String(slug || '');
  const bucket = FALLBACK_RULES.find((candidate) => candidate.matches(value));
  if (!bucket) return null;
  return { rule: bucket.rule, targetFiles: bucket.files.slice() };
}

/** Files from the resolved fallback bucket that the target repository lacks. */
function findMissingFallbackFiles(fallback, targetRoot) {
  return fallback.targetFiles.filter((file) => !fs.existsSync(path.join(targetRoot, file)));
}

/**
 * The declared new files reach the plan through the Step 2 blueprint; a caller
 * that already resolved them passes them directly, and a caller that passes
 * neither gets the specification's own declaration.
 */
function readDeclaredNewFiles(opts, specContent) {
  if (opts.blueprint && Array.isArray(opts.blueprint.declaredNewFiles)) {
    return opts.blueprint.declaredNewFiles.slice();
  }
  if (Array.isArray(opts.declaredNewFiles)) return opts.declaredNewFiles.slice();
  return specGrilling.extractDeclaredNewFiles(specContent);
}

/**
 * Files an acceptance criterion names outright: slash paths named inside a
 * criterion, plus root-level documentation files named by one. Slash paths
 * elsewhere in the specification (Evidence, examples, fenced blocks) never
 * seed this union. Root docs such as `AGENTS.md` carry no directory prefix,
 * so the path extractor misses them; a doc file is planned only when a
 * criterion names it, never invented. A candidate whose governing clause
 * prohibits the edit ("shall not modify `src/legacy.js`", "shall not
 * duplicate it in `AGENTS.md`") names the file to leave alone.
 */
function extractSpecNamedTargetFiles(specContent, targetRoot) {
  const text = String(specContent || '');
  const files = new Set();
  for (const ac of parseAcceptanceCriteria(text)) {
    for (const match of ac.text.matchAll(/`([^`\n]+)`/g)) {
      if (isProhibitedByClause(ac.text, match.index, match.index + match[0].length)) continue;
      for (const candidate of specGrilling.extractTargetFiles(match[0])) files.add(candidate);
      for (const token of match[1].trim().split(/\s+/)) {
        const candidate = token.replace(/^[("'`\[]+/, '').replace(/[)"'`\],.;:]+$/, '');
        // A bare `.md` name is ambiguous: it names a root doc only when that doc
        // exists and the clause mandates updating it.
        if (/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/i.test(candidate)
          && fs.existsSync(path.join(targetRoot, candidate))) files.add(candidate);
      }
    }
  }
  return [...files];
}

/**
 * True when the clause governing the token negates the edit, before or after it.
 * Commas do not open a clause, so a negated list ("shall not update `AGENTS.md`,
 * `README.md`") governs every item; semicolons, sentence periods, and coordinating
 * modal clauses ("and shall update ...", also ", and shall ...") reset it. A
 * comma or fronted file ("and `README.md` shall ...") opens a new clause only
 * when the clause so far already carries a modal, otherwise it continues the
 * current one (a fronted list's shared predicate, "`README.md`, shall not ..."
 * after a fronted subject).
 */
function isProhibitedByClause(text, tokenIndex, tokenEnd) {
  const modal = /\b(?:shall|must|will|should)\b/i;
  const boundaries = [0];
  for (const match of text.matchAll(/;/g)) boundaries.push(match.index + 1);
  // Requiring trailing whitespace keeps the dot in a `README.md` token from
  // opening a clause.
  for (const match of text.matchAll(/\.\s+/g)) boundaries.push(match.index + match[0].length);
  for (const match of text.matchAll(/\b(?:and|but)\s*,?\s+(?:the\s+system\s+)?(?:shall|must|will|should)\b/gi)) {
    boundaries.push(match.index);
  }
  const priorModal = (index) => {
    const prior = Math.max(...boundaries.filter((boundary) => boundary <= index));
    return modal.test(text.slice(prior, index));
  };
  for (const match of text.matchAll(/,\s+(?:the\s+system\s+)?(?:shall|must|will|should)\b/gi)) {
    if (priorModal(match.index)) boundaries.push(match.index);
  }
  for (const match of text.matchAll(/\b(?:and|but)\s*,?\s+`[^`\n]+`\s+(?:the\s+system\s+)?(?:shall|must|will|should)\b/gi)) {
    if (priorModal(match.index)) boundaries.push(match.index);
  }
  boundaries.sort((a, b) => a - b);
  let start = 0;
  let end = text.length;
  for (const boundary of boundaries) {
    if (boundary <= tokenIndex) start = boundary;
    else { end = boundary; break; }
  }

  const before = text.slice(start, tokenIndex);
  // Only a directly negated modal prohibits the token. A bare negation
  // negating another phrase ("shall, without exposing secrets, update
  // `README.md`") leaves the token's own edit mandated.
  if (/\b(?:shall|must|will|should)\s+(?:not|never)\b/i.test(before)) return true;
  if (tokenEnd === undefined) return false;

  // A fronted subject ("`README.md` shall not be updated") carries its negation
  // after the token, so inspect the rest of its clause.
  const after = text.slice(tokenEnd, end);
  if (/^\s*,?\s*(?:the\s+system\s+)?(?:shall|must|will|should)\s+(?:not|never)\b/i.test(after)) return true;
  // Without a modal before the token it is a fronted subject, so a later
  // "not be" negates it; an object token is already governed by its own modal.
  return !modal.test(before) && /\b(?:not|never)\s+be\b/i.test(after);
}

function parseAcceptanceCriteria(specContent) {
  const matches = [...specContent.matchAll(/^- (AC\d+):\s*(.+)$/gm)];
  return matches.map(m => ({
    id: m[1],
    text: m[2].trim()
  }));
}

function analyzeComplexity(specContent) {
  const acs = parseAcceptanceCriteria(specContent);
  const touchpoints = [];

  if (/cli|command|subcommand|flags/i.test(specContent)) touchpoints.push('cli');
  if (/state|persistence|json|database|store/i.test(specContent)) touchpoints.push('state');
  if (/git|commit|review|diff/i.test(specContent)) touchpoints.push('vcs');
  if (/pr|pull request|comments/i.test(specContent)) touchpoints.push('pr');
  if (/ui|view|frontend|component/i.test(specContent)) touchpoints.push('ui');

  // Three-tier classifier (spec 00097 AC1-AC6): four or fewer criteria are
  // low, five to ten are standard, and more than ten are complex. The
  // touchpoint escalation needs seven or more criteria at three or more
  // touchpoints, so a six-criterion multi-touchpoint spec stays standard.
  const isComplex = acs.length > 10 || (acs.length >= 7 && touchpoints.length >= 3);
  return {
    acCount: acs.length,
    touchpoints,
    level: isComplex ? 'complex' : (acs.length >= 5 ? 'standard' : 'low'),
    isComplex
  };
}

function generateDagPlan(specContent, options) {
  const opts = options || {};
  const targetRoot = path.resolve(opts.targetRoot || '.');
  const complexity = analyzeComplexity(specContent);
  const acs = parseAcceptanceCriteria(specContent);
  const slugMatch = specContent ? specContent.match(/slug:\s*([^\r\n]+)/) : null;
  const slug = opts.slug || (slugMatch ? slugMatch[1].trim() : 'task');

  const tasks = [];

  // Ingest technical blueprint from Step 2 (AC3)
  let defaultTargetFiles = [];
  let architecturalApproach = null;
  let testPlan = null;
  const declaredNewFiles = readDeclaredNewFiles(opts, specContent);

  if (opts.blueprint && Array.isArray(opts.blueprint.targetFiles) && opts.blueprint.targetFiles.length > 0) {
    defaultTargetFiles = opts.blueprint.targetFiles.slice();
    architecturalApproach = opts.blueprint.architecturalApproach;
    testPlan = opts.blueprint.testPlan;
  } else if (Array.isArray(opts.targetFiles) && opts.targetFiles.length > 0) {
    defaultTargetFiles = opts.targetFiles.slice();
  } else {
    // Missing blueprint or pathless specification: fall back to the paths the
    // specification names, then to a known real-file bucket used only when every
    // file it names exists. A missing bucket file refuses the plan instead of
    // planning it.
    console.warn('[Step 3: DAG Generation] Warning: Step 2 refinement blueprint missing or has no targetFiles; falling back to heuristic file inference.');
    const fallback = inferFallbackTargetFiles(slug);
    if (fallback) {
      const missingFiles = findMissingFallbackFiles(fallback, targetRoot);
      if (missingFiles.length > 0) {
        return {
          refused: true,
          reason: 'missing-target-file',
          fallbackRule: fallback.rule,
          missingFiles,
          specSlug: slug,
          complexity,
          totalTasks: 0,
          tasks: []
        };
      }
      defaultTargetFiles = fallback.targetFiles.slice();
    } else {
      // The specification's own named paths (or the files it declares new) are
      // still its promise, so a path-naming specification is planned instead of
      // being refused as pathless.
      const namedFiles = specGrilling.extractTargetFiles(specContent || '');
      defaultTargetFiles = [...new Set([...namedFiles, ...declaredNewFiles])];
    }
  }

  // Heuristic, blueprint, and fallback-bucket targets union with the files
  // the specification itself names, so an explicitly named production file or
  // a documentation file a doc AC requires is never omitted from the fence.
  const specNamedFiles = extractSpecNamedTargetFiles(specContent || '', targetRoot);
  if (specNamedFiles.length > 0) {
    defaultTargetFiles = [...new Set([...defaultTargetFiles, ...specNamedFiles])];
  }

  // A specification that names no path and declares no new file plans no file
  // fence: the warning is recorded and the slice stays runnable, but no path is
  // ever synthesized from the slug.
  if (defaultTargetFiles.length === 0) {
    console.warn('[Step 3: DAG Generation] Warning: the specification names no target file and declares no new file; the plan carries no file fence.');
  }

  const hasTestingConfig = (opts.enableTestingFeatures !== undefined) ||
    (opts.config && opts.config.enableTestingFeatures !== undefined);

  const enableTestingFeatures = hasTestingConfig
    ? (opts.enableTestingFeatures !== undefined
      ? Boolean(opts.enableTestingFeatures)
      : Boolean(opts.config.enableTestingFeatures))
    : true;

  if (!enableTestingFeatures) {
    if (!opts.quiet) {
      console.log('[Step 3: DAG Generation] Testing features disabled (enableTestingFeatures: false); skipping test task generation.');
    }
  }

  const rawSegregate = opts.segregateTests !== undefined
    ? Boolean(opts.segregateTests)
    : (opts.config && opts.config.implementation && opts.config.implementation.segregateTests !== undefined
      ? Boolean(opts.config.implementation.segregateTests)
      : true);

  const segregateTests = enableTestingFeatures && rawSegregate;

  const testPatterns = (Array.isArray(opts.testPatterns) && opts.testPatterns.length > 0)
    ? opts.testPatterns
    : ((opts.config && opts.config.implementation && Array.isArray(opts.config.implementation.testPatterns))
      ? opts.config.implementation.testPatterns
      : DEFAULT_TEST_PATTERNS);

  if (!enableTestingFeatures && defaultTargetFiles && defaultTargetFiles.length > 0) {
    defaultTargetFiles = defaultTargetFiles.filter(f => !isTestFile(f, testPatterns));
  }

  const testTargetFiles = defaultTargetFiles.filter(f => isTestFile(f, testPatterns));
  const prodTargetFiles = defaultTargetFiles.filter(f => !isTestFile(f, testPatterns));

  // Complexity-gated decomposition (spec 00097 AC7-AC13): low emits one
  // execution unit, standard two foundation-plus-integration units, and
  // complex between three and five units chunked by at most five criteria
  // and three production files. A decomposition needing more than five
  // units is refused instead of merging criteria into coarse tasks.
  const units = [];
  if (complexity.level === 'complex') {
    const acUnitCount = Math.ceil(acs.length / 5);
    const fileUnitCount = Math.ceil(prodTargetFiles.length / 3);
    const unitCount = Math.max(3, acUnitCount, fileUnitCount);
    if (unitCount > 5) {
      const partitionFiles = prodTargetFiles.length > 0 ? prodTargetFiles : defaultTargetFiles;
      const acSplit = Math.ceil(acs.length / 2);
      const fileSplit = Math.ceil(partitionFiles.length / 2);
      const splitProposal = [
        { slug: `${slug}-a`, acIds: acs.slice(0, acSplit).map(a => a.id), targetFiles: partitionFiles.slice(0, fileSplit) },
        { slug: `${slug}-b`, acIds: acs.slice(acSplit).map(a => a.id), targetFiles: partitionFiles.slice(fileSplit) }
      ];
      return {
        refused: true,
        reason: 'cap-exceeded',
        error: `split-required tasks-needed=${unitCount} cap=5: decomposition exceeds the cap of five execution units; split the specification`,
        declaration: 'split the specification into focused specifications within the five-unit cap',
        specSlug: slug,
        complexity,
        tasksNeeded: unitCount,
        cap: 5,
        splitProposal,
        totalTasks: 0,
        tasks: []
      };
    }
    const acChunks = [];
    if (unitCount === acUnitCount) {
      for (let i = 0; i < acs.length; i += 5) acChunks.push(acs.slice(i, i + 5));
    } else {
      let offset = 0;
      for (let u = 0; u < unitCount; u += 1) {
        const take = Math.ceil((acs.length - offset) / (unitCount - u));
        acChunks.push(acs.slice(offset, offset + take));
        offset += take;
      }
    }
    let fileOffset = 0;
    for (let u = 0; u < unitCount; u += 1) {
      const remaining = prodTargetFiles.slice(fileOffset);
      const take = remaining.length === 0 ? 0 : Math.min(3, Math.max(1, remaining.length - (unitCount - u - 1)));
      units.push({ acs: acChunks[u] || [], prodFiles: remaining.slice(0, take) });
      fileOffset += take;
    }
  } else if (complexity.level === 'standard') {
    const split = Math.ceil(acs.length / 2);
    units.push({ acs: acs.slice(0, split), prodFiles: prodTargetFiles });
    units.push({ acs: acs.slice(split), prodFiles: prodTargetFiles });
  } else {
    units.push({ acs, prodFiles: prodTargetFiles });
  }

  const acLines = (list) => list.map(a => `- ${a.id}: ${a.text}`).join('\n');
  const withBlueprint = (prompt) => {
    if (architecturalApproach) prompt += `\n\nArchitectural Approach:\n${architecturalApproach}`;
    if (testPlan) prompt += `\n\nTest Plan:\n${testPlan}`;
    return prompt;
  };
  const unitLabel = (index) => {
    if (index === 0) return 'Core Logic & Foundation';
    if (index === 1) return 'Workflows & Integration';
    return `Task ${index + 1}`;
  };

  let previousTaskId = null;
  units.forEach((unit, index) => {
    const n = index + 1;
    const unitAcIds = unit.acs.map(a => a.id);
    if (segregateTests) {
      const testId = `task-${n}-test`;
      const implId = `task-${n}-impl`;
      const testPrompt = units.length === 1
        ? `You are authoring tests for the feature "${slug}". Write failing tests strictly asserting assigned acceptance criteria without modifying production code:\n${acLines(unit.acs)}`
        : `You are authoring tests for Task ${n} of "${slug}". Write failing tests strictly asserting assigned acceptance criteria without modifying production code:\n${acLines(unit.acs)}`;
      tasks.push({
        id: testId,
        role: 'test_author',
        title: units.length === 1 ? `Author Tests for ${slug}` : `${slug} — Test Authoring (${unitLabel(index)})`,
        description: 'Write failing tests strictly asserting assigned acceptance criteria without modifying production code.',
        coveredAcs: unitAcIds,
        level: index,
        parallelizable: false,
        dependencies: previousTaskId ? [previousTaskId] : [],
        status: 'pending',
        targetFiles: testTargetFiles,
        testPatterns,
        architecturalApproach: architecturalApproach || undefined,
        testPlan: testPlan || undefined,
        contextPrompt: withBlueprint(testPrompt)
      });

      const implPrompt = units.length === 1
        ? `You are implementing the feature "${slug}". Satisfy the existing test suite for the following acceptance criteria without modifying test files:\n${acLines(unit.acs)}`
        : `You are implementing Task ${n} for "${slug}". Satisfy the existing test suite without modifying test files. Focus strictly on:\n${acLines(unit.acs)}`;
      tasks.push({
        id: implId,
        role: 'implementation',
        title: units.length === 1 ? `Implement ${slug}` : `${slug} — ${unitLabel(index)}`,
        description: 'Execute implementation to satisfy the test suite for assigned acceptance criteria without modifying test files.',
        coveredAcs: unitAcIds,
        level: index,
        parallelizable: false,
        dependencies: [testId],
        status: 'pending',
        targetFiles: unit.prodFiles,
        testPatterns,
        architecturalApproach: architecturalApproach || undefined,
        testPlan: testPlan || undefined,
        contextPrompt: withBlueprint(implPrompt)
      });
      previousTaskId = implId;
    } else {
      const id = `task-${n}`;
      const prompt = units.length === 1
        ? `You are implementing the feature "${slug}". Focus strictly on the following acceptance criteria:\n${acLines(unit.acs)}`
        : `You are implementing Task ${n} for "${slug}". Focus strictly on:\n${acLines(unit.acs)}`;
      tasks.push({
        id,
        title: units.length === 1 ? `Implement ${slug}` : `${slug} — ${unitLabel(index)}`,
        description: 'Execute implementation for assigned acceptance criteria in an isolated unit.',
        coveredAcs: unitAcIds,
        level: index,
        parallelizable: false,
        dependencies: previousTaskId ? [previousTaskId] : [],
        status: 'pending',
        targetFiles: complexity.level === 'complex' ? unit.prodFiles : defaultTargetFiles,
        architecturalApproach: architecturalApproach || undefined,
        testPlan: testPlan || undefined,
        contextPrompt: withBlueprint(prompt)
      });
      previousTaskId = id;
    }
  });

  // File disjointness across unit pairs (spec 00097 AC15): standard units
  // share the production files, complex units slice them disjointly.
  // Execution stays sequential (AC16/AC17): parallelizable is recorded as
  // false for every chained unit, never used to admit concurrent dispatch.
  const disjointPairs = [];
  const overlappingPairs = [];
  // Pair entries name real task ids (the unit's implementation task), never
  // synthesized unit ids that segregated plans do not carry as tasks.
  const unitRepresentativeIds = units.map((_, index) => {
    const impl = tasks.find((t) => t.level === index && t.role !== 'test_author');
    const anyTask = impl || tasks.find((t) => t.level === index);
    return anyTask ? anyTask.id : `task-${index + 1}`;
  });
  units.forEach((unit, i) => {
    units.slice(i + 1).forEach((other, offset) => {
      const pair = [unitRepresentativeIds[i], unitRepresentativeIds[i + 1 + offset]];
      const shared = unit.prodFiles.filter((file) => other.prodFiles.includes(file));
      (shared.length > 0 ? overlappingPairs : disjointPairs).push(pair);
    });
  });
  const fileDisjointness = {
    disjoint: overlappingPairs.length === 0,
    disjointPairs,
    overlappingPairs
  };
  // Task-level record (CR-005): segregated test-author tasks share the
  // test files, so the unit production record above does not cover them.
  const taskDisjointPairs = [];
  const taskOverlappingPairs = [];
  tasks.forEach((task, i) => {
    tasks.slice(i + 1).forEach((other) => {
      const shared = (task.targetFiles || []).filter((file) => (other.targetFiles || []).includes(file));
      (shared.length > 0 ? taskOverlappingPairs : taskDisjointPairs).push([task.id, other.id]);
    });
  });
  const taskFileDisjointness = {
    disjoint: taskOverlappingPairs.length === 0,
    disjointPairs: taskDisjointPairs,
    overlappingPairs: taskOverlappingPairs
  };

  return {
    complexity,
    execMode: 'sequential',
    taskCount: units.length,
    totalTasks: tasks.length,
    levels: units.map((_, index) => tasks.filter((task) => task.level === index).map((task) => task.id)),
    fileDisjointness,
    taskFileDisjointness,
    tasks
  };
}

module.exports = {
  NO_TARGET_FILES_DECLARATION,
  FALLBACK_RULES,
  inferFallbackTargetFiles,
  findMissingFallbackFiles,
  readDeclaredNewFiles,
  parseAcceptanceCriteria,
  analyzeComplexity,
  generateDagPlan
};
