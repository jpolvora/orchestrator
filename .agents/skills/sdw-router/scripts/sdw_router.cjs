#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, execFileSync } = require('child_process');

/**
 * Finds the project root by locating .git, .sdw, or package.json, or skills directory.
 */
function findProjectRoot(startDir) {
  let curr = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(curr, '.sdw')) ||
        fs.existsSync(path.join(curr, '.git')) ||
        fs.existsSync(path.join(curr, 'skills')) ||
        fs.existsSync(path.join(curr, 'package.json'))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return path.resolve(startDir || process.cwd());
}

/**
 * Reads the product version from the repository package.json.
 * Skills never store their own version; the LLM renders this value as v<version>.
 */
function readProductVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg && pkg.name === 'spec-driven-workflow' && typeof pkg.version === 'string') {
      return pkg.version;
    }
  } catch (e) {
    // No readable package.json at this root; the version stays empty.
  }
  return '';
}

/**
 * Parses simple YAML frontmatter from a markdown file without external dependencies.
 */
function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const yamlBlock = match[1];
  const result = {};

  const lines = yamlBlock.split(/\r?\n/);
  let currentKey = null;
  let isArray = false;

  for (const line of lines) {
    const keyMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      const val = keyMatch[2].trim();
      if (val === '') {
        result[currentKey] = [];
        isArray = true;
      } else {
        result[currentKey] = val.replace(/^["']|["']$/g, '');
        isArray = false;
      }
    } else if (isArray && currentKey && /^\s*-\s*(.+)$/.test(line)) {
      const itemMatch = line.match(/^\s*-\s*(.+)$/);
      if (itemMatch) {
        result[currentKey].push(itemMatch[1].trim().replace(/^["']|["']$/g, ''));
      }
    }
  }

  return result;
}

/**
 * Scans available skills in canonical (skills/), consumer (.agents/skills/), and global ($HOME/.agents/skills/) directories.
 */
function scanSkills(options) {
  const root = path.resolve((options && options.root) || findProjectRoot());
  const discovered = new Map();
  const productVersion = readProductVersion(root);

  const home = (options && 'homeDir' in options) ? options.homeDir : os.homedir();
  const searchLocations = [
    { dir: path.join(root, 'skills'), type: 'canonical' },
    { dir: path.join(root, '.agents', 'skills'), type: 'consumer' }
  ];
  if (home && (!options || !options.ignoreGlobal)) {
    searchLocations.push({ dir: path.join(home, '.agents', 'skills'), type: 'global' });
  }

  for (const loc of searchLocations) {
    if (fs.existsSync(loc.dir)) {
      try {
        const entries = fs.readdirSync(loc.dir);
        for (const entry of entries) {
          const skillPath = path.join(loc.dir, entry).replace(/\\/g, '/');
          let stat;
          try {
            stat = fs.statSync(skillPath);
          } catch (e) {
            continue;
          }

          if (stat.isDirectory()) {
            const skillMdPath = path.join(skillPath, 'SKILL.md').replace(/\\/g, '/');
            const hasSkillMd = fs.existsSync(skillMdPath);
            let metadata = {};

            if (hasSkillMd) {
              try {
                const content = fs.readFileSync(skillMdPath, 'utf8');
                metadata = parseFrontmatter(content);
              } catch (e) {
                metadata.readError = e.message;
              }
            }

            const skillName = metadata.name || entry;
            // Precedence: canonical > consumer > global
            const existing = discovered.get(skillName);
            const shouldReplace = !existing ||
              (loc.type === 'canonical') ||
              (loc.type === 'consumer' && existing.locationType === 'global');

            if (shouldReplace) {
              discovered.set(skillName, {
                name: skillName,
                dirName: entry,
                path: skillPath,
                skillMdPath,
                hasSkillMd,
                locationType: loc.type,
                version: metadata.version || (loc.type === 'canonical' ? productVersion : ''),
                description: metadata.description || '',
                invocationNames: metadata.invocation_names || [skillName],
                exists: true,
                readable: hasSkillMd && !metadata.readError
              });
            }
          }
        }
      } catch (err) {
        // Directory read error
      }
    }
  }

  return Array.from(discovered.values());
}

/**
 * Routing keyword intent rules and weights
 */
const INTENT_RULES = {
  'sdw-config': {
    primaryKeywords: ['config', 'configuration', 'config.json', 'directory-structure', 'environment verification'],
    secondaryKeywords: ['init', 'check', 'parse', 'setup', 'settings', 'dry-run', 'scaffold'],
    recommendedOption: 'Initialize or verify workspace configuration using sdw-config'
  },
  'sdw-doctor': {
    primaryKeywords: ['sdw-doctor', 'installation health', 'install check', 'workspace health'],
    secondaryKeywords: ['doctor check', 'missing skill', 'skill not found', 'hybrid install', 'global install check', 'broken install', 'npx reinstall', 'check skills'],
    recommendedOption: 'Audit the SDW installation and workspace health using sdw-doctor'
  },
  'sdw-spec': {
    primaryKeywords: ['spec', 'specification', 'index.specs.md', 'prd index', 'ears', 'authoring', 'grill'],
    secondaryKeywords: ['new spec', 'import spec', 'list specs', 'sync specs', 'validate spec', 'archive spec', 'formatting', 'acceptance criteria', 'format spec', 'grill me', 'refine spec', 'spec status', 'awaiting-approval', 'bugfix spec', 'bugfix specification', 'spec to fix'],
    recommendedOption: 'Author, grill, validate, or synchronize specifications using sdw-spec'
  },
  'sdw-run': {
    primaryKeywords: ['orchestrator', 'orchestration', 'implement spec', 'run spec', 'execute spec', 'specification implementation', 'workflow execution'],
    secondaryKeywords: ['workflow', 'implement', 'implementation', 'execute', 'execution', 'resumption', 'resume', 'status', 'dag', 'conformance', 'delivery commit', 'automated review', 'pull request', 'push', '--turbo', 'turbo mode', 'turbo run', 'short path'],
    recommendedOption: 'Orchestrate end-to-end implementation and delivery using sdw-run'
  },
  'sdw-batch': {
    primaryKeywords: ['multiple specs', 'multiple specifications', 'spec queue', 'specification queue', 'all specs', 'implement all specs', 'queue specs', 'run specs in sequence'],
    secondaryKeywords: ['batch', 'multi-spec', 'resume batch', 'batch status', 'sequential delivery', 'specs in sequence'],
    recommendedOption: 'Queue specifications through single sdw-run runs using sdw-batch'
  },
  'sdw-rules': {
    primaryKeywords: ['sdw-rules', 'shared rules', 'engineering principles', 'simplicity first', 'scope enclosure', 'anti-overengineering'],
    secondaryKeywords: ['guideline', 'guidelines', 'yagni', 'surgical diff', 'traps log', 'audit-spec', 'log-trap', 'traps.md'],
    recommendedOption: 'Review behavioral rules, anti-patterns, or log traps using sdw-rules'
  },
  'sdw-security-checks': {
    primaryKeywords: ['security-checks', 'security checks', 'secret leak', 'leak scan', 'credentials check', 'pre-commit security'],
    secondaryKeywords: ['secrets', 'leaks', 'pii', 'credentials', 'api keys', 'securityChecksEnabled', 'allowlist secret', 'scan --staged'],
    recommendedOption: 'Scan workspace or staged diff for secrets, credentials, and leaks using sdw-security-checks'
  },
  'sdw-ship-pr': {
    primaryKeywords: ['ship pr', 'ship-pr', 'create pr', 'open pr', 'submit pr', 'review convergence', 'pr review loop'],
    secondaryKeywords: ['ship', 'deliver pr', 'pre-pr', 'poll pr', 'resolve review', 'resolve thread', 'pull request review', 'converge'],
    recommendedOption: 'Ship pull request, check pre-PR requirements, and run review convergence using sdw-ship-pr'
  },
  'sdw-fixer': {
    primaryKeywords: ['sdw-fixer', 'fixer', 'apply-fix', 'apply fix', 'remediate', 'remediation'],
    secondaryKeywords: ['fix batch', 'fix findings', 'remediation batch', 'defect siblings', 'surgical fix', 'fixing review findings'],
    recommendedOption: 'Apply surgical remediation to review findings using sdw-fixer'
  },
  'sdw-memory': {
    primaryKeywords: ['sdw-memory', 'memory skill', 'traps', 'knowledge base', 'project memory'],
    secondaryKeywords: ['trap', 'gap', 'pattern', 'shareable knowledge', 'record trap', 'query memory', 'consolidate memory', 'classify'],
    recommendedOption: 'Query, record, or consolidate product knowledge using sdw-memory'
  },
  'sdw-code-review': {
    primaryKeywords: ['code-review', 'code review', 'review code', 'sdw-code-review', 'deep review'],
    secondaryKeywords: ['review findings', 'fix review', 'review fix plan', 'run review', 'review working tree', 'blocking findings', 'code review report'],
    recommendedOption: 'Run deep working-tree code review and fix planning using sdw-code-review'
  },
  'sdw-project': {
    primaryKeywords: ['constitution', 'product constitution', 'current-state', 'current state', 'project rollup', 'new project', 'new sdw project', 'project creation', 'sdw-project init'],
    secondaryKeywords: ['update constitution', 'bootstrap constitution', 'constitution check', 'constitution update', 'sdw-project'],
    recommendedOption: 'Init a new project, or update, bootstrap, or check the product constitution using sdw-project'
  }
};

/**
 * Detects whether a specification prompt expresses bugfix intent (Spec 00077 AC5).
 */
function isBugfixSpecPrompt(lower) {
  return (
    /\bbugfix\s+(?:spec|specification)\b/i.test(lower) ||
    /\b(?:spec|specification)\s+(?:for\s+a\s+bugfix|to\s+fix)\b/i.test(lower) ||
    /\b(?:create|draft|author|write|new)\s+(?:a\s+)?(?:[a-z0-9_-]+\s+)?(?:spec|specification)\s+to\s+fix\b/i.test(lower) ||
    /\b(?:create|draft|author|write|new)\s+(?:a\s+)?bugfix\s+(?:spec|specification)\b/i.test(lower) ||
    (/\b(?:fix|fixing)\s+(?:a\s+)?(?:bug|defect|issue|leak|crash|regression|problem)\b/i.test(lower) && /\b(?:spec|specification)\b/i.test(lower))
  );
}

/**
 * Detects whether a prompt asks to create/start a new project (Spec 00148 AC15).
 * Covers phrasings keyword scoring cannot span, such as
 * "Create a new SDW project from the idea of ...".
 */
function isProjectCreationPrompt(lower) {
  return (
    /\bproject\s*-?\s*creation\b/.test(lower) ||
    /\bnew\s+(?:sdw\s+)?project\b/.test(lower) ||
    /\b(?:create|start|begin|scaffold|set up|setup|initialize|initialise|init)\b[^.]{0,60}\b(?:new\s+)?(?:sdw\s+)?project\b/.test(lower)
  );
}

function resolveSkillOptions(skillName, lower) {
  if (skillName === 'sdw-spec') {
    return { type: isBugfixSpecPrompt(lower) ? 'bugfix' : 'feature' };
  }
  if (skillName === 'sdw-project' && (isProjectCreationPrompt(lower) || /\binit\b/.test(lower))) {
    return { subcommand: 'init' };
  }
  return undefined;
}

// Spec 00172 AC4/AC5: while an sdw-run or sdw-batch is active, spec/issue
// authoring with SCM configured and authenticated creates only the remote
// issue. This module is builtin-only, so the run/batch scan and capability
// probe stay here, but issue creation itself is delegated to the single
// shared sdw-spec path (`sdw_spec.cjs issue create`, which calls
// createRemoteIssue() in spec_creator.cjs: scaffold + authoring validator +
// provider.createWorkItem) through a node subprocess, so no second body
// format or scaffold exists in the router. Detection is read-only:
// a missing state directory, an unreadable file, or a terminal record reads
// as inactive. Run terminal statuses follow findOpenRunsForSpec in sdw-run
// (completed/failed); batch in-flight statuses follow sdw-batch manifests.
function normalizeActiveConfig(config) {
  let cfg = (config && typeof config === 'object') ? config : {};
  if (cfg.config && typeof cfg.config === 'object') {
    cfg = { ...cfg.config, ...cfg };
    delete cfg.config;
  }
  const root = path.resolve(String(cfg.projectRoot || cfg.root || cfg.rootDir || findProjectRoot()));
  return { cfg, root };
}

function resolveStateDir(cfg, root) {
  const raw = (typeof cfg.stateDir === 'string' && cfg.stateDir.trim()) ? cfg.stateDir : '{projectRoot}/.sdw/state';
  const base = cfg.projectRoot || cfg.root || root;
  const resolved = raw
    .split('{projectRoot}').join(base)
    .split('{skillsRoot}').join(path.join(base, 'skills'));
  return path.isAbsolute(resolved) ? resolved : path.resolve(base, resolved);
}

function isRunOrBatchActive(config) {
  try {
    const { cfg, root } = normalizeActiveConfig(config);
    const stateDir = resolveStateDir(cfg, root);
    if (!fs.existsSync(stateDir)) return false;
    let entries;
    try {
      entries = fs.readdirSync(stateDir);
    } catch (e) {
      return false;
    }
    const terminalRunStatuses = new Set(['completed', 'failed']);
    const activeBatchStatuses = new Set(['in_progress', 'paused', 'halted']);
    const inFlightItemStatuses = new Set(['in_progress', 'awaiting_implementation', 'awaiting_judgment', 'failed']);
    const readState = (name) => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
        return (data && typeof data === 'object') ? data : null;
      } catch (e) {
        return null;
      }
    };
    for (const name of entries) {
      if (!name.endsWith('.state.json')) continue;
      const data = readState(name);
      if (!data) continue;
      const status = String(data.status || '').toLowerCase();
      if (status && !terminalRunStatuses.has(status)) return true;
    }
    // Batch manifests: mirror sdw-batch discovery (batch_queue.cjs
    // findManifestFile), where only the newest batch-*.json by mtime drives
    // the decision. Older manifests are ignored. A missing or unreadable
    // newest manifest reads as inactive without falling back to older files.
    let newestBatch = null;
    for (const name of entries) {
      if (!/^batch-.*\.json$/.test(name)) continue;
      let mtimeMs;
      try {
        mtimeMs = fs.statSync(path.join(stateDir, name)).mtimeMs;
      } catch (e) {
        continue;
      }
      if (!newestBatch || mtimeMs > newestBatch.mtimeMs) newestBatch = { name, mtimeMs };
    }
    if (!newestBatch) return false;
    const batch = readState(newestBatch.name);
    if (!batch) return false;
    const status = String(batch.status || '').toLowerCase();
    if (activeBatchStatuses.has(status)) return true;
    const items = Array.isArray(batch.items) ? batch.items : [];
    if (items.some((item) => item && inFlightItemStatuses.has(String(item.status || '').toLowerCase()))) return true;
    return false;
  } catch (e) {
    return false;
  }
}

function loadWorkspaceConfig(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, '.sdw', 'config.json'), 'utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    return {};
  }
}

function checkScmCapabilitySync(providerName) {
  const bin = providerName === 'github' ? 'gh' : 'az';
  const run = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
  try {
    const probe = process.platform === 'win32' ? `where ${bin}` : `command -v ${bin}`;
    if (!String(run(probe) || '').trim()) {
      return { available: false, reason: `CLI "${bin}" is not installed or not found on PATH` };
    }
  } catch (e) {
    return { available: false, reason: `CLI "${bin}" is not installed or not found on PATH` };
  }
  try {
    run(bin === 'gh' ? 'gh auth status' : 'az account show');
    return { available: true, reason: null };
  } catch (e) {
    return { available: false, reason: `CLI "${bin}" is not authenticated` };
  }
}

const EARS_CRITERION_RE = /^(?:the\s+.+\s+shall\s+.+|when\s+.+,\s*the\s+.+\s+shall\s+.+|while\s+.+,\s*the\s+.+\s+shall\s+.+|where\s+.+,\s*the\s+.+\s+shall\s+.+|if\s+.+,\s*then\s+the\s+.+\s+shall\s+.+)$/i;

function sentenceCase(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function lowercaseFirst(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  const firstWord = trimmed.match(/^[A-Za-z][A-Za-z0-9'-]*/);
  if (firstWord && /[A-Z]/.test(firstWord[0].slice(1))) return trimmed;
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
}

// #261 INFO: strip one leading "ensure" so ensure-form wrapping never
// doubles an imperative ensure already present in the clause.
function stripLeadingEnsure(text) {
  const trimmed = String(text || '').trim();
  const match = trimmed.match(/^ensure\s+([\s\S]+)$/i);
  return match ? match[1].trim() : trimmed;
}

function ensureFormText(text) {
  return lowercaseFirst(stripLeadingEnsure(text) || String(text || '').trim());
}

function finishSentence(text) {
  const trimmed = String(text || '').trim().replace(/[.!?]+$/, '');
  if (!trimmed) return '';
  return `${sentenceCase(trimmed)}.`;
}

const PRONOUN_SUBJECT_RE = /^(?:it|this|that|they|he|she|we|you|also|then|and)\b/i;
const SUBJECT_LED_PRONOUN_RE = /^(?:i|you|he|she|it|we|they|this|that)\b/i;
const RELATIVE_PRONOUN_SUBJECT_RE = /^(?:who|whom|whose|which|what)(?:ever)?\b/i;
const WH_EVER_SUBJECT_RE = /^(?:whoever|whomever|whosever|whichever|whatever|whenever|wherever)\b/i;
const EXISTENTIAL_SUBJECT_RE = /^there\b/i;
const QUANTIFIER_SUBJECT_RE = /^(?:both|nothing|everything|something|someone|somebody|anyone|everyone|anybody|nobody|all|some|none|each|either|neither|every|any|no|these|those|one)\b/i;
const QUANTIFIER_OF_SUBJECT_RE = /^(?:each|every|one|either|neither|both|none|any|all|some|most|many|few)(?:\s+one)?\s+of\b/i;

function thirdPersonVerb(verb) {
  const lower = verb.toLowerCase();
  if (lower === 'be') return 'is';
  if (lower === 'have') return 'has';
  if (lower === 'do') return 'does';
  if (lower === 'go') return 'goes';
  if (/(?:s|x|z|ch|sh)$/.test(lower)) return `${lower}es`;
  if (/[^aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

const RELATIVE_CLAUSE_TOKEN_RE = /\b(?:that|which|who|whom|whose|where|when|while)\b/i;

function hasRelativeClauseToken(text) {
  return RELATIVE_CLAUSE_TOKEN_RE.test(String(text || ''));
}

function isPluralQuantifierSubject(subject) {
  const lower = subject.trim().toLowerCase();
  const words = lower.split(/\s+/);
  if (/^(?:each|every|one|either|neither)\b/.test(words[0])) return false;
  if (/^(?:both|these|those|all|none)$/.test(words[0])) return true;
  // CR-R7-002: a trailing "s" on a relative-clause verb (e.g. "who signs")
  // is not a plural subject; relative subjects never rebuild the predicate.
  if (hasRelativeClauseToken(lower)) return false;
  if (words.length > 1) {
    const last = words[words.length - 1];
    return /s$/.test(last) && !/(?:ss|us)$/.test(last);
  }
  return false;
}

function predicateForEnsuredSubject(after, plural) {
  const rest = after.trim();
  if (!rest) return '';
  const negated = rest.match(/^not\s+([\s\S]+)$/i);
  if (negated) {
    const inner = negated[1].trim();
    const be = inner.match(/^be\b\s*([\s\S]*)$/i);
    if (be) return `${plural ? 'are' : 'is'} not ${be[1]}`.trim();
    return `${plural ? 'do' : 'does'} not ${inner}`;
  }
  const be = rest.match(/^be\b\s*([\s\S]*)$/i);
  if (be) return `${plural ? 'are' : 'is'} ${be[1]}`.trim();
  if (plural) return rest;
  const verb = rest.match(/^(\S+)([\s\S]*)$/);
  return `${thirdPersonVerb(verb[1])}${verb[2]}`;
}

function ensureEarsSubject(sentence) {
  if (EARS_CRITERION_RE.test(sentence)) return sentence;
  const match = sentence.match(/^(.*?)\bshall\b(.*)$/i);
  if (!match) return sentence;
  const before = match[1].trim();
  const after = match[2].trim();
  if (/^the\s+/i.test(before) && before.split(/\s+/).length > 1) {
    return `${before} shall ${after}`;
  }
  const subject = before.replace(/^(?:a|an)\s+/i, '').trim();
  if (!subject) return `The system shall ${after}`;
  if (WH_EVER_SUBJECT_RE.test(subject)) {
    return `The system shall ensure ${lowercaseFirst(`${subject} shall ${after}`)}`;
  }
  if (RELATIVE_PRONOUN_SUBJECT_RE.test(subject)) {
    return `The system shall define ${lowercaseFirst(`${subject} shall ${after}`)}`;
  }
  if (PRONOUN_SUBJECT_RE.test(subject)) {
    return `The system shall ${after}`;
  }
  if (EXISTENTIAL_SUBJECT_RE.test(subject)) {
    // CR-R7-001: any existential relative (that/which/who/whom/whose/where/
    // when/while) or coordinated clause before the modal keeps the whole
    // clause; the have-form below applies only to bare "there be <noun>".
    if (hasRelativeClauseToken(subject) || /\b(?:and|or)\b/i.test(subject)) {
      return `The system shall ensure ${lowercaseFirst(`${subject} shall ${after}`)}`;
    }
    const existential = after.match(/^(not\s+)?be\b\s*([\s\S]*)$/i);
    if (existential) {
      const negated = existential[1] ? 'not ' : '';
      const body = existential[2].trim();
      return body ? `The system shall ${negated}have ${body}` : `The system shall ${negated}have`;
    }
    const nounMatch = subject.match(/^there\s+(?:(?:is|are|was|were)\s+)?(?:not\s+)?([\s\S]+)$/i);
    if (nounMatch) {
      const nounPhrase = nounMatch[1].trim();
      const plural = isPluralQuantifierSubject(nounPhrase);
      const predicate = predicateForEnsuredSubject(after, plural);
      const ensured = `The system shall ensure ${lowercaseFirst(nounPhrase)}`;
      return predicate ? `${ensured} ${predicate}` : ensured;
    }
    return `The system shall ensure ${lowercaseFirst(after)}`;
  }
  if (QUANTIFIER_SUBJECT_RE.test(subject)) {
    if (hasRelativeClauseToken(subject)) {
      return `The system shall ensure ${lowercaseFirst(`${subject} shall ${after}`)}`;
    }
    const plural = isPluralQuantifierSubject(subject);
    const predicate = predicateForEnsuredSubject(after, plural);
    const ensured = `The system shall ensure ${lowercaseFirst(subject)}`;
    return predicate ? `${ensured} ${predicate}` : ensured;
  }
  return `The ${lowercaseFirst(subject)} shall ${after}`;
}

const AUX_WORD_RE = /^(?:cannot|can't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|hasn't|haven't|hadn't|won't|wouldn't|shouldn't|couldn't|mustn't|needn't|shan't|can|may|might|could|would|will|is|are|was|were|has|have|had|does|do|did|must|shall|should)$/i;
const SUBJECT_BOUNDARY_WORD_RE = /^(?:when|while|where|if|unless|because|that|which|who|whom|whose)$/i;
const SUBJECT_WORD_RE = /^[A-Za-z][A-Za-z0-9'-]*$/;

// CR-005 (round 10): expand English auxiliary contractions before imperative
// and criterion normalization so shall-transform never publishes "shall don't".
const CONTRACTION_RE = /\b(can|won|don|doesn|didn|isn|aren|wasn|weren|hasn|haven|hadn|wouldn|shouldn|couldn|mustn|needn|shan)['\u2019]t\b/gi;
const CONTRACTION_EXPANSIONS = {
  can: 'cannot',
  won: 'will not',
  don: 'do not',
  doesn: 'does not',
  didn: 'did not',
  isn: 'is not',
  aren: 'are not',
  wasn: 'was not',
  weren: 'were not',
  hasn: 'has not',
  haven: 'have not',
  hadn: 'had not',
  wouldn: 'would not',
  shouldn: 'should not',
  couldn: 'could not',
  mustn: 'must not',
  needn: 'need not',
  shan: 'shall not'
};

function expandContractions(text) {
  return String(text || '').replace(CONTRACTION_RE, (match, stem) => {
    const expanded = CONTRACTION_EXPANSIONS[String(stem || '').toLowerCase()] || match;
    return /^[A-Z]/.test(match) ? `${expanded.charAt(0).toUpperCase()}${expanded.slice(1)}` : expanded;
  });
}

function cleanClauseToken(token) {
  return String(token || '').replace(/^[("']+/, '').replace(/[),.;:!?"']+$/, '');
}

// CR-R6-001: any leading subject NP (pronoun, determiner/quantifier phrase,
// or bare noun phrase up to 4 words) followed by an auxiliary takes ensure-form
// with the clause content preserved verbatim.
function hasLeadingSubjectAux(clause) {
  const tokens = String(clause || '').trim().split(/\s+/).filter(Boolean);
  for (let auxIndex = 1; auxIndex <= 4 && auxIndex < tokens.length; auxIndex += 1) {
    const subjectWords = tokens.slice(0, auxIndex).map(cleanClauseToken);
    const validSubject = subjectWords.every((word) => (
      SUBJECT_WORD_RE.test(word)
      && !SUBJECT_BOUNDARY_WORD_RE.test(word)
      && !AUX_WORD_RE.test(word)
    ));
    if (!validSubject) continue;
    if (AUX_WORD_RE.test(cleanClauseToken(tokens[auxIndex]))) return true;
  }
  return false;
}

function ensureModalLessCriterion(clauseText) {
  const clause = String(clauseText || '').trim();
  if (!clause) return '';
  if (EXISTENTIAL_SUBJECT_RE.test(clause)) {
    const copula = clause.match(/^there\s+(?:is|are|was|were)\s+([\s\S]+)$/i);
    if (copula) {
      const body = copula[1].trim();
      const negated = body.match(/^not\s+([\s\S]+)$/i);
      if (negated) return `The system shall not have ${negated[1].trim()}`;
      // CR-R6-004: only negative absence assertions use the have-form;
      // descriptive existentials keep their full clause via ensure-form.
      // CR-R7-001: an existential with a relative clause keeps the whole
      // clause under ensure-form instead of the bare have-form.
      if (/^no\b/i.test(body) && !hasRelativeClauseToken(clause)) return `The system shall have ${body}`;
      return `The system shall ensure ${ensureFormText(clause)}`;
    }
    return `The system shall ensure ${ensureFormText(clause)}`;
  }
  if (QUANTIFIER_SUBJECT_RE.test(clause) || hasLeadingSubjectAux(clause)) {
    return `The system shall ensure ${ensureFormText(clause)}`;
  }
  // CR-R5-001: subject NP + lexical verb (no aux/modal) keeps the clause
  // verbatim under ensure; imperative verb-led clauses keep shall-transform.
  if (hasSubjectLedLexicalVerb(clause)) {
    return `The system shall ensure ${ensureFormText(clause)}`;
  }
  return `The system shall ${lowercaseFirst(clause)}`;
}

function hasSubjectLedLexicalVerb(clause) {
  const trimmed = String(clause || '').trim();
  if (!trimmed) return false;
  if (!/\s/.test(trimmed)) return false;
  if (SUBJECT_LED_PRONOUN_RE.test(trimmed)) return true;
  if (/^(?:a|an)\s+/i.test(trimmed)) return true;
  const firstWord = (trimmed.match(/^[A-Za-z][A-Za-z0-9'-]*/) || [''])[0];
  if (!firstWord) return false;
  if (/s$/i.test(firstWord) && !/(?:ss|us)$/i.test(firstWord)) return true;
  return /^(?:data|people|children|staff|media|criteria|phenomena)$/i.test(firstWord);
}

// #261 BLOCKING 1: an explicit separator followed by a relative fragment
// merges into the head clause. The antecedent is the nearest suitable NP
// in the head (object NP preferred); the fragment modal renders
// indicatively agreeing with that antecedent. When no grammatical merge
// exists the caller falls back to two preserved criteria.
const RELATIVE_FRAGMENT_RE = /^(that|which|who|whom|whose|where|when|while)\b\s*([\s\S]*)$/i;
const RELATIVE_STRIP_MODAL_RE = /^(must\s+not|should\s+not|shall\s+not|must|should|shall|needs?\s+to\s+not|has\s+to\s+not|have\s+to\s+not|needs?\s+to|has\s+to|have\s+to)\b\s*([\s\S]*)$/i;
const RELATIVE_NP_BOUNDARY_RE = /^(?:in|on|at|for|with|from|by|to|after|before|when|while|where|if|because|as|and|or|that|which|who|whom|whose|then|than)$/i;

function isPluralAntecedent(nounPhrase) {
  const words = String(nounPhrase || '').trim().split(/\s+/).filter(Boolean)
    .map(cleanClauseToken).filter(Boolean);
  if (!words.length) return false;
  if (/^(?:a|an|this|that)$/i.test(words[0])) return false;
  const last = words[words.length - 1].toLowerCase();
  if (/^(?:data|people|children|criteria|phenomena)$/.test(last)) return true;
  return /s$/.test(last) && !/(?:ss|us)$/.test(last);
}

function resolveHeadSubject(head) {
  const clause = String(head || '').trim().replace(/[.!?]+$/, '');
  const modal = clause.match(/\b(?:must\s+not|should\s+not|must|should|needs?\s+to|has\s+to|have\s+to|shall|will)\b/i);
  const subject = modal ? clause.slice(0, modal.index).trim() : '';
  if (!subject || /^(?:i|you|he|she|it|we|they|this|that)$/i.test(subject)) return 'The system';
  return subject;
}

function parseHeadForRelativeMerge(head) {
  const clause = String(head || '').trim().replace(/[.!?]+$/, '');
  const modal = clause.match(/\b(must\s+not|should\s+not|must|should|needs?\s+to|has\s+to|have\s+to|shall|will)\b/i);
  if (!modal) return null;
  const rawSubject = clause.slice(0, modal.index).trim();
  if (!rawSubject) return null;
  // Complex subjects (quantifier, existential, wh/relative-led, or a
  // subject carrying its own relative clause) never merge; the caller
  // falls back to two preserved criteria instead.
  if (WH_EVER_SUBJECT_RE.test(rawSubject)
    || RELATIVE_PRONOUN_SUBJECT_RE.test(rawSubject)
    || QUANTIFIER_SUBJECT_RE.test(rawSubject)
    || EXISTENTIAL_SUBJECT_RE.test(rawSubject)
    || hasRelativeClauseToken(rawSubject)) {
    return null;
  }
  const subject = /^(?:i|you|he|she|it|we|they|this|that)$/i.test(rawSubject) ? 'The system' : rawSubject;
  const shallPhrase = /not/i.test(modal[1]) ? 'shall not' : 'shall';
  const predicate = clause.slice(modal.index + modal[1].length).trim();
  const tokens = predicate.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  let verbIndex = 0;
  if (/^not$/i.test(tokens[0])) verbIndex = 1;
  const verb = tokens[verbIndex] || '';
  if (!verb || AUX_WORD_RE.test(cleanClauseToken(verb)) && !/^be$/i.test(verb)) return null;
  const isBe = /^be$/i.test(verb);
  const restStart = verbIndex + 1;
  const rest = tokens.slice(restStart);
  if (!rest.length) return null;
  if (isBe) {
    // Only a determiner-led NP complement ("be a CSV file") can host a
    // restrictive relative; "be logged" hosts none, so merge falls back.
    if (!/^(?:a|an|the|this|that|these|those|my|our|your|its|their|some|any|no|each|every)$/i.test(cleanClauseToken(rest[0]))) return null;
  } else if (/ly$/i.test(cleanClauseToken(rest[0]))
    || RELATIVE_NP_BOUNDARY_RE.test(cleanClauseToken(rest[0]))
    || AUX_WORD_RE.test(cleanClauseToken(rest[0]))) {
    return null;
  }
  let npEnd = restStart;
  while (npEnd < tokens.length
    && !RELATIVE_NP_BOUNDARY_RE.test(cleanClauseToken(tokens[npEnd]))) {
    npEnd += 1;
  }
  if (npEnd <= restStart) return null;
  const antecedent = tokens.slice(restStart, npEnd).join(' ');
  return {
    subject,
    shallPhrase,
    tokens,
    npEnd,
    plural: isPluralAntecedent(antecedent)
  };
}

function renderRelativeFragment(pronoun, rest, plural) {
  const word = String(pronoun || '').toLowerCase();
  const body = String(rest || '').trim().replace(/[.!?]+$/, '').trim();
  if (!body) return null;
  // Object/possessive relatives and adverbial relatives merge verbatim:
  // their clause carries its own subject or predicate ("whom the admin
  // must notify", "where login fails").
  if (/^(?:whom|whose|where|when|while)$/.test(word)) return `${word} ${body}`;
  const modal = body.match(RELATIVE_STRIP_MODAL_RE);
  if (!modal) return `${word} ${body}`;
  const negated = /not/i.test(modal[1]);
  const after = String(modal[2] || '').trim();
  if (!after) return null;
  const beMatch = after.match(/^be\b\s*([\s\S]*)$/i);
  if (beMatch) {
    const complement = beMatch[1].trim().replace(/\s+/g, ' ');
    return `${word} ${plural ? 'are' : 'is'}${negated ? ' not' : ''}${complement ? ` ${complement}` : ''}`;
  }
  if (negated) return `${word} ${plural ? 'do not' : 'does not'} ${after}`;
  const parts = after.split(/\s+/);
  const renderedVerb = plural ? parts[0] : thirdPersonVerb(parts[0]);
  return `${word} ${renderedVerb}${parts.length > 1 ? ` ${parts.slice(1).join(' ')}` : ''}`;
}

function mergeRelativeFragment(head, piece) {
  const fragment = String(piece || '').trim().match(RELATIVE_FRAGMENT_RE);
  if (!fragment) return null;
  const parsed = parseHeadForRelativeMerge(head);
  if (!parsed) return null;
  const rendered = renderRelativeFragment(fragment[1], fragment[2], parsed.plural);
  if (!rendered) return null;
  const merged = [
    ...parsed.tokens.slice(0, parsed.npEnd),
    rendered,
    ...parsed.tokens.slice(parsed.npEnd)
  ].join(' ');
  return `${parsed.subject} ${parsed.shallPhrase} ${merged}`.replace(/\s+/g, ' ').trim();
}

function fragmentWithRepeatedSubject(head, piece) {
  const fragment = String(piece || '').trim().match(RELATIVE_FRAGMENT_RE);
  if (!fragment || !/^(?:that|which|who)$/i.test(fragment[1])) return piece;
  const body = String(fragment[2] || '').trim().replace(/[.!?]+$/, '').trim();
  if (!body) return piece;
  return `${resolveHeadSubject(head)} ${body}`;
}

function extractRequestClauses(prompt) {
  const clauses = [];
  for (const rawLine of String(prompt || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const hadListMarker = /^(?:[-*+]|\d+[.)])\s+/.test(trimmed);
    const cleaned = trimmed.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '').trim();
    if (!cleaned) continue;
    const pieces = [];
    // Separator-aware split: capture the separator so an explicit `;`
    // (or sentence terminator) before a relative fragment can merge
    // into the preceding clause (#261 BLOCKING 1).
    const splitParts = cleaned.split(/((?<=[.!?])\s+|;\s+)/);
    for (let partIndex = 0; partIndex < splitParts.length; partIndex += 2) {
      const piece = String(splitParts[partIndex] || '').trim();
      if (!piece) continue;
      const separatorBefore = partIndex >= 2 ? String(splitParts[partIndex - 1] || '') : '';
      const prev = pieces[pieces.length - 1];
      // CR-003 (round 10): an explicit semicolon between an authoring
      // directive head and its relative requirement clause ("create a spec
      // for export; that must include header") stays one clause so the
      // directive subject phrase is preserved for criteria derivation.
      if (prev
        && AUTHORING_NOSEP_RE.test(prev)
        && /^(?:that|which|who|whom|whose)\b/i.test(piece)) {
        pieces[pieces.length - 1] = `${prev}; ${piece}`;
      } else if (prev
        && (separatorBefore.includes(';') || /[.!]$/.test(prev.trim()))
        && RELATIVE_FRAGMENT_RE.test(piece)) {
        // #261 BLOCKING 1: merge the relative fragment into the head
        // clause (antecedent NP + indicative fragment). If no
        // grammatical merge exists, keep two preserved criteria: the
        // head clause plus the fragment with the head subject repeated,
        // never a bare fragment criterion.
        const merged = mergeRelativeFragment(prev, piece);
        if (merged) {
          pieces[pieces.length - 1] = merged;
        } else {
          pieces.push(fragmentWithRepeatedSubject(prev, piece));
        }
      } else {
        pieces.push(piece);
      }
    }
    for (const text of pieces) {
      if (!text) continue;
      const explicit = hadListMarker
        || /\b(?:must|shall|should|needs?\s+to|has\s+to|have\s+to|required?\s+to)\b/i.test(text);
      clauses.push({ text, explicit });
    }
  }
  return clauses;
}

function toEarsCriterion(text) {
  const raw = expandContractions(String(text || '').trim()
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^AC\d+:\s*/i, '')
    .trim());
  if (!raw) return '';
  let bare = raw.replace(/[.!?]+$/, '').trim();
  if (EARS_CRITERION_RE.test(bare)) return finishSentence(bare);
  // #261 INFO: coordinated imperatives normalize each conjunct
  // ("Do not X, and do not Y" -> "shall not X and shall not Y") so no
  // bare "do not" residue survives inside an ensure-form criterion.
  const coordinatedDo = bare.match(/^do\s+((?:not|never)\s+)?([\s\S]+)$/i);
  if (coordinatedDo) {
    const firstNegation = coordinatedDo[1] ? coordinatedDo[1].trim().toLowerCase() : '';
    const firstBody = coordinatedDo[2].trim();
    const firstWord = (firstBody.match(/^[A-Za-z][A-Za-z0-9'-]*/) || [''])[0];
    const subjectLed = /^(?:i|you|he|she|it|we|they|this|that|these|those|there|the|a|an|my|our|your|its|their|some|any|no|all|each|every|one|both|none|either|neither)$/i.test(firstWord)
      || /s$/i.test(firstWord);
    if (!subjectLed || firstNegation) {
      const conjunctRe = /\s*,?\s+and\s+do\s+((?:not|never)\s+)?/gi;
      const segments = [];
      const negations = [firstNegation];
      let lastIndex = 0;
      let conjunct;
      while ((conjunct = conjunctRe.exec(firstBody)) !== null) {
        const segment = firstBody.slice(lastIndex, conjunct.index).trim().replace(/[,;]+$/, '').trim();
        const nextWord = (firstBody.slice(conjunctRe.lastIndex).match(/^[A-Za-z][A-Za-z0-9'-]*/) || [''])[0];
        if (!segment || !nextWord || /^(?:i|you|he|she|it|we|they|this|that|these|those|there|the|a|an|my|our|your|its|their)$/i.test(nextWord)) {
          segments.length = 0;
          break;
        }
        segments.push(segment);
        negations.push(conjunct[1] ? conjunct[1].trim().toLowerCase() : '');
        lastIndex = conjunctRe.lastIndex;
      }
      if (segments.length > 0) {
        const tail = firstBody.slice(lastIndex).trim().replace(/[.!?]+$/, '').trim();
        if (tail) segments.push(tail);
      }
      if (segments.length >= 2 && segments.every(Boolean)) {
        const rendered = segments
          .map((segment, index) => `shall ${negations[index] ? `${negations[index]} ` : ''}${segment.trim()}`)
          .join(' and ');
        return finishSentence(`The system ${rendered}`);
      }
    }
  }
  // Non-initial coordinated "and do not" conjuncts keep no imperative
  // residue either; they become shall-conjuncts under ensure-form.
  bare = bare.replace(/\b(\s*,\s*and\s+)do\s+(not|never)\b/gi, '$1shall $2')
    .replace(/\b(\s+and\s+)do\s+(not|never)\b/gi, '$1shall $2');
  // CR-004 / CR-005 (round 10): normalize imperative "Do/Do not/Don't" and
  // leading "Cannot" before shall-transform so EARS keeps the negation and
  // drops the auxiliary residue.
  const doNegative = bare.match(/^do\s+(not|never)\s+([\s\S]+)$/i);
  if (doNegative) {
    bare = `${lowercaseFirst(doNegative[1])} ${doNegative[2]}`;
  } else if (/^cannot\s+/i.test(bare)) {
    bare = bare.replace(/^cannot\s+/i, 'not ');
  } else if (/^do\s+[A-Za-z]/i.test(bare)
    && !/^do\s+(?:i|you|he|she|it|we|they|this|that|these|those|there|the|a|an|my|our|your|its|their|some|any|no|all|each|every|one|both|none|either|neither)\b/i.test(bare)) {
    bare = bare.replace(/^do\s+/i, '');
  }

  const modalRe = /\b(must\s+not|should\s+not|must|should|needs?\s+to|has\s+to|have\s+to|shall|will)\b/i;
  const requirementModalRe = /\b(?:cannot|can't|can|may|must|shall|should|will|needs?\s+to|has\s+to|have\s+to)\b/gi;
  const countRequirementModals = (text) => (String(text || '').match(requirementModalRe) || []).length;
  const hasExistentialRelativeModal = (text) => (
    EXISTENTIAL_SUBJECT_RE.test(String(text || '').trim())
    && hasRelativeClauseToken(text)
    && countRequirementModals(text) > 0
  );
  // #260 gating: direct shall-rewrite (subject substitution, modal
  // replacement, verb inflection, bare-existential have-form) applies only
  // to simple canonical shapes (plain nominal/pronoun or simple quantifier
  // subject + exactly one modal + simple predicate). Every other shape
  // keeps the whole clause verbatim under ensure-form, preserving the
  // subject NP, negation, every modal, and relative clauses.
  const subjectBeforeModal = (text) => {
    const source = String(text || '');
    const modal = source.match(/\b(?:cannot|can't|can|may|must|shall|should|will|needs?\s+to|has\s+to|have\s+to)\b/i);
    return modal ? source.slice(0, modal.index) : source;
  };
  const hasSubjectRelativeClause = (text) => {
    const subject = subjectBeforeModal(text).trim();
    if (!subject || subject.split(/\s+/).length === 1) return false;
    return hasRelativeClauseToken(subject);
  };
  const hasClauseCoordination = (text) => {
    const source = String(text || '');
    if (/\b(?:and|or)\b/i.test(subjectBeforeModal(source))) return true;
    if (/\b(?:and|or)\s+(?:it|they|he|she|we|you|this|that)\b/i.test(source)) return true;
    const trimmed = source.trim();
    if ((EXISTENTIAL_SUBJECT_RE.test(trimmed) || QUANTIFIER_SUBJECT_RE.test(trimmed))
      && /\b(?:and|or)\b/i.test(source)) return true;
    return false;
  };
  const requiresEnsureVerbatim = (text) => {
    const trimmed = String(text || '').trim();
    return WH_EVER_SUBJECT_RE.test(trimmed)
      || RELATIVE_PRONOUN_SUBJECT_RE.test(trimmed)
      || QUANTIFIER_OF_SUBJECT_RE.test(trimmed)
      || hasExistentialRelativeModal(text)
      || (EXISTENTIAL_SUBJECT_RE.test(trimmed) && hasRelativeClauseToken(trimmed))
      || (QUANTIFIER_SUBJECT_RE.test(trimmed) && hasRelativeClauseToken(trimmed))
      || hasSubjectRelativeClause(text)
      || hasClauseCoordination(text)
      || countRequirementModals(text) > 1;
  };
  const condMatch = bare.match(/^(when|while|where|if)\s+(.+?)(?:,\s*then\s+|\s+then\s+|,\s*)(.+)$/i);
  if (condMatch) {
    const lead = condMatch[1].toLowerCase();
    const trigger = condMatch[2].trim();
    let response = condMatch[3].trim();
    if (WH_EVER_SUBJECT_RE.test(response)) {
      response = `the system shall ensure ${ensureFormText(response)}`;
    } else if (RELATIVE_PRONOUN_SUBJECT_RE.test(response)) {
      response = `the system shall define ${lowercaseFirst(response)}`;
    } else if (requiresEnsureVerbatim(response)) {
      response = `the system shall ensure ${ensureFormText(response)}`;
    } else if (modalRe.test(response)) {
      response = lowercaseFirst(ensureEarsSubject(response.replace(modalRe, (m) => (/not/i.test(m) ? 'shall not' : 'shall'))));
    } else {
      response = lowercaseFirst(ensureModalLessCriterion(response));
    }
    const sentence = lead === 'if'
      ? `If ${trigger}, then ${response}`
      : `${sentenceCase(lead)} ${trigger}, ${response}`;
    return finishSentence(sentence);
  }

  // CR-R6-002: wh-ever-led clauses keep the whole clause and modal under ensure.
  if (WH_EVER_SUBJECT_RE.test(bare)) {
    return finishSentence(`The system shall ensure ${ensureFormText(bare)}`);
  }

  // CR-R5-004: wh-led subjects publish a nominalized "define" criterion
  // instead of the ungrammatical "ensure who/which ..." form.
  if (RELATIVE_PRONOUN_SUBJECT_RE.test(bare)) {
    return finishSentence(`The system shall define ${lowercaseFirst(bare)}`);
  }

  // CR-R6-002 / CR-R6-003 / CR-R5-002 / CR-R5-003: quantifier-of subjects,
  // existential relatives with a modal, and clauses with more than one
  // requirement modal keep the whole clause verbatim under ensure.
  if (requiresEnsureVerbatim(bare)) {
    return finishSentence(`The system shall ensure ${ensureFormText(bare)}`);
  }

  if (modalRe.test(bare)) {
    const replaced = ensureEarsSubject(bare.replace(modalRe, (m) => (/not/i.test(m) ? 'shall not' : 'shall')));
    if (EARS_CRITERION_RE.test(replaced)) return finishSentence(replaced);
    return finishSentence(`The system shall ensure ${ensureFormText(bare)}`);
  }

  if (/^the\s+/i.test(bare)) return finishSentence(`The system shall ensure ${ensureFormText(bare)}`);
  return finishSentence(ensureModalLessCriterion(bare));
}

const AUTHORING_DIRECTIVE_RE = /^(?:[/@]?sdw-[a-z0-9_-]+\s+)?(?:(?:please|kindly)\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:create|author|draft|write|open|file|new)\b.{0,80}?\b(?:spec|specification|issue)\b.*$/i;
const AUTHORING_PREFIX_RE = /^(?:[/@]?sdw-[a-z0-9_-]+\s+)?(?:(?:please|kindly)\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:create|author|draft|write|open|file|new)\b(?:\s+[^:;\n]{0,120}?\b(?:spec|specification|issue)\b[^:;\n]{0,120}?|\s*)\s*(?::|;|\s-\s)\s*/i;
const AUTHORING_NOSEP_RE = /^(?:[/@]?sdw-[a-z0-9_-]+\s+)?(?:(?:please|kindly)\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:create|author|draft|write|open|file|new)\b((?:\s+[A-Za-z0-9_-]+){0,4}?)\s*(spec|specification|issue)\b\s*(?:(?:for|to|titled|called|named)\s+)?(.+)$/i;
const REQUIREMENT_CONTENT_RE = /\b(?:must|shall|should|needs?\s+to|has\s+to|have\s+to|required?\s+to|will)\b/i;

// CR-005: bullet/numbering markers (-, *, +, bullet char, "1."/"1)") before
// clause content are list syntax, not content; content after the marker is
// clause-initial for authoring-intent detection.
function stripLeadingListMarker(text) {
  return String(text || '').trim()
    .replace(/^(?:[-*+]\s+|•\s*|\d+[.)]\s+)/, '')
    .trim();
}

// CR-003: interrogative inversion (aux/modal before the subject, or a
// wh-word with a be/do auxiliary before its subject) is a question, never a
// requirement clause, even without a trailing "?". Every clause ending in
// "?" is a question and is dropped from criteria as well.
const INTERROGATIVE_AUX_RE = /^(?:should|would|can|could|will|shall|must|may|might|do|does|did|is|are|was|were|has|have|had)$/i;
const INTERROGATIVE_SUBJECT_START_RE = /^(?:it|this|that|they|he|she|we|you|there|the|a|an|these|those|my|our|your|its|their)$/i;
const WH_INVERSION_AUX_RE = /^(?:do|does|did|is|are|was|were|should|would|can|could|will|shall)$/i;

function isImperativeLead(tokens) {
  const first = tokens[0] || '';
  const second = tokens[1] || '';
  if (/^do$/i.test(first)) {
    if (/^(?:not|never|n't)$/i.test(second)) return true;
    // "Do include ..." / "Do export ..." is imperative; an aux-led subject
    // NP ("Do users ...", "Do the exports ...") stays interrogative.
    if (!/^(?:i|you|he|she|it|we|they|this|that|these|those|there|the|a|an|my|our|your|its|their|some|any|no|all|each|every|one|both|none|either|neither)$/i.test(second)
      && !/s$/i.test(second)) return true;
  }
  if (/^have$/i.test(first)) {
    // CR-004 (round 10) + #261 BLOCKING 2: causative imperative
    // "Have <NP> <base VP> ..." is a requirement ("Have users confirm
    // receipt", "Have it retry on failure", "Have the export include ..."),
    // not a perfect-tense question. True questions stay interrogative:
    // a nominative pronoun subject ("Have you signed?") or an aux second
    // token, or a participle/gerund VP ("Have users exported ...?").
    // Object pronouns (it/them/him/her/us) are valid causative NP
    // subjects, so they are not excluded; the VP-shape check below
    // separates "Have it retry" (base) from "Have it retried" (perfect).
    const secondClean = cleanClauseToken(second);
    if (!secondClean) return false;
    if (/^(?:i|you|he|she|we|they|there)$/i.test(secondClean)) return false;
    if (/^(?:is|are|was|were|do|does|did|have|has|had|can|could|will|would|shall|should|must|may|might|be|been|being)$/i.test(secondClean)) return false;
    if (tokens.length < 3) return false;
    const tail = tokens.slice(2, 6).map((word) => cleanClauseToken(String(word || '').trim())).filter(Boolean);
    if (tail.length === 0) return false;
    if (/^be$/i.test(tail[0])) return true;
    if (tail.some((word) => /(?:ed|ing)$/i.test(word))) return false;
    return tail.some((word) => /^[A-Za-z][A-Za-z0-9'-]{2,}$/.test(word));
  }
  return false;
}

function isInterrogativeClause(text) {
  const clause = expandContractions(String(text || '')).trim();
  if (!clause) return false;
  if (/\?\s*$/.test(clause)) return true;
  const tokens = clause.split(/\s+/).filter(Boolean).map(cleanClauseToken);
  if (tokens.length < 2) return false;
  // CR-004 (round 9): aux-led inversion is a question even when the subject
  // is a noun phrase ("Can users export...", "Does export include..."), not
  // only a pronoun/determiner start. Declarative subject+aux clauses have a
  // non-aux first token and are unchanged.
  // CR-004 (round 10): clause-initial imperatives (Do, Do not, Don't, Have)
  // are requirements, never questions.
  if (isImperativeLead(tokens)) return false;
  if (INTERROGATIVE_AUX_RE.test(tokens[0])
    && !/^to$/i.test(tokens[1])
    && !AUX_WORD_RE.test(tokens[1])
    && !/^(?:not|never|n't)$/i.test(tokens[1])) {
    return true;
  }
  if (/^(?:what|why|how|when|where|which|who|whom|whose)$/i.test(tokens[0])) {
    for (let i = 1; i < Math.min(tokens.length - 1, 5); i += 1) {
      if (WH_INVERSION_AUX_RE.test(tokens[i]) && INTERROGATIVE_SUBJECT_START_RE.test(tokens[i + 1])) {
        return true;
      }
    }
  }
  return false;
}

// CR-004: an authoring directive that only names the request ("create an issue
// for X") is not a requirement about the delivered behavior. Treating it as
// an EARS criterion publishes an invented self-referential requirement.
function isAuthoringDirectiveOnly(text) {
  const clause = String(text || '').trim();
  if (!clause) return false;
  if (REQUIREMENT_CONTENT_RE.test(clause)) return false;
  return AUTHORING_DIRECTIVE_RE.test(clause);
}

const AUTHORING_RELATIVE_TAIL_RE = /^(?:that|which|who|whom|whose)\b\s+([\s\S]+)$/i;
const AUTHORING_SEPARATOR_RELATIVE_RE = /^([\s\S]+?)\s*(?:[,;:]|-{1,2})\s+(?:that|which|who|whom|whose)\b\s+([\s\S]+)$/i;

function relativeDirectiveClause(modifiers, noun, rest) {
  const cleaned = String(rest || '').replace(/^[\s:;\-"']+/, '').trim();
  if (!cleaned) return '';
  const leading = cleaned.match(AUTHORING_RELATIVE_TAIL_RE);
  if (leading) {
    const subject = String(modifiers || '').replace(/^(?:a|an|the)(?:\s+|$)/i, '').trim();
    const subjectPhrase = `${subject} ${noun}`.trim();
    return `the ${subjectPhrase} ${leading[1].trim()}`.trim();
  }
  // CR-003 (round 10): explicit separator before the relative remainder keeps
  // the directive subject phrase ("create a spec for export; that must ..."
  // -> "the export must ...") instead of dropping it.
  const separated = cleaned.match(AUTHORING_SEPARATOR_RELATIVE_RE);
  if (separated) {
    const subject = separated[1].trim().replace(/^(?:a|an|the)(?:\s+|$)/i, '').trim();
    if (!subject) return '';
    return `the ${subject} ${separated[2].trim()}`.trim();
  }
  return '';
}

// CR-R3-002: a directive prefix followed by a separator and real requirement
// content ("create an issue: the app should ...") must not leak the authoring
// verb into the published criterion. Strip only the directive segment.
function stripAuthoringDirective(text) {
  let clause = expandContractions(stripLeadingListMarker(text));
  if (!clause) return '';
  let strippedDirective = false;
  let match;
  const noSepHead = clause.match(AUTHORING_NOSEP_RE);
  if (noSepHead) {
    const modifiers = String(noSepHead[1] || '').trim();
    const noun = String(noSepHead[2] || 'spec').toLowerCase();
    const modifierWords = modifiers ? modifiers.split(/\s+/) : [];
    const rest = String(noSepHead[3] || '').trim();
    const badModifier = modifierWords.some((word) => (
      AUTHORING_CLAUSE_STOPWORD_RE.test(word) || REQUIREMENT_CONTENT_RE.test(word)
    ));
    if (!badModifier && rest && (REQUIREMENT_CONTENT_RE.test(rest) || hasRelativeClauseToken(rest))) {
      const relativeClause = relativeDirectiveClause(modifiers, noun, rest);
      if (relativeClause) return relativeClause;
    }
  }
  while ((match = clause.match(AUTHORING_PREFIX_RE))) {
    const next = clause.slice(match[0].length).trim();
    if (!next || next === clause) break;
    clause = next;
    strippedDirective = true;
  }
  if (strippedDirective) {
    for (let guard = 0; guard < 5; guard += 1) {
      const titleMatch = clause.match(/^([^:;\n]{1,80}?)\s*(?::|;|\s-\s)\s+([\s\S]+)$/);
      if (!titleMatch) break;
      const head = titleMatch[1].trim();
      const rest = titleMatch[2].trim();
      if (!head || !rest || REQUIREMENT_CONTENT_RE.test(head)) break;
      clause = rest;
    }
  }
  if (!strippedDirective) {
    // CR-003: separator-less clause-initial directive ("create a spec for
    // login that must lock accounts..."). Strip verb + spec/issue noun +
    // optional for/to lead-in only when the remainder carries requirement
    // content or a relative clause; a title-only remainder keeps the
    // original clause so it stays directive-only (refused closed, or
    // gerund-derived by deriveIntentActionPhrase).
    const noSep = clause.match(AUTHORING_NOSEP_RE);
    if (noSep) {
      const modifiers = String(noSep[1] || '').trim();
      const noun = String(noSep[2] || 'spec').toLowerCase();
      const modifierWords = modifiers ? modifiers.split(/\s+/) : [];
      const rest = String(noSep[3] || '').trim();
      const badModifier = modifierWords.some((word) => (
        AUTHORING_CLAUSE_STOPWORD_RE.test(word) || REQUIREMENT_CONTENT_RE.test(word)
      ));
      if (!badModifier && rest && (REQUIREMENT_CONTENT_RE.test(rest) || hasRelativeClauseToken(rest))) {
        // CR-002 (round 9): a relative requirement clause after the directive
        // ("create a login spec that must lock accounts") keeps the directive
        // noun phrase as its subject ("The login spec shall lock accounts.").
        const relativeClause = relativeDirectiveClause(modifiers, noun, rest);
        if (relativeClause) {
          clause = relativeClause;
        } else {
          // CR-002 (round 10): strip leading separator punctuation and title
          // lead-ins so no separator residue reaches the criterion.
          clause = rest.replace(/^[\s:;\-"']+/, '').replace(/^(?:titled|called|named)\s+/i, '').trim() || rest;
        }
      }
    }
  }
  return clause;
}

// CR-001: a no-modal authoring directive that names substantive action content
// ("create a spec for adding a login rate limit", "create a spec to add ...")
// still describes a requested behavior. Derive one criterion from that action
// content; pure title-only noun phrases ("for the export button") stay refused
// closed with no derived criterion.
const GERUND_BASE_OVERRIDES = {
  adding: 'add',
  allowing: 'allow',
  applying: 'apply',
  authenticating: 'authenticate',
  authorizing: 'authorize',
  beginning: 'begin',
  blocking: 'block',
  building: 'build',
  caching: 'cache',
  calling: 'call',
  cancelling: 'cancel',
  changing: 'change',
  checking: 'check',
  closing: 'close',
  committing: 'commit',
  computing: 'compute',
  configuring: 'configure',
  controlling: 'control',
  copying: 'copy',
  counting: 'count',
  creating: 'create',
  cutting: 'cut',
  deleting: 'delete',
  disabling: 'disable',
  documenting: 'document',
  downloading: 'download',
  dropping: 'drop',
  enabling: 'enable',
  encrypting: 'encrypt',
  ensuring: 'ensure',
  excluding: 'exclude',
  exposing: 'expose',
  exporting: 'export',
  filtering: 'filter',
  finishing: 'finish',
  fitting: 'fit',
  formatting: 'format',
  generating: 'generate',
  getting: 'get',
  grouping: 'group',
  handling: 'handle',
  hiding: 'hide',
  including: 'include',
  importing: 'import',
  indexing: 'index',
  joining: 'join',
  labeling: 'label',
  limiting: 'limit',
  loading: 'load',
  locking: 'lock',
  logging: 'log',
  making: 'make',
  managing: 'manage',
  mapping: 'map',
  measuring: 'measure',
  modeling: 'model',
  moving: 'move',
  normalizing: 'normalize',
  notifying: 'notify',
  omitting: 'omit',
  opening: 'open',
  parsing: 'parse',
  permitting: 'permit',
  persisting: 'persist',
  placing: 'place',
  planning: 'plan',
  preferring: 'prefer',
  printing: 'print',
  processing: 'process',
  protecting: 'protect',
  providing: 'provide',
  pulling: 'pull',
  putting: 'put',
  queueing: 'queue',
  reading: 'read',
  receiving: 'receive',
  recording: 'record',
  redirecting: 'redirect',
  referring: 'refer',
  refreshing: 'refresh',
  rejecting: 'reject',
  removing: 'remove',
  renaming: 'rename',
  rendering: 'render',
  requesting: 'request',
  requiring: 'require',
  resetting: 'reset',
  returning: 'return',
  retrying: 'retry',
  running: 'run',
  saving: 'save',
  scanning: 'scan',
  scheduling: 'schedule',
  securing: 'secure',
  sending: 'send',
  serving: 'serve',
  setting: 'set',
  showing: 'show',
  signing: 'sign',
  skipping: 'skip',
  sorting: 'sort',
  splitting: 'split',
  starting: 'start',
  stopping: 'stop',
  storing: 'store',
  submitting: 'submit',
  supporting: 'support',
  syncing: 'sync',
  testing: 'test',
  tracking: 'track',
  trimming: 'trim',
  unlocking: 'unlock',
  updating: 'update',
  uploading: 'upload',
  using: 'use',
  validating: 'validate',
  verifying: 'verify',
  writing: 'write',
  wrapping: 'wrap'
};

function gerundToBaseVerb(word) {
  const lower = String(word || '').toLowerCase();
  // CR-002: derive only from recognized action gerunds in the verb lexicon.
  // Blind -ing stripping invents non-words ("shipping" -> "shipp") and turns
  // nominal titles ("booking flow", "training", "billing", "onboarding")
  // into fake requirements. Unknown or ambiguous -ing nouns refuse closed.
  return Object.prototype.hasOwnProperty.call(GERUND_BASE_OVERRIDES, lower)
    ? GERUND_BASE_OVERRIDES[lower]
    : null;
}

const AUTHORING_INTENT_TAIL_RE = /^(?:[/@]?sdw-[a-z0-9_-]+\s+)?(?:(?:please|kindly)\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:create|author|draft|write|open|file|new)\b[^:;\n]*?\b(?:spec|specification|issue)\b\s*(.*)$/i;
const INTENT_TO_STOPWORD_RE = /^(?:the|a|an|this|that|these|those|my|our|your|its|their|some|any|no|all|each|every|for|of|in|on|at|with|from|by|to|is|are|was|were|be|been|being)$/i;

function deriveIntentActionPhrase(prompt) {
  for (const rawLine of String(prompt || '').split(/\r?\n/)) {
    const line = stripLeadingListMarker(rawLine);
    if (!line) continue;
    const match = line.match(AUTHORING_INTENT_TAIL_RE);
    if (!match) continue;
    const tail = String(match[1] || '').trim().replace(/[.!?]+$/, '').trim();
    if (!tail) continue;
    const forMatch = tail.match(/^for\s+([\s\S]+)$/i);
    if (forMatch) {
      const phrase = forMatch[1].trim().replace(/[.!?]+$/, '').trim();
      const words = phrase.split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;
      const base = gerundToBaseVerb(words[0]);
      if (!base) continue;
      const restWords = words.slice(1);
      // CR-004: a bare lexicon gerund ("for testing", "for logging") is a
      // nominal title, not an action. Derivation requires a VP object: at
      // least one content token after the gerund.
      const hasObject = restWords.some((word) => (
        /[A-Za-z0-9]/.test(word) && !INTENT_TO_STOPWORD_RE.test(word.replace(/[^A-Za-z'-]/g, ''))
      ));
      if (!hasObject) continue;
      const rest = restWords.join(' ');
      return rest ? `${base} ${rest}` : base;
    }
    const toMatch = tail.match(/^to\s+([\s\S]+)$/i);
    if (toMatch) {
      const phrase = toMatch[1].trim().replace(/[.!?]+$/, '').trim();
      const words = phrase.split(/\s+/).filter(Boolean);
      if (words.length < 2) continue;
      const first = words[0].replace(/[^A-Za-z'-]/g, '');
      if (!first || INTENT_TO_STOPWORD_RE.test(first)) continue;
      return `${lowercaseFirst(phrase)}`;
    }
  }
  return null;
}

// Complete structured content derived from the actual user authoring prompt.
// The shared builder in spec_creator.cjs renders and authoring-validates the
// issue body from this input; the router never renders a body itself. Prompt
// text stays verbatim in Part 1; criteria normalize only the user's own
// requirement or intent sentences and never emit unrelated boilerplate.
function remoteIssueInputFromPrompt(prompt, title) {
  const requestText = String(prompt || '').trim();
  const requestInline = requestText.replace(/\s+/g, ' ').trim();
  const clauses = extractRequestClauses(requestText);
  const explicitClauses = clauses.filter((clause) => clause.explicit);
  const criteriaClauses = explicitClauses.length > 0 ? explicitClauses : clauses;
  const substantiveClauses = criteriaClauses
    .map((clause) => ({ ...clause, text: stripAuthoringDirective(clause.text) }))
    .filter((clause) => clause.text && !isAuthoringDirectiveOnly(clause.text) && !isInterrogativeClause(clause.text));
  if (substantiveClauses.length === 0) {
    const derivedAction = deriveIntentActionPhrase(requestText);
    if (derivedAction) substantiveClauses.push({ text: derivedAction, explicit: false });
  }
  const acceptanceCriteria = [...new Set(
    substantiveClauses.map((clause) => toEarsCriterion(clause.text)).filter(Boolean)
  )];
  const steps = substantiveClauses.map((clause) => ({
    text: clause.text,
    doneWhen: `the requested outcome is verified for: ${clause.text}`,
  }));
  const anchor = requestInline || title;
  const mentionedFiles = [...new Set(
    requestText.match(/[\w./-]+\.(?:cjs|mjs|js|ts|md|json)\b/g) || []
  )];
  return {
    title,
    description: requestText,
    goal: requestText,
    why: `Requested directly by the user: ${requestText}`,
    userVisibleChange: `The user-visible outcome requested: ${requestText}`,
    scope: `The user request described above: ${anchor}`,
    outOfScope: 'Unrelated work outside this specification is excluded.',
    humanOwnedDecisions: `Confirm the scope of the user's request: ${anchor}`,
    designIntent: `Implement the behavior requested by the user: ${anchor}`,
    steps,
    acceptanceCriteria,
    invariants: [
      `Producers: the user's request "${anchor}" is the source of the requested behavior and its acceptance criteria.`,
      `Consumers: the SCM issue created for "${anchor}" is read by the requester and later imported through sdw-spec import.`,
      `Ordering keys: acceptance criteria preserve the order of the user's requirement sentences in "${anchor}".`,
      `Legacy data: existing specifications and issues outside "${anchor}" keep their current behavior.`,
      `Multi-attempt and failure-after-success sequences: a refused or failed remote create for "${anchor}" leaves no local spec, registry row, or run state and can be retried.`,
    ],
    negativeScenarios: [
      `If the delivered change does not satisfy "${anchor}", it is incomplete and must not be reported as done.`,
      `If the remote create for "${anchor}" is refused or fails, no local specification, registry row, or run state is written.`,
    ],
    validationCommands: ['`node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>`'],
    files: mentionedFiles.length > 0
      ? mentionedFiles
      : ['No files named in the originating request.'],
  };
}

function findSpecCliScript(root) {
  const candidates = [
    path.join(__dirname, '..', '..', 'sdw-spec', 'scripts', 'sdw_spec.cjs'),
    path.join(root, 'skills', 'sdw-spec', 'scripts', 'sdw_spec.cjs'),
    path.join(root, '.agents', 'skills', 'sdw-spec', 'scripts', 'sdw_spec.cjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// Delegate to the shared sdw-spec create path in a subprocess: it renders
// the body with synthesizeCanonicalSpec(), authoring-validates it, and only
// then calls provider.createWorkItem(). The structured input travels in a
// temp JSON file under os.tmpdir(), so no workspace file is written.
function createScmIssueViaSpecCli(providerName, title, prompt, root) {
  const specScript = findSpecCliScript(root);
  if (!specScript) {
    throw new Error('sdw-spec CLI (sdw_spec.cjs) not found next to sdw-router; cannot create the remote issue through the shared path.');
  }
  const input = { ...remoteIssueInputFromPrompt(prompt, title), provider: providerName };
  const tempInput = path.join(os.tmpdir(), `sdw-issue-input-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  try {
    fs.writeFileSync(tempInput, JSON.stringify(input, null, 2), 'utf8');
    const stdout = String(execFileSync(
      process.execPath,
      [specScript, 'issue', 'create', '--input', tempInput, '--root', root, '--provider', providerName, '--json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }
    ) || '');
    const created = JSON.parse(stdout.trim() || '{}');
    if (!created || created.status === 'error' || !created.id) {
      throw new Error((created && created.error) || `sdw-spec issue create returned no item id: ${stdout.trim()}`);
    }
    return {
      id: String(created.id),
      title: created.title || title,
      url: created.url || '',
      state: created.state || '',
      created: created.reused === true ? false : (created.created === undefined ? true : Boolean(created.created)),
      reused: created.reused === true
    };
  } catch (err) {
    // A JSON error payload on stdout names the validation/provider failure.
    const stdoutText = err && err.stdout ? String(err.stdout) : '';
    try {
      const parsed = JSON.parse(stdoutText.trim());
      if (parsed && parsed.error) throw new Error(parsed.error);
    } catch (parseErr) {
      if (parseErr && parseErr.message && !/JSON|Unexpected/i.test(parseErr.message)) throw parseErr;
    }
    throw err;
  } finally {
    if (fs.existsSync(tempInput)) {
      try { fs.unlinkSync(tempInput); } catch (e) {}
    }
  }
}

// CR-001: remote creation is gated on an authoring imperative, not on any
// incidental co-occurrence of a directive word and an issue/spec noun.
// Accepted shapes: a clause-initial directive verb (with optional invocation
// or please/can-you prefix) governing issue/spec/specification within a short
// modifier span, or the same imperative as a standalone clause after a
// sentence/clause boundary. Explanatory and interrogative prompts such as
// "the spec file has an issue with the EARS criteria, explain it" do not match.
const AUTHORING_CLAUSE_RE = /^(?:[/@]?sdw-[a-z0-9_-]+\s+)?(?:(?:please|kindly)\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:create|author|draft|write|open|file|new)\s+((?:[A-Za-z0-9_-]+\s+){0,4}?)(?:spec|specification|issue)\b/i;
const AUTHORING_CLAUSE_STOPWORD_RE = /\b(?:has|have|had|is|are|was|were|be|been|being|do|does|did|will|would|should|may|might|must|explain|explains|explained|explaining|describe|describes|contain|contains|include|includes|about|with|without|regarding)\b/i;

function isSpecAuthoringPrompt(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return false;
  const clauses = text.split(/\r?\n|[.!?]+(?=\s|$)|;|,|\s+(?:and|then)\s+/i);
  for (const raw of clauses) {
    const clause = stripLeadingListMarker(raw).replace(/^[\s"'`]+/, '');
    if (!clause) continue;
    const match = clause.match(AUTHORING_CLAUSE_RE);
    if (!match) continue;
    if (AUTHORING_CLAUSE_STOPWORD_RE.test(match[1] || '')) continue;
    return true;
  }
  return false;
}

const TITLE_RELATIVE_CLAUSE_RE = /^(?:that|which|who|whom|whose|where|when|while)\s+(?:(?:must|shall|should|will|would|can|could|may|might|do|does|did|is|are|was|were|has|have|had|needs?\s+to|has\s+to|have\s+to)\b|[a-z][a-z0-9'-]*s\b)/i;

function titleFromAuthoringPrompt(prompt) {
  // CR-006: the remote issue title is single-line. Derive the subject from
  // the first non-empty line (bullet/numbering markers stripped) instead of
  // matching across newlines; newlines collapse to single spaces so a title
  // never contains \n or \r when it reaches `gh issue create --title`.
  // CR-003 (round 9): strip leading separator punctuation and never let a
  // leading relative clause form the title; fall back to the directive noun
  // phrase before the spec/issue noun.
  const text = String(prompt || '').trim().replace(/^["']|["']$/g, '');
  const firstLine = text.split(/\r?\n/).map((line) => stripLeadingListMarker(line)).find((line) => line) || '';
  const match = firstLine.match(/\b(?:spec|specification|issue)\b\s*(?:for\s+|to\s+)?(.+)$/i);
  let candidate = match && match[1].trim()
    ? match[1].trim().replace(/^[\s,;:.\-"']+/, '').replace(/^["']|["']$/g, '')
    : '';
  if (candidate && TITLE_RELATIVE_CLAUSE_RE.test(candidate)) candidate = '';
  if (!candidate) {
    const subjectMatch = firstLine.match(/\b(?:create|author|draft|write|open|file|new)\b((?:\s+[A-Za-z0-9_-]+){0,4}?)\s*(spec|specification|issue)\b/i);
    if (subjectMatch) {
      const modifiers = String(subjectMatch[1] || '').trim().replace(/^(?:a|an|the)\s+/i, '').trim();
      candidate = `${modifiers} ${subjectMatch[2]}`.trim();
    }
  }
  let title = candidate || firstLine;
  title = title.replace(
    /(?:\s*[,;:\-]\s*|\s+)(?:that|which|who|whom|whose|where|when|while)\s+(?:(?:must|shall|should|will|would|can|could|may|might|do|does|did|is|are|was|were|has|have|had|needs?\s+to|has\s+to|have\s+to)\b|[a-z][a-z0-9'-]*s\b).*$/i,
    ''
  );
  // CR-001 (round 10): strip title lead-ins and trailing separator residue
  // so a published SCM title never starts with "titled/called" or ends with
  // ".", ",", ";", ":" or a dash.
  // #261 INFO: strip leading separator punctuation (,;:.- whitespace)
  // left behind after the directive/relative strip, before and after
  // lead-in and article removal, so no ", the login spec" residue ships.
  title = title.replace(/^[\s,;:.\-"']+/, '');
  title = title.replace(/^(?:titled|called|named|title|subject)\s+/i, '');
  title = title.replace(/^[\s,;:.\-"']+/, '');
  title = title.replace(/\s+/g, ' ').replace(/^(?:a|an|the)\s+/i, '').trim();
  title = title.replace(/^[\s,;:.\-"']+/, '');
  title = title.replace(/[\s.,;:!?-]+$/, '').trim();
  if (!title) title = text.replace(/\s+/g, ' ').trim();
  title = title.slice(0, 120).trim();
  if (!title) return 'Spec';
  return title.charAt(0).toUpperCase() + title.slice(1);
}

// Actual remote creation runs only for a caller that pins the workspace
// (root and/or pre-scanned skills): an unpinned routePrompt call stays a
// pure classifier, so diagnostic/test routing never creates a real issue.
function applyActiveScmAuthoringDefault(route, prompt, options, root) {
  if (!route || route.hasError || route.isAmbiguous || route.targetSkill !== 'sdw-spec') return route;
  if (!options || (!options.root && !options.skills)) return route;
  if (!isSpecAuthoringPrompt(prompt)) return route;
  const cfg = loadWorkspaceConfig(root);
  const activeCfg = { ...cfg, projectRoot: cfg.projectRoot || root, root };
  if (!isRunOrBatchActive(activeCfg)) return route;
  const rawProvider = String(cfg.scmProvider || 'none').toLowerCase().trim();
  const provider = (rawProvider === 'github' || rawProvider === 'gh') ? 'github'
    : ((rawProvider === 'ado' || rawProvider === 'az' || rawProvider === 'azure-devops' || rawProvider === 'azure_devops') ? 'ado' : null);
  if (!provider) {
    const reason = rawProvider === 'none'
      ? 'SCM provider is disabled (none)'
      : `Unsupported SCM provider "${rawProvider}"`;
    return { ...route, notice: `${reason}; falling back to local sdw-spec.`, scmFallbackReason: reason };
  }
  const capability = checkScmCapabilitySync(provider);
  if (!capability.available) {
    return { ...route, notice: `${capability.reason}; falling back to local sdw-spec.`, scmFallbackReason: capability.reason };
  }
  try {
    const title = titleFromAuthoringPrompt(prompt);
    const created = createScmIssueViaSpecCli(provider, title, prompt, root);
    const baseOptions = (route.options && typeof route.options === 'object') ? route.options : {};
    return {
      ...route,
      reason: 'active_run_scm_issue',
      options: {
        ...baseOptions,
        target: 'scm',
        subcommand: 'issue',
        mode: 'remote',
        destination: 'scm-issue',
        provider,
        id: created.id,
        url: created.url,
        issueUrl: created.url
      },
      issue: created,
      issueUrl: created.url,
      url: created.url,
      scm: { provider, id: created.id, title: created.title, url: created.url, state: created.state, created: created.created !== false, reused: created.reused === true }
    };
  } catch (err) {
    const detail = String((err && err.message) || err || '');
    const reason = /outcome unknown/i.test(detail)
      ? `SCM issue creation outcome unknown for provider "${provider}": ${detail}`
      : `SCM issue creation failed for provider "${provider}": ${detail}`;
    // CR-002: a provider create failure is not an AC7 fallback case. Surface
    // the error and write nothing local; only disabled/unsupported/missing-CLI/
    // unauthenticated SCM routes fall back to local sdw-spec.
    return {
      ...route,
      hasError: true,
      error: reason,
      notice: `${reason}; no local specification written.`,
      scmFallbackReason: reason
    };
  }
}

/**
 * Evaluates a user prompt and determines target skill, confidence, and ambiguity status.
 */
function routePrompt(prompt, options) {
  if (!prompt || typeof prompt !== 'string') {
    return {
      matched: false,
      passThrough: true,
      error: 'Empty or invalid prompt supplied.'
    };
  }

  const root = path.resolve((options && options.root) || findProjectRoot());
  const availableSkills = (options && options.skills) || scanSkills({ root });
  const normalized = prompt.trim();
  const lower = normalized.toLowerCase();

  // 1. Explicit Invocation Check (AC6)
  // Check for patterns like /sdw-config, @sdw-spec, sdw-run
  for (const skill of availableSkills) {
    const explicitPatterns = [
      new RegExp(`(?:^|\\s)[/@]?${skill.name}\\b`, 'i'),
      new RegExp(`(?:^|\\s)@(?:skills/|\\.agents/skills/)?${skill.name}\\b`, 'i')
    ];

    if (Array.isArray(skill.invocationNames)) {
      for (const inv of skill.invocationNames) {
        if (!inv.includes('-') && !inv.includes(' ')) {
          explicitPatterns.push(new RegExp(`(?:^\\s*|\\s[/@])${inv}\\b`, 'i'));
        } else {
          explicitPatterns.push(new RegExp(`(?:^|\\s)[/@]?${inv}\\b`, 'i'));
        }
      }
    }

    for (const pat of explicitPatterns) {
      if (pat.test(lower)) {
        // Disk existence check (AC8)
        const isReadable = fs.existsSync(skill.path) && skill.hasSkillMd;
        if (!isReadable) {
          return {
            matched: true,
            targetSkill: skill.name,
            confidence: 1.0,
            reason: 'explicit_invocation',
            hasError: true,
            error: `Routed skill "${skill.name}" directory is missing or unreadable on disk at "${skill.path}". Please ensure the skill is installed under skills/, .agents/skills/, or $HOME/.agents/skills/.`
          };
        }

        const skillOpts = resolveSkillOptions(skill.name, lower);
        return applyActiveScmAuthoringDefault({
          matched: true,
          targetSkill: skill.name,
          confidence: 1.0,
          reason: 'explicit_invocation',
          skill,
          isAmbiguous: false,
          ...(skillOpts ? { options: skillOpts } : {})
        }, normalized, options, root);
      }
    }
  }

  // Also check for explicit standalone invocation words or /sdw-* / @sdw-* pattern even if not in scanned list
  const explicitSdwMatch = lower.match(/(?:^|\s)[/@](sdw-[a-zA-Z0-9_-]+)\b/);
  if (explicitSdwMatch) {
    const sdwName = explicitSdwMatch[1];
    const existing = availableSkills.find(sk => sk.name === sdwName);
    if (!existing) {
      return {
        matched: true,
        targetSkill: sdwName,
        confidence: 1.0,
        reason: 'explicit_invocation',
        hasError: true,
        error: `Routed skill "${sdwName}" directory is missing or unreadable on disk at "skills/${sdwName}", ".agents/skills/${sdwName}", or "$HOME/.agents/skills/${sdwName}". Please ensure the skill is installed.`
      };
    }
  }

  const knownExplicitSkills = ['sdw-config', 'sdw-doctor', 'sdw-spec', 'sdw-run', 'sdw-router', 'sdw-rules', 'sdw-security-checks', 'sdw-ship-pr', 'sdw-code-review', 'sdw-fixer'];
  for (const s of knownExplicitSkills) {
    if (new RegExp(`(?:^|\\s)[/@]?${s}\\b`, 'i').test(lower)) {
      // It was explicitly requested but might be missing on disk
      const existing = availableSkills.find(sk => sk.name === s);
      if (!existing) {
        return {
          matched: true,
          targetSkill: s,
          confidence: 1.0,
          reason: 'explicit_invocation',
          hasError: true,
          error: `Routed skill "${s}" directory is missing or unreadable on disk. Please ensure the skill is installed under skills/, .agents/skills/, or $HOME/.agents/skills/.`
        };
      }
    }
  }

  // Multi-specification requests belong to sdw-batch; sdw-run runs exactly one spec.
  const multiSpecRequest =
    /\b(?:multiple|several)\s+(?:specs?|specifications?)\b/.test(lower) ||
    /\b(?:specs?|specifications?)\s+queue\b/.test(lower) ||
    /\bqueue\s+(?:the\s+|these\s+)?(?:specs?|specifications?)\b/.test(lower) ||
    /\b(?:implement|run|execute|deliver|process|batch|queue)\b[^.]*\b(?:all|these|the)\s+(?:specs?|specifications?)\b/.test(lower) ||
    /\b(?:specs?|specifications?)\b[^.]*\b(?:in sequence|one by one|sequentially)\b/.test(lower);
  if (multiSpecRequest) {
    const batchSkill = availableSkills.find(s => s.name === 'sdw-batch');
    if (batchSkill) {
      return {
        matched: true,
        targetSkill: 'sdw-batch',
        confidence: 0.9,
        reason: 'multi_spec_intent',
        skill: batchSkill,
        isAmbiguous: false
      };
    }
  }

  // Project-creation requests belong to sdw-project init (Spec 00148 AC15).
  if (isProjectCreationPrompt(lower)) {
    const projectSkill = availableSkills.find(s => s.name === 'sdw-project');
    if (projectSkill) {
      return {
        matched: true,
        targetSkill: 'sdw-project',
        confidence: 0.9,
        reason: 'project_creation_intent',
        skill: projectSkill,
        isAmbiguous: false,
        options: { subcommand: 'init' }
      };
    }
  }

  // 2. Keyword & Intent Scoring (AC3, AC4, AC5)
  const scores = {};
  for (const [skillName, rules] of Object.entries(INTENT_RULES)) {
    let score = 0;
    for (const pk of rules.primaryKeywords) {
      if (lower.includes(pk)) score += 3;
    }
    for (const sk of rules.secondaryKeywords) {
      if (lower.includes(sk)) score += 1;
    }
    scores[skillName] = score;
  }

  // Find candidate matches with scores > 0
  const scoredEntries = Object.entries(scores)
    .filter(([_, score]) => score > 0)
    .sort((a, b) => b[1] - a[1]);

  // 3. Passive Non-Interference Pass-Through (AC12)
  if (scoredEntries.length === 0) {
    return {
      matched: false,
      passThrough: true,
      prompt: normalized,
      reason: 'No recognized SDW skill intent in prompt; passing through cleanly.'
    };
  }

  const topScore = scoredEntries[0][1];
  const topCandidates = scoredEntries.filter(([_, s]) => s === topScore);

  // 4. Ambiguity Resolution on Tied Confidence (AC7)
  if (topCandidates.length > 1) {
    // Determine recommended default
    // If sdw-run and sdw-spec are tied, sdw-run is recommended for implementation
    let recommendedDefault = topCandidates[0][0];
    if (topCandidates.some(c => c[0] === 'sdw-run')) {
      recommendedDefault = 'sdw-run';
    }

    const optionsList = topCandidates.map(([name]) => {
      const isRec = name === recommendedDefault;
      const desc = INTENT_RULES[name]?.recommendedOption || `Execute ${name}`;
      return isRec ? `(Recommended) ${desc}` : desc;
    });

    return {
      matched: true,
      isAmbiguous: true,
      confidence: 0.5,
      candidates: topCandidates.map(c => c[0]),
      recommendedDefault,
      clarification: {
        question: `Your request contains matching terms for multiple skills with equal confidence. How would you like to proceed?`,
        options: optionsList,
        recommendedDefault
      }
    };
  }

  // Single winning candidate
  const winningSkillName = topCandidates[0][0];
  const targetSkillInfo = availableSkills.find(s => s.name === winningSkillName);

  // Check if directory exists on disk (AC8)
  if (!targetSkillInfo || !fs.existsSync(targetSkillInfo.path) || !targetSkillInfo.hasSkillMd) {
    return {
      matched: true,
      targetSkill: winningSkillName,
      confidence: Math.min(1.0, topScore / 6),
      reason: 'intent_match',
      hasError: true,
      error: `Routed skill "${winningSkillName}" directory is missing or unreadable on disk at "${targetSkillInfo ? targetSkillInfo.path : 'skills/' + winningSkillName}". Please ensure the skill is installed under skills/, .agents/skills/, or $HOME/.agents/skills/.`
    };
  }

  const winningOpts = resolveSkillOptions(winningSkillName, lower);
  return applyActiveScmAuthoringDefault({
    matched: true,
    targetSkill: winningSkillName,
    confidence: Math.min(1.0, topScore / 6),
    reason: 'intent_match',
    skill: targetSkillInfo,
    isAmbiguous: false,
    ...(winningOpts ? { options: winningOpts } : {})
  }, normalized, options, root);
}

/**
 * Health check & diagnostic report for the router.
 */
function doctorCheck(options) {
  const root = path.resolve((options && options.root) || findProjectRoot());
  const skills = scanSkills({ root, ...options });
  const issues = [];

  const expectedSkills = ['sdw-config', 'sdw-spec', 'sdw-run', 'sdw-router'];

  if (skills.length === 0) {
    issues.push({
      severity: 'error',
      skill: 'all',
      message: 'No skills found. Neither local (skills/, .agents/skills/) nor global ($HOME/.agents/skills/) skills directories exist on disk.'
    });
  }

  for (const expected of expectedSkills) {
    const found = skills.find(s => s.name === expected);
    if (!found) {
      issues.push({
        severity: 'warning',
        skill: expected,
        message: `Expected skill "${expected}" not found in canonical skills/, consumer .agents/skills/, or global $HOME/.agents/skills/.`
      });
    } else {
      if (!found.hasSkillMd) {
        issues.push({
          severity: 'error',
          skill: expected,
          message: `Skill directory "${found.path}" is missing SKILL.md.`
        });
      }
      if (!found.readable) {
        issues.push({
          severity: 'error',
          skill: expected,
          message: `SKILL.md at "${found.skillMdPath}" could not be read or parsed.`
        });
      }
    }
  }

  return {
    passed: issues.filter(i => i.severity === 'error').length === 0,
    root,
    skillsCount: skills.length,
    skills: skills.map(s => ({
      name: s.name,
      locationType: s.locationType,
      path: s.path,
      version: s.version,
      hasSkillMd: s.hasSkillMd
    })),
    issues
  };
}

// CLI Execution Entry Point
function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const rootIndex = args.indexOf('--root');
  const customRoot = rootIndex !== -1 ? args[rootIndex + 1] : null;

  const positional = args.filter(a => !a.startsWith('--') && (rootIndex === -1 || a !== args[rootIndex + 1]));
  const subcommand = positional[0];

  if (!subcommand || subcommand === '--help' || subcommand === 'help') {
    console.log(`Spec-Driven Workflow — Router CLI (sdw-router)

Usage:
  node sdw_router.cjs <subcommand> [options]

Subcommands:
  scan                   Discover and list all installed skills in canonical, consumer, and global ($HOME/.agents/skills) directories
  route <prompt>         Analyze prompt intent, detect explicit invocations, or pass-through
  doctor                 Run router health check and diagnostic audit on skills integrity

Options:
  --root <path>          Specify custom project root (default: auto-detected)
  --json                 Output structured JSON payload
  --help                 Show this help message
`);
    process.exit(0);
  }

  if (subcommand === 'scan') {
    const skills = scanSkills({ root: customRoot });
    if (jsonMode) {
      console.log(JSON.stringify({ total: skills.length, skills }, null, 2));
    } else {
      console.log(`[sdw-router] Discovered ${skills.length} available skill(s):`);
      skills.forEach(s => {
        console.log(`  * ${s.name} (${s.locationType}) -> ${s.path} [SKILL.md: ${s.hasSkillMd ? 'YES' : 'MISSING'}]`);
      });
    }
    process.exit(0);
  }

  if (subcommand === 'route') {
    const promptText = positional.slice(1).join(' ');
    if (!promptText) {
      console.error('Error: "route" subcommand requires a prompt argument.');
      process.exit(1);
    }

    // The CLI is a workspace-aware entry point: pin the resolved workspace so
    // active run/batch detection and SCM config load from the real project
    // when --root is omitted. Library callers that pass no root/skills remain
    // pure classifiers (see applyActiveScmAuthoringDefault).
    const result = routePrompt(promptText, { root: customRoot || findProjectRoot() });
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.hasError) {
        console.error(`[sdw-router] Error: ${result.error}`);
        process.exit(1);
      } else if (result.passThrough) {
        console.log(`[sdw-router] Pass-through: No SDW workflow intent detected. Standard execution allowed.`);
      } else if (result.isAmbiguous) {
        console.log(`[sdw-router] Ambiguous Intent Detected: Candidates [${result.candidates.join(', ')}]`);
        console.log(`  Question: ${result.clarification.question}`);
        result.clarification.options.forEach((opt, idx) => console.log(`  ${idx + 1}. ${opt}`));
      } else {
        console.log(`[sdw-router] Routing intent to "${result.targetSkill}" (confidence: ${result.confidence.toFixed(2)}, reason: ${result.reason})`);
      }
    }
    process.exit(result.hasError ? 1 : 0);
  }

  if (subcommand === 'doctor') {
    const report = doctorCheck({ root: customRoot });
    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`[sdw-router doctor] Audit completed. Skills discovered: ${report.skillsCount}`);
      report.skills.forEach(s => {
        console.log(`  - ${s.name} [${s.locationType}]: ${s.path}`);
      });
      if (report.issues.length > 0) {
        console.log('\nIssues detected:');
        report.issues.forEach(i => {
          console.log(`  [${i.severity.toUpperCase()}] ${i.skill}: ${i.message}`);
        });
      } else {
        console.log('\nRouter health check: ALL CHECKS PASSED.');
      }
    }
    process.exit(report.passed ? 0 : 1);
  }

  console.error(`Unknown subcommand: "${subcommand}". Use --help for usage instructions.`);
  process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  findProjectRoot,
  parseFrontmatter,
  scanSkills,
  routePrompt,
  doctorCheck,
  isRunOrBatchActive,
  remoteIssueInputFromPrompt,
  INTENT_RULES
};
