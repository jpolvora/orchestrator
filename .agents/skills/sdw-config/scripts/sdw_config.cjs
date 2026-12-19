#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

let llmConfigHelper = null;
try {
  llmConfigHelper = require('./llm_config.cjs');
} catch (_) {
  llmConfigHelper = null;
}

const configDefaults = require('./config_defaults.cjs');

const LLM_ROLES = (llmConfigHelper && llmConfigHelper.LLM_ROLES) || ['orch', 'implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
const VALID_LLM_EFFORTS = (llmConfigHelper && llmConfigHelper.VALID_EFFORTS) || ['low', 'medium', 'high', 'xhigh', 'max', 'default'];

// Spec 00133 AC6: the harness.adapter enum is driven by the one adapter
// registry in sdw-run (VALID_ADAPTERS: 'auto' sentinel, canonical ids, then
// aliases, all in registry order). The literal fallback only covers a
// standalone sdw-config install without its sibling sdw-run skill.
let harnessAdaptersFromRegistry = null;
try {
  const harnessAdapters = require('../../sdw-run/scripts/harness_adapters.cjs');
  if (harnessAdapters && Array.isArray(harnessAdapters.VALID_ADAPTERS) && harnessAdapters.VALID_ADAPTERS.length > 0) {
    harnessAdaptersFromRegistry = [...harnessAdapters.VALID_ADAPTERS];
  }
} catch (_) {
  harnessAdaptersFromRegistry = null;
}
const HARNESS_ADAPTERS = harnessAdaptersFromRegistry || [
  'auto',
  'antigravity', 'dsh', 'claude-code', 'cursor-sdk', 'cursor', 'opencode', 'muse', 'generic',
  'agy', 'deepseek-harness', 'claude', 'cursor-sdk-engine', 'cursor-cli', 'grok', 'opencode2', 'meta-muse', 'unknown'
];

function resolveLlmConfig(a, b) {
  if (llmConfigHelper && typeof llmConfigHelper.resolveLlmConfig === 'function') {
    return llmConfigHelper.resolveLlmConfig(a, b);
  }
  // Minimal fallback when the dedicated helper is unavailable.
  let config;
  let role;
  if (typeof a === 'string' && b && typeof b === 'object') { role = a; config = b; }
  else if (a && typeof a === 'object' && typeof b === 'string') { config = a; role = b; }
  else { throw new Error('resolveLlmConfig requires (config, role) or (role, config).'); }
  const section = (config && config.llmConfig) || {};
  const explicit = section[role];
  if (typeof explicit === 'string' && explicit.trim()) return { model: explicit.trim(), effort: null, source: 'llmConfig' };
  if (explicit && typeof explicit === 'object' && typeof explicit.model === 'string' && explicit.model.trim()) {
    return { model: explicit.model.trim(), effort: explicit.effort || null, source: 'llmConfig' };
  }
  return { model: 'current', effort: null, source: 'current' };
}

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

function hasConfigPath(object, dotted) {
  return dotted.split('.').every((key) => {
    if (!object || typeof object !== 'object' || !Object.prototype.hasOwnProperty.call(object, key)) {
      return false;
    }
    object = object[key];
    return true;
  });
}

// Returns a deep copy with every schema-defaulted property removed so
// fillDefaults materializes the schema value instead of a drifted table value.
function withoutSchemaDefaults(config, schema) {
  const clone = JSON.parse(JSON.stringify(config));
  for (const [keyPath] of configDefaults.collectDefaults(schema)) {
    const keys = keyPath.split('.');
    const leaf = keys.pop();
    let node = clone;
    for (const key of keys) {
      if (!node || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, key)) {
        node = null;
        break;
      }
      node = node[key];
    }
    if (node && typeof node === 'object') delete node[leaf];
  }
  return clone;
}

function isPathInside(childPath, parentPath) {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// Spec 00157 fix CR-003: lexical isPathInside misses symlinked parents and
// symlinked targets. Resolve the nearest existing ancestor (lstat-based, so a
// dangling symlink itself counts as existing) then follow readlink chains
// relative to the link directory (bounded); a dangling final target is
// anchored to its nearest existing ancestor. Refuses when the resolved
// location escapes root; an inside-root dangling link stays allowed.
function isRealPathInside(childPath, parentPath) {
  try {
    const parentReal = fs.realpathSync(path.resolve(parentPath));
    const childAbs = path.resolve(childPath);
    const existsNoFollow = (p) => { try { fs.lstatSync(p); return true; } catch (_) { return false; } };
    let probe = childAbs;
    while (!existsNoFollow(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    let probeReal = null;
    let cur = probe;
    for (let i = 0; i < 20; i++) {
      let st;
      try { st = fs.lstatSync(cur); } catch (_) { return false; }
      if (!st.isSymbolicLink()) { probeReal = fs.realpathSync(cur); break; }
      const linkDir = path.dirname(cur);
      let linkDirReal = linkDir;
      try { linkDirReal = fs.realpathSync(linkDir); } catch (_) { /* keep lexical when parent is missing */ }
      cur = path.resolve(linkDirReal, fs.readlinkSync(cur));
      if (existsNoFollow(cur)) {
        if (i === 19) return false;
        continue;
      }
      let anchor = cur;
      while (!existsNoFollow(anchor) && path.dirname(anchor) !== anchor) anchor = path.dirname(anchor);
      probeReal = path.join(fs.realpathSync(anchor), path.relative(anchor, cur));
      break;
    }
    if (probeReal === null) return false;
    const resolved = path.resolve(probeReal, path.relative(probe, childAbs));
    const rel = path.relative(parentReal, resolved);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (_) {
    return false;
  }
}

// Spec 00157 fix CR-002 round-3: resolve symlinked parent segments during
// creation. A dangling symlink counts as existing for the deepest-prefix
// search, and fs.realpathSync resolves every intermediate parent (not just
// the leaf), so a dangling linkdir -> docs (docs absent) maps to
// <root>/docs/<rest>. Repeats to a fixpoint (bounded); returns the
// inside-root absolute write target, or null when it escapes (refuse).
function resolveDanglingInsideTarget(targetAbs, targetRoot) {
  try {
    const rootReal = fs.realpathSync(path.resolve(targetRoot));
    const existsNoFollow = (p) => { try { fs.lstatSync(p); return true; } catch (_) { return false; } };
    let cur = path.resolve(targetAbs);
    for (let outer = 0; outer < 20; outer++) {
      let probe = cur;
      while (!existsNoFollow(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
      let probeReal;
      try {
        probeReal = fs.realpathSync(probe);
      } catch (_) {
        let c = probe;
        for (let i = 0; i < 20; i++) {
          let st;
          try { st = fs.lstatSync(c); } catch (_) { break; }
          if (!st.isSymbolicLink()) break;
          const linkDir = path.dirname(c);
          let linkDirReal = linkDir;
          try { linkDirReal = fs.realpathSync(linkDir); } catch (_) { /* keep lexical when parent is missing */ }
          c = path.resolve(linkDirReal, fs.readlinkSync(c));
        }
        let anchor = c;
        while (!existsNoFollow(anchor) && path.dirname(anchor) !== anchor) anchor = path.dirname(anchor);
        probeReal = path.join(fs.realpathSync(anchor), path.relative(anchor, c));
      }
      const next = path.resolve(probeReal, path.relative(probe, cur));
      if (next === cur) {
        cur = next;
        break;
      }
      cur = next;
    }
    const rel = path.relative(rootReal, cur);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return cur;
    return null;
  } catch (_) {
    return null;
  }
}

// Resolves sandboxDir with {projectRoot}, {skillsRoot}, and {temp} tokens and
// enforces the placement rule: the default location lives inside the project,
// every custom location must live outside it.
function resolveSandboxPath(root, rawValue, skillsRoot) {
  const projectRoot = path.resolve(root);
  const normalizedRoot = normalizePath(projectRoot);
  const normalizedSkills = skillsRoot ? normalizePath(path.resolve(skillsRoot)) : normalizedRoot;
  const value = typeof rawValue === 'string' && rawValue.trim() ? rawValue.trim() : '{projectRoot}/.sdw/sandbox';
  const expanded = value
    .replace(/\{projectRoot\}/g, normalizedRoot)
    .replace(/\{skillsRoot\}/g, normalizedSkills)
    .replace(/\{temp\}/g, normalizePath(os.tmpdir()));
  const resolved = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(projectRoot, expanded);
  const defaultPath = path.resolve(projectRoot, '.sdw', 'sandbox');
  const normalizeCompare = (value) => (process.platform === 'win32'
    ? path.resolve(value).toLowerCase()
    : path.resolve(value));
  const samePath = normalizeCompare(resolved) === normalizeCompare(defaultPath);
  const sameAsRoot = normalizeCompare(resolved) === normalizeCompare(projectRoot);
  if (!samePath && (sameAsRoot || isPathInside(resolved, projectRoot))) {
    throw new Error(`sandboxDir must resolve outside the project root unless it is the default "{projectRoot}/.sdw/sandbox" (resolved: ${normalizePath(resolved)}). Use "{temp}/sdw-sandbox" or an absolute path outside the repository.`);
  }
  return resolved;
}

function findProjectRoot(startDir) {
  let curr = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(curr, '.sdw'))) {
      return curr;
    }
    if (fs.existsSync(path.join(curr, '.git'))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return path.resolve(startDir || process.cwd());
}

function hasSdwSkills(dir) {
  if (!dir) return false;
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) return false;
    const entries = fs.readdirSync(dir);
    return entries.some(e => {
      if (!e.startsWith('sdw-')) return false;
      try {
        const skillDir = path.join(dir, e);
        return fs.statSync(skillDir).isDirectory() && fs.existsSync(path.join(skillDir, 'SKILL.md'));
      } catch (err) {
        return false;
      }
    });
  } catch (e) {
    return false;
  }
}

function findEnclosingSkillsDir(startDir) {
  if (!startDir) return null;
  let curr = path.resolve(startDir);
  while (true) {
    const base = path.basename(curr);
    if (base === 'skills') {
      if (hasSdwSkills(curr)) return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function detectSkillsMode(skillsPath, targetRoot, homeDir) {
  const normSkills = normalizePath(skillsPath);
  const root = targetRoot ? normalizePath(path.resolve(targetRoot)) : normalizePath(findProjectRoot(process.cwd()));
  if (normSkills === `${root}/skills`) return 'canonical';
  if (normSkills === `${root}/.agents/skills`) return 'local';
  const home = normalizePath(homeDir || os.homedir());
  const globalSkills = home ? normalizePath(path.join(home, '.agents', 'skills')) : '';
  if (globalSkills && (normSkills === globalSkills || normSkills.startsWith(`${globalSkills}/`))) return 'global';
  return 'local';
}

function resolveSkillsRoot(options = {}) {
  // 1. Explicit CLI / options override or environment variable (AC2)
  const explicit = options.skillsRoot || process.env.SDW_SKILLS_ROOT;
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    const norm = normalizePath(path.resolve(explicit.trim()));
    if (!hasSdwSkills(norm)) {
      return {
        skillsRoot: norm,
        mode: 'unknown',
        exists: false,
        error: `Configured skillsRoot is not a valid SDW skills directory: ${norm}`
      };
    }
    return {
      skillsRoot: norm,
      mode: detectSkillsMode(norm, options.root, options.homeDir),
      exists: true
    };
  }

  const targetRoot = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());

  // 2. Project-local canonical skills directory: {projectRoot}/skills (AC2, AC3)
  const canonicalDir = path.join(targetRoot, 'skills');
  if (!options.ignoreLocal && fs.existsSync(canonicalDir) && hasSdwSkills(canonicalDir)) {
    return {
      skillsRoot: normalizePath(canonicalDir),
      mode: 'canonical',
      exists: true
    };
  }

  // 3. Project-local consumer skills directory: {projectRoot}/.agents/skills (AC2, AC3)
  const consumerDir = path.join(targetRoot, '.agents', 'skills');
  if (!options.ignoreLocal && fs.existsSync(consumerDir) && hasSdwSkills(consumerDir)) {
    return {
      skillsRoot: normalizePath(consumerDir),
      mode: 'local',
      exists: true
    };
  }

  // 4. Enclosing directory of caller/executing script (AC2)
  const callerDir = options.callerDir !== undefined ? options.callerDir : __dirname;
  if (callerDir && !options.ignoreCaller) {
    const enclosing = findEnclosingSkillsDir(callerDir);
    if (enclosing && fs.existsSync(enclosing)) {
      return {
        skillsRoot: normalizePath(enclosing),
        mode: detectSkillsMode(enclosing, targetRoot, options.homeDir),
        exists: true
      };
    }
  }

  // 5. Global user directory: $HOME/.agents/skills (AC2, AC4)
  const home = options.homeDir || os.homedir();
  if (home) {
    const globalDir = path.join(home, '.agents', 'skills');
    if (fs.existsSync(globalDir) && hasSdwSkills(globalDir)) {
      return {
        skillsRoot: normalizePath(globalDir),
        mode: 'global',
        exists: true
      };
    }
  }

  return null;
}

function parseArgs(args) {
  const result = {
    subcommand: null,
    root: null,
    skillsRoot: null,
    models: null,
    force: false,
    json: false,
    key: null,
    executor: null,
    file: null,
    unknownFlags: []
  };

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--force') {
      result.force = true;
    } else if (arg === '--json') {
      result.json = true;
    } else if (arg === '--root') {
      result.root = args[++i];
    } else if (arg === '--skills-root') {
      result.skillsRoot = args[++i];
    } else if (arg === '--models') {
      result.models = args[++i];
    } else if (arg === '--key') {
      result.key = args[++i];
    } else if (arg === '--executor') {
      result.executor = args[++i];
    } else if (arg === '--file') {
      result.file = args[++i];
    } else if (arg.startsWith('--root=')) {
      result.root = arg.slice(7);
    } else if (arg.startsWith('--skills-root=')) {
      result.skillsRoot = arg.slice(14);
    } else if (arg.startsWith('--models=')) {
      result.models = arg.slice(9);
    } else if (arg.startsWith('--key=')) {
      result.key = arg.slice(6);
    } else if (arg.startsWith('--executor=')) {
      result.executor = arg.slice(11);
    } else if (arg.startsWith('--file=')) {
      result.file = arg.slice(7);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      result.unknownFlags.push(arg);
    }
  }

  result.subcommand = positional[0] || null;
  return result;
}

// Branching presets (spec 00040). A preset describes the relationship between a
// work lane (where feature branches start) and an integration lane (where the
// pull request merges); every explicit `branching` key overrides the preset.
const BRANCHING_PRESETS = {
  trunk: {
    workBranch: null,
    integrationBranch: null,
    updateWorkBranch: false,
    syncWorkBranchAfterMerge: false
  },
  github: {
    mirrorWorkToIntegration: true,
    workBranch: null,
    integrationBranch: null,
    updateWorkBranch: true,
    syncWorkBranchAfterMerge: true
  },
  develop: {
    workBranch: 'develop',
    integrationBranch: null,
    updateWorkBranch: true,
    syncWorkBranchAfterMerge: true
  },
  gitflow: {
    workBranch: 'develop',
    integrationBranch: 'develop',
    updateWorkBranch: true,
    syncWorkBranchAfterMerge: true
  },
  gitlab: {
    mirrorWorkToIntegration: true,
    workBranch: null,
    integrationBranch: null,
    updateWorkBranch: true,
    syncWorkBranchAfterMerge: true
  }
};

const BRANCHING_DEFAULTS = {
  strategy: 'trunk',
  featurePrefix: 'feature/',
  workBranch: null,
  integrationBranch: null,
  updateWorkBranch: false,
  syncWorkBranchAfterMerge: false,
  pushSyncedWorkBranch: false
};

// Expands the configured preset and applies explicit overrides. `source` records
// whether the strategy came from `.sdw/config.json` ("config") or the default
// preset ("default").
function resolveBranching(config) {
  // `loadConfig` exposes the unmerged file contents as `raw`; prefer it so the
  // scaffolded default block is not mistaken for an explicit configuration.
  const hasRaw = config && typeof config === 'object' && config.raw && typeof config.raw === 'object';
  const rawBranching = hasRaw ? config.raw.branching : undefined;
  const configured = hasRaw
    ? rawBranching
    : (config && typeof config === 'object' && !Array.isArray(config) ? config.branching : undefined);
  const branching = configured && typeof configured === 'object' && !Array.isArray(configured) ? configured : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(branching, key);
  const strategy = has('strategy') ? branching.strategy : BRANCHING_DEFAULTS.strategy;
  if (typeof strategy !== 'string' || !Object.prototype.hasOwnProperty.call(BRANCHING_PRESETS, strategy)) {
    throw new Error(`Unknown branching.strategy "${strategy}". Allowed: ${Object.keys(BRANCHING_PRESETS).join(', ')}.`);
  }
  const preset = BRANCHING_PRESETS[strategy];
  const integrationBranch = has('integrationBranch') ? branching.integrationBranch : preset.integrationBranch;
  const workBranch = has('workBranch')
    ? branching.workBranch
    : (preset.mirrorWorkToIntegration ? integrationBranch : preset.workBranch);
  const isScaffoldedDefault = hasRaw
    && rawBranching
    && rawBranching.strategy === 'trunk'
    && (rawBranching.workBranch === null || rawBranching.workBranch === undefined)
    && (rawBranching.integrationBranch === null || rawBranching.integrationBranch === undefined)
    && !rawBranching.updateWorkBranch
    && !rawBranching.syncWorkBranchAfterMerge
    && !rawBranching.pushSyncedWorkBranch;
  return {
    strategy,
    source: isScaffoldedDefault ? 'default' : (has('strategy') ? 'config' : 'default'),
    mirrorWorkToIntegration: Boolean(preset.mirrorWorkToIntegration),
    workBranch,
    integrationBranch,
    featurePrefix: has('featurePrefix') ? branching.featurePrefix : BRANCHING_DEFAULTS.featurePrefix,
    updateWorkBranch: has('updateWorkBranch') ? branching.updateWorkBranch : preset.updateWorkBranch,
    syncWorkBranchAfterMerge: has('syncWorkBranchAfterMerge') ? branching.syncWorkBranchAfterMerge : preset.syncWorkBranchAfterMerge,
    pushSyncedWorkBranch: has('pushSyncedWorkBranch') ? branching.pushSyncedWorkBranch : BRANCHING_DEFAULTS.pushSyncedWorkBranch
  };
}

const DEFAULT_CONFIG = {
  $schema: './config.schema.json',
  specsDir: '{projectRoot}/.sdw/specs',
  enableTestingFeatures: false,
  scoreMin: 9,
  scoring: {
    judgeMode: 'subagent',
    judgeTimeoutMs: 600000,
    judgeCommand: null,
    judgeModel: null,
    judgeProvider: null,
    judgeEffort: null,
    judgeApiEndpoint: null,
    judgeCriticity: 'strict'
  },
  codeReview: {
    mode: 'subagent',
    maxIterations: 5,
    command: null,
    model: null,
    effort: null
  },
  scmCodeReviewEnabled: false,
  pushDelivery: false,
  autoCleanUpFeatureBranchesAfterMergedPR: false,
  automation: {
    autoShip: false,
    autoMerge: false
  },
  changelogEnabled: true,
  changelogFile: '{projectRoot}/CHANGELOG.md',
  constitution: {
    enabled: false,
    file: '{specsDir}/constitution.md',
    areasDir: '{fileDir}/constitution',
    splitLines: 300
  },
  stateDir: '{projectRoot}/.sdw/state',
  sandboxDir: '{projectRoot}/.sdw/sandbox',
  skillsRoot: '{projectRoot}/skills',
  autoResolveGaps: true,
  securityChecksEnabled: false,
  useWorktrees: false,
  enableParallelDAG: false,
  parallelDagMinAcs: 6,
  turboBatch: 'off',
  turboGuardrailMaxAcs: 15,
  turboGuardrailMaxTargetFiles: 6,
  useFeatureBranches: false,
  branching: {
    strategy: 'trunk',
    featurePrefix: 'feature/',
    workBranch: null,
    integrationBranch: null,
    updateWorkBranch: false,
    syncWorkBranchAfterMerge: false,
    pushSyncedWorkBranch: false
  },
  scmProvider: 'none',
  implementation: {
    mode: 'subagent',
    command: null,
    timeoutMs: 1800000,
    segregateTests: true,
    testPatterns: ['tests/**', '**/*.test.*', '**/*.spec.*'],
    envAllowlist: ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'LANG', 'LC_ALL']
  },
  verification: {
    buildCommand: null,
    testCommand: null,
    testScope: 'affected',
    affectedTestCommand: null,
    timeoutMs: 600000
  },
  dag: {
    maxUnits: 5,
    maxAcsPerUnit: 5,
    maxFilesPerUnit: 3
  },
  requiredBuild: false,
  runAllTests: false,
  prePrCommand: '',
  prePrInstructions: '',
  prePrDiscovery: 'block',
  reviewFixCommand: '',
  maxPreemptions: 3,
  retro: {
    enabled: false,
    followUp: 'none',
    candidateMode: 'none',
    candidateModel: null,
    candidateEffort: null,
    transcripts: []
  },
  memory: {
    backends: { wsMemo: true, traps: true, files: true, constitution: true, history: true }
  },
  harness: {
    adapter: 'auto',
    subagent: {
      defaultModel: 'flash',
      defaultEffort: 'low'
    },
    effortVariants: {}
  }
};

const DEFAULT_SCHEMA = {
  "$schema": "http://json-schema.org/draft-07/schema#",
  "$id": "https://spec-driven-workflow.org/schemas/config.schema.json",
  "title": "SDW Configuration Schema",
  "description": "Configuration schema for Spec-Driven Workflow (.sdw/config.json).",
  "type": "object",
  "required": ["specsDir"],
  "properties": {
    "$schema": {
      "type": "string",
      "description": "Relative path or URL to the JSON schema definition file."
    },
    "specsDir": {
      "type": "string",
      "description": "Path to the directory containing feature specifications. Supports tokens {projectRoot} and {skillsRoot}.",
      "default": "{projectRoot}/.sdw/specs"
    },
    "enableTestingFeatures": {
      "type": "boolean",
      "description": "Global master toggle for testing features. When false, test generation, test execution, test runner gates, and test segregation agents are disabled.",
      "default": false
    },
    "automation": {
      "type": "object",
      "description": "Opt-in autonomous delivery. When both flags are true, Step 8 ships, converges, and merges in the same invocation; any failing gate still blocks delivery.",
      "properties": {
        "autoShip": {
          "type": "boolean",
          "description": "Allow Step 8 to push and poll the pull request without an operator round trip.",
          "default": false
        },
        "autoMerge": {
          "type": "boolean",
          "description": "Allow Step 8 to merge the pull request once every gate and review thread is clear.",
          "default": false
        }
      },
      "additionalProperties": false
    },
    "scoreMin": {
      "type": "integer",
      "description": "Minimum conformance score (0-10) required before creating delivery commits.",
      "minimum": 0,
      "maximum": 10,
      "default": 9
    },
    "scoring": {
      "type": "object",
      "description": "Configuration for Step 5 LLM-judge conformance scoring (Spec 027).",
      "properties": {
        "judgeMode": {
          "type": "string",
          "enum": ["subagent", "command", "host"],
          "default": "subagent",
          "description": "Execution mode for Step 5 conformance scoring judge. Allowed: subagent (default), command, host."
        },
        "judgeTimeoutMs": {
          "type": ["integer", "null"],
          "default": 600000,
          "description": "Timeout in milliseconds for judge evaluation before failing closed."
        },
        "judgeCommand": {
          "type": ["string", "null"],
          "default": null,
          "description": "Optional command that judges conformance and writes the verdict JSON. Supports {promptFile}, {verdictFile}, {diffFile}, {criteriaFile}, {slug}, {targetRoot}. When null, the current agent model instance judges and submits the verdict via 'score submit'."
        },
        "judgeModel": {
          "type": ["string", "null"],
          "default": null,
          "description": "Judge model identifier passed to the judge command or the host agent."
        },
        "judgeProvider": {
          "type": ["string", "null"],
          "default": null,
          "description": "Judge provider identifier passed to the judge command or the host agent."
        },
        "judgeEffort": {
          "type": ["string", "null"],
          "default": null,
          "description": "Judge reasoning-effort hint passed to the judge command or the host agent."
        },
        "judgeApiEndpoint": {
          "type": ["string", "null"],
          "default": null,
          "description": "Judge API endpoint passed to the judge command or the host agent."
        },
        "judgeCriticity": {
          "type": "string",
          "enum": ["permissive", "strict", "perfectionist"],
          "default": "strict",
          "description": "Judge strictness: permissive credits partial attempts, strict requires the demanded behaviour, perfectionist requires complete implementation with verification."
        }
      },
      "additionalProperties": false
    },
    "codeReview": {
      "type": "object",
      "properties": {
        "mode": {
          "type": "string",
          "enum": ["subagent", "cli", "command"],
          "default": "subagent",
          "description": "Execution mode for Step 7 code review: subagent (default), cli, or command."
        },
        "maxIterations": {
          "type": "integer",
          "minimum": 1,
          "default": 5,
          "description": "Maximum number of review-and-fix iterations."
        },
        "command": {
          "type": ["string", "null"],
          "default": null,
          "description": "Custom command to execute when codeReview.mode is 'command'."
        },
        "model": {
          "type": ["string", "null"],
          "default": null,
          "description": "Optional model override for reviewer subagent."
        },
        "effort": {
          "type": ["string", "null"],
          "default": null,
          "description": "Optional reasoning effort hint for reviewer subagent."
        }
      },
      "additionalProperties": false
    },
    "scmCodeReviewEnabled": {
      "type": "boolean",
      "description": "Enable remote pull request review polling loop and automated review comment resolution.",
      "default": false
    },
    "pushDelivery": {
      "type": "boolean",
      "description": "Automatically push the delivery commit and branch to remote origin upon workflow completion.",
      "default": false
    },
    "autoCleanUpFeatureBranchesAfterMergedPR": {
      "type": "boolean",
      "description": "When true, delete the PR head feature branch (remote and local) after the PR is observed MERGED and the post-merge branch sync succeeded. Protected branches are never deleted.",
      "default": false
    },
    "changelogEnabled": {
      "type": "boolean",
      "description": "Enable appending delivery records to the project changelog. When false, sdw-changelog exits 0 with 'skipped: disabled' and writes nothing.",
      "default": true
    },
    "changelogFile": {
      "type": "string",
      "description": "Path to the project changelog. Supports the {projectRoot} token; the resolved path must stay inside the project root.",
      "default": "{projectRoot}/CHANGELOG.md"
    },
    "constitution": {
      "type": "object",
      "description": "Optional auto-maintained Product Constitution (spec 00089), owned by the sdw-project skill. Off by default; while disabled every entry point is a no-op exit 0.",
      "properties": {
        "enabled": {
          "type": "boolean",
          "description": "Master toggle for the Product Constitution. When false or absent, sdw-project update/bootstrap/check and the delivery hook write nothing and exit 0.",
          "default": false
        },
        "file": {
          "type": "string",
          "description": "Path to the constitution router file. Supports {projectRoot}, {specsDir} and {fileDir} tokens; the resolved path must stay inside the project root.",
          "default": "{specsDir}/constitution.md"
        },
        "areasDir": {
          "type": "string",
          "description": "Directory of area-<slug>.md subfiles. Supports {projectRoot}, {specsDir} and {fileDir} tokens ({fileDir} is the router file directory); the resolved path must stay inside the project root. When absent it derives from the router file directory.",
          "default": "{fileDir}/constitution"
        },
        "splitLines": {
          "type": "integer",
          "description": "Router line count above which full area content moves to area subfiles and only summaries and links stay in the router.",
          "default": 300
        }
      },
      "additionalProperties": false
    },
    "stateDir": {
      "type": "string",
      "description": "Path to the directory storing run session state files. Supports tokens {projectRoot} and {skillsRoot}.",
      "default": "{projectRoot}/.sdw/state"
    },
    "sandboxDir": {
      "type": "string",
      "description": "Path to the directory that holds sandbox clones created by sdw-run --sandbox. Defaults to {projectRoot}/.sdw/sandbox; any other value must resolve outside the project root. Supports tokens {projectRoot}, {skillsRoot}, and {temp}.",
      "default": "{projectRoot}/.sdw/sandbox"
    },
    "skillsRoot": {
      "type": "string",
      "description": "Path to the active skills directory. Supports tokens {projectRoot} and {skillsRoot}."
    },
    "autoResolveGaps": {
      "type": "boolean",
      "description": "Automatically apply recommended defaults for unhandled grilling gaps when running non-interactively.",
      "default": true
    },
    "securityChecksEnabled": {
      "type": "boolean",
      "description": "Enable pre-commit secrets and credentials leak scanning.",
      "default": false
    },
    "useWorktrees": {
      "type": "boolean",
      "description": "Enable per-task isolated git worktrees under .sdw/worktrees/{runId}/ for implementation.mode: command.",
      "default": false
    },
    "enableParallelDAG": {
      "type": "boolean",
      "description": "Enable parallel DAG dispatch of co-dispatchable tasks in a wave. When absent or false, Step 4 dispatches one task at a time with execMode sequential.",
      "default": false
    },
    "parallelDagMinAcs": {
      "type": "integer",
      "minimum": 0,
      "description": "Minimum acceptance-criteria count for parallel DAG planning. Below this threshold the planner skips parallel calculation and plans sequentially with reason small-work. Absent resolves to 6.",
      "default": 6
    },
    "turboBatch": {
      "type": "string",
      "enum": ["auto", "on", "off"],
      "description": "sdw-batch turbo selection (spec 00142): auto runs small items on the sdw-run turbo short path, on forces turbo for every item, off (default when absent) keeps every item on the full path. A batch --turbo switch overrides this value for that batch.",
      "default": "off"
    },
    "turboGuardrailMaxAcs": {
      "type": "integer",
      "minimum": 0,
      "description": "Turbo size guardrail: maximum acceptance criteria for the sdw-run turbo short path, enforced by batch auto selection (sdw-batch) and the unforced single-run --turbo refusal (sdw-run). Absent or null resolves to 15; 0 is allowed and means no positive-AC specification fits.",
      "default": 15
    },
    "turboGuardrailMaxTargetFiles": {
      "type": "integer",
      "minimum": 0,
      "description": "Turbo size guardrail: maximum resolved target files for the sdw-run turbo short path, enforced by batch auto selection (sdw-batch) and the unforced single-run --turbo refusal (sdw-run). Absent or null resolves to 6; 0 is allowed and means no specification with a target file fits.",
      "default": 6
    },
    "useFeatureBranches": {
      "type": "boolean",
      "description": "Automatically create and activate an isolated feature branch derived from specification slug.",
      "default": false
    },
    "branching": {
      "type": "object",
      "description": "Branch lane model (spec 00040): the work lane is where feature branches start and where the repository returns after delivery; the integration lane is where the pull request merges. `strategy` selects a preset and every explicit key overrides that preset.",
      "properties": {
        "strategy": {
          "type": "string",
          "enum": ["trunk", "github", "develop", "gitflow", "gitlab"],
          "default": "trunk",
          "description": "Preset: trunk (feature branches start from the checked-out branch), github (work lane mirrors the integration lane), develop (feature branches start from develop; pull requests target the auto-detected integration branch), gitflow (feature branches start from develop and pull requests merge into develop), gitlab (work lane mirrors the integration lane; promotions between environment lanes stay manual)."
        },
        "featurePrefix": {
          "type": "string",
          "default": "feature/",
          "description": "Prefix for the feature branch name: {branching.featurePrefix}{specSlug}."
        },
        "workBranch": {
          "type": ["string", "null"],
          "default": null,
          "description": "Branch where feature branches start and where the repository returns after delivery. null uses the checked-out branch; the github and gitlab presets mirror integrationBranch."
        },
        "integrationBranch": {
          "type": ["string", "null"],
          "default": null,
          "description": "Branch that receives the pull request merge. null means auto: the repository default branch resolved from origin/HEAD."
        },
        "updateWorkBranch": {
          "type": "boolean",
          "default": false,
          "description": "Fetch origin and fast-forward the work branch before creating the feature branch."
        },
        "syncWorkBranchAfterMerge": {
          "type": "boolean",
          "default": false,
          "description": "After the pull request merges, fast-forward the work branch to the integration branch."
        },
        "pushSyncedWorkBranch": {
          "type": "boolean",
          "default": false,
          "description": "Push the synchronized work branch to origin after the post-merge fast-forward."
        }
      },
      "additionalProperties": false
    },
    "scmProvider": {
      "type": "string",
      "enum": ["none", "ado", "github"],
      "default": "none",
      "description": "Configured SCM provider for issues, work items, and pull requests. Allowed: none, ado, github."
    },
    "implementation": {
      "type": "object",
      "description": "Configuration for task implementation execution in Step 4.",
      "properties": {
        "mode": {
          "type": "string",
          "enum": ["subagent", "command"],
          "default": "subagent",
          "description": "Implementation execution mode: subagent (sequential host-dispatched workers, one task at a time) or command (automated subprocess per task)."
        },
        "command": {
          "type": ["string", "null"],
          "default": null,
          "description": "Command to execute when implementation.mode is command."
        },
        "timeoutMs": {
          "type": "integer",
          "default": 1800000,
          "description": "Execution timeout in milliseconds for command mode."
        },
        "segregateTests": {
          "type": "boolean",
          "default": true,
          "description": "When true, decompose testable requirement units into paired test-authoring and implementation tasks with mutually exclusive scope fences."
        },
        "testPatterns": {
          "type": "array",
          "items": { "type": "string" },
          "default": ["tests/**", "**/*.test.*", "**/*.spec.*"],
          "description": "Glob patterns identifying test files for test segregation scope fences and validation."
        },
        "envAllowlist": {
          "type": "array",
          "items": { "type": "string" },
          "default": ["PATH", "HOME", "USERPROFILE", "TEMP", "TMP", "LANG", "LC_ALL"],
          "description": "List of allowed environment variable names."
        }
      },
      "additionalProperties": false
    },
    "verification": {
      "type": "object",
      "description": "Configuration for build and test gates in Step 4.",
      "properties": {
        "buildCommand": {
          "type": ["string", "null"],
          "default": null,
          "description": "Command executed for build verification gate. null keeps the gate disabled until requiredBuild or an explicit command is configured."
        },
        "testCommand": {
          "type": ["string", "null"],
          "default": null,
          "description": "Command executed for test verification gate. null keeps the gate disabled until runAllTests or an explicit command is configured."
        },
        "testScope": {
          "type": "string",
          "enum": ["affected", "full"],
          "default": "affected",
          "description": "Scope of during-run test gates: affected runs only tests selected for the changed delta, full runs the whole suite. Absent resolves to affected. The Step 8 ship gate always runs the full suite regardless of this setting."
        },
        "affectedTestCommand": {
          "type": ["string", "null"],
          "default": null,
          "description": "Command executed for affected-scope during-run test gates; {files} is replaced with the quotePath-quoted selected test files. Required when runAllTests is true, testing features are on, and testScope resolves to affected."
        },
        "timeoutMs": {
          "type": "integer",
          "default": 600000,
          "description": "Execution timeout in milliseconds."
        }
      },
      "additionalProperties": false
    },
    "dag": {
      "type": "object",
      "description": "DAG decomposition thresholds for sdw-run Step 3 (spec 00162): maximum execution units for a complex specification and the maximum acceptance criteria and production files chunked into each unit. Absent keys resolve to the defaults (5 / 5 / 3).",
      "properties": {
        "maxUnits": {
          "type": "integer",
          "minimum": 1,
          "default": 5,
          "description": "Maximum number of execution units a complex specification may decompose into before sdw-run refuses with split-required (default 5, the historical cap)."
        },
        "maxAcsPerUnit": {
          "type": "integer",
          "minimum": 1,
          "default": 5,
          "description": "Maximum acceptance criteria chunked into one complex execution unit (default 5)."
        },
        "maxFilesPerUnit": {
          "type": "integer",
          "minimum": 1,
          "default": 3,
          "description": "Maximum production files chunked into one complex execution unit (default 3)."
        }
      },
      "additionalProperties": false
    },
    "requiredBuild": {
      "type": "boolean",
      "description": "Enforce successful build verification before creating delivery commit or PR.",
      "default": false
    },
    "runAllTests": {
      "type": "boolean",
      "description": "Master switch for test gates. When true, test gates run: during-run gates use verification.testScope (affected selection when configured), and the Step 8 ship gate always runs the full suite once.",
      "default": false
    },
    "prePrCommand": {
      "type": "string",
      "description": "Optional project-specific shell command to execute before PR preparation (e.g. version bump, lint).",
      "default": ""
    },
    "prePrInstructions": {
      "type": "string",
      "description": "Optional project-specific instructions or checklist for agents to verify prior to PR submission.",
      "default": ""
    },
    "prePrDiscovery": {
      "type": "string",
      "enum": ["block", "warn", "off"],
      "default": "block",
      "description": "Pre-PR discovered prepare obligations enforcement mode: block (default), warn, or off."
    },
    "reviewFixCommand": {
      "type": "string",
      "description": "Optional command that applies review-thread fixes. When unset, sdw-ship-pr never resolves active threads automatically.",
      "default": ""
    },
    "maxPreemptions": {
      "type": "integer",
      "minimum": 0,
      "description": "Maximum concurrent-push adaptation budget for post-PR review convergence before draining rounds.",
      "default": 3
    },
    "retro": {
      "type": "object",
      "description": "Configuration for post-delivery retrospective analysis and learning loop.",
      "properties": {
        "enabled": {
          "type": "boolean",
          "default": false,
          "description": "When true, sdw-run runs sdw-retro for the completed run and records the outcome in state.retro. When false or absent, it prints the advisory retro command only."
        },
        "followUp": {
          "type": "string",
          "enum": ["queue", "record", "none"],
          "default": "queue",
          "description": "sdw-batch policy for the retrospective candidates of a completed item: queue (create draft specs for critical/high candidates and append them to the batch queue), record (write followups markdown and create nothing), or none."
        },
        "candidateMode": {
          "type": "string",
          "enum": ["subagent", "command", "none"],
          "default": "none"
        },
        "candidateModel": {
          "type": ["string", "null"],
          "default": null
        },
        "candidateEffort": {
          "type": ["string", "null"],
          "enum": ["low", "medium", "high", null],
          "default": null
        },
        "transcripts": {
          "type": "array",
          "items": { "type": "string" },
          "default": []
        }
      },
      "additionalProperties": false
    },
    "memory": {
      "type": "object",
      "description": "Product memory backend selection for sdw-memory (central knowledge wrapper). The ws-memo vault is the default integration; local traps file and memory files are fallbacks.",
      "properties": {
        "backends": {
          "type": "object",
          "description": "Enable or disable each memory store backend. Missing keys default to enabled.",
          "properties": {
            "wsMemo": {
              "type": "boolean",
              "description": "Use the ws-memo vault (memo CLI) as the default knowledge store.",
              "default": true
            },
            "traps": {
              "type": "boolean",
              "description": "Use the local .sdw/memory/traps.md table backend.",
              "default": true
            },
            "files": {
              "type": "boolean",
              "description": "Search local MEMORY.md and memory/*.md files (read-only).",
              "default": true
            },
            "constitution": {
              "type": "boolean",
              "description": "Use the Product Constitution current-state bundle as a read-only sdw-memory backend (also requires constitution.enabled).",
              "default": true
            },
            "history": {
              "type": "boolean",
              "description": "Use .sdw/state execution-history artifacts as a read-only sdw-memory backend.",
              "default": true
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": true
    },
    "harness": {
      "type": "object",
      "description": "Configuration for agent runtime harness adapters and subagent dispatch.",
      "properties": {
        "adapter": {
          "type": "string",
          "enum": [...HARNESS_ADAPTERS],
          "default": "auto",
          "description": "Active agent harness adapter. Defaults to auto-detection."
        },
        "subagent": {
          "type": "object",
          "description": "Defaults for subagent model and effort selection.",
          "properties": {
            "defaultModel": {
              "type": "string",
              "default": "flash",
              "description": "Default model tier for subagent dispatch."
            },
            "defaultEffort": {
              "type": "string",
              "enum": [
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "default"
              ],
              "default": "low",
              "description": "Default reasoning effort for subagent dispatch."
            }
          },
          "additionalProperties": false
        },
        "effortVariants": {
          "type": "object",
          "description": "Map of canonical model ID to the effort values the model or harness actually supports. When a requested effort other than the default sentinel is absent, dispatch clamps to the highest supported effort ranked below it (low < medium < high < xhigh < max), or the lowest supported effort when none is below; unknown models, absent maps, and empty lists leave the effort unchanged.",
          "default": {},
          "additionalProperties": {
            "type": "array",
            "minItems": 1,
            "uniqueItems": true,
            "items": {
              "type": "string",
              "enum": [
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "default"
              ]
            }
          }
        }
      },
      "additionalProperties": false
    },
    "availableModels": {
      "type": "array",
      "description": "Canonical model IDs used as the catalog for sdw-config check when --models is absent. Entries are matched exactly against llmConfig roles and the ID-valued legacy keys.",
      "items": {
        "type": "string",
        "minLength": 1
      },
      "default": []
    },
    "llmConfig": {
      "type": "object",
      "description": "Per-role LLM model configuration. Each role inherits the harness model with \"current\" (or null/absent). Legacy knobs (scoring.judgeModel, codeReview.model, harness.subagent.defaultModel) remain supported overrides below an explicit llmConfig value.",
      "properties": {
        "orch": {
          "description": "Host orchestrator agent model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "implement": {
          "description": "Step-4 task implementation subagent model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "test": {
          "description": "Test-authoring subagent model (shares implement defaults when unset).",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "judge": {
          "description": "Step-5 conformance judge model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "reviewer": {
          "description": "Step-7 code reviewer model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "fixer": {
          "description": "Step-7 remediation fixer model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "ship": {
          "description": "Step-8 PR preparation and convergence model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "retro": {
          "description": "Retrospective analysis model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        },
        "refine": {
          "description": "Refinement and decomposition model.",
          "default": "current",
          "anyOf": [
            { "type": "string", "minLength": 1 },
            { "type": "null" },
            { "type": "object", "properties": { "model": { "type": "string", "minLength": 1 }, "effort": { "type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "default"] } }, "required": ["model"], "additionalProperties": false }
          ]
        }
      },
      "additionalProperties": false
    }
  },
  "additionalProperties": true
};

const DEFAULT_DIRECTORY_STRUCTURE = `# SDW Directory Structure & Guidelines

Baseline directory layout for consumer projects adopting Spec-Driven Workflow:

\`\`\`text
{projectRoot}/
└── .sdw/
    ├── config.json              # Main project workflow configuration
    ├── config.schema.json       # JSON Schema definition for config.json validation
    ├── directory-structure.md   # Structural guidelines and layout rules
    ├── specs/                   # Target directory for canonical specifications
    ├── state/                   # Ephemeral execution run state files (*.state.json)
    │   └── {slug}/{runId}/      # Step artifacts ({slug}-step-{N}.md), dispatch prompts
    │                            # (task-{taskId}.prompt.md), task evidence (task-{taskId}.evidence.json),
    │                            # and Step 5 judge files (step-5-judge.prompt.md, .verdict.json)
    ├── memory/                   # Product knowledge entries (versioned)
    │   └── traps.md              # Central anti-regression trap log
    └── worktrees/               # Ephemeral per-task git worktrees (command mode only)
\`\`\`

## Skills Installation Topologies

SDW supports three installation topologies with automatic \`{skillsRoot}\` token resolution in \`.sdw/config.json\`:

1. **Canonical Development Repository:** \`{projectRoot}/skills/\`
2. **Consumer Project-Local Vendoring:** \`{projectRoot}/.agents/skills/\`
3. **User-Wide Shared Installation (Hybrid Mode):** \`$HOME/.agents/skills/\`

In **Hybrid Mode**, skills are installed once globally under \`$HOME/.agents/skills/\` and shared across all projects on the workstation, while each consumer project strictly maintains its own isolated \`.sdw/\` directory. All configuration (\`.sdw/config.json\`), specs (\`.sdw/specs/\`), and run states (\`.sdw/state/\`) remain local to the consumer repository and never leak into global storage.
`;

// Resolves a constitution.file / constitution.areasDir value against the
// project root, expanding {projectRoot}, {specsDir}, {fileDir} and
// {skillsRoot} tokens. Relative values resolve against the root.
function resolveConstitutionPath(value, rootDir, specsDirAbs, fileDirAbs) {
  const root = path.resolve(rootDir);
  let expanded = normalizePath(String(value).trim());
  if (fileDirAbs) expanded = expanded.replace(/\{fileDir\}/g, normalizePath(path.resolve(fileDirAbs)));
  if (specsDirAbs) expanded = expanded.replace(/\{specsDir\}/g, normalizePath(path.resolve(specsDirAbs)));
  expanded = expanded.replace(/\{projectRoot\}/g, normalizePath(root));
  expanded = expanded.replace(/\{skillsRoot\}/g, normalizePath(path.join(root, 'skills')));
  if (/^[A-Za-z]:(\/|$)/.test(expanded)) return path.posix.normalize(expanded);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(root, expanded);
}

function isPathInsideRoot(childPath, rootDir) {
  const root = path.resolve(rootDir);
  const childNormalized = normalizePath(String(childPath));
  const rootNormalized = normalizePath(root);
  const drive = childNormalized.match(/^[A-Za-z]:/);
  if (drive && !rootNormalized.toLowerCase().startsWith(drive[0].toLowerCase())) return false;
  const relative = path.relative(root, path.resolve(childPath));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// Rootless fallback for callers that validate without a project root: a path
// escapes when it is absolute (POSIX, UNC, or drive-letter form, with either
// separator, since a bare absolute cannot be proven to sit inside the root)
// or when a ".." segment (again with either separator) climbs above the
// anchor. {projectRoot} anchors at depth zero; {specsDir}, {fileDir} and
// {skillsRoot} each anchor at least one segment below the root, so a single
// ".." after one of those tokens still resolves inside the root.
function constitutionPathEscapes(value) {
  const normalized = normalizePath(String(value).trim());
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return true;
  let depth = 0;
  for (const segment of normalized.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '{projectRoot}') {
      depth = 0;
      continue;
    }
    if (segment === '{specsDir}' || segment === '{fileDir}' || segment === '{skillsRoot}') {
      depth += 1;
      continue;
    }
    if (segment === '..') {
      if (depth <= 0) return true;
      depth -= 1;
    } else {
      depth += 1;
    }
  }
  return false;
}

// Spec 00170: the single resolution path for the turbo size guardrail limits.
// Absent or null keys fall back to DEFAULT_CONFIG (15 ACs / 6 target files);
// present values must be non-negative integers (0 is allowed and fits nothing
// positive). Throws naming the offending key so batch start and sdw-run fail
// closed instead of silently widening or narrowing the guardrail.
function resolveTurboGuardrailLimits(config) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const pick = (key) => {
    if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === null || source[key] === undefined) {
      return DEFAULT_CONFIG[key];
    }
    const value = source[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error(`invalid ${key} ${JSON.stringify(value)} in .sdw/config.json: expected a non-negative integer`);
    }
    return value;
  };
  return {
    acLimit: pick('turboGuardrailMaxAcs'),
    targetFileLimit: pick('turboGuardrailMaxTargetFiles')
  };
}

function validateConfigSchema(config, projectRoot) {
  const errors = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { valid: false, errors: ['Configuration must be a JSON object.'] };
  }

  // Required properties
  if (!('specsDir' in config)) {
    errors.push('Missing required property "specsDir".');
  } else if (typeof config.specsDir !== 'string' || config.specsDir.trim().length === 0) {
    errors.push('Property "specsDir" must be a non-empty string.');
  }

  // scoreMin
  if ('scoreMin' in config) {
    if (typeof config.scoreMin !== 'number' || !Number.isInteger(config.scoreMin) || config.scoreMin < 0 || config.scoreMin > 10) {
      errors.push('Property "scoreMin" must be an integer between 0 and 10.');
    }
  }

  // enableTestingFeatures
  if ('enableTestingFeatures' in config) {
    if (typeof config.enableTestingFeatures !== 'boolean') {
      errors.push('Property "enableTestingFeatures" must be a boolean.');
    }
  }

  // scoring (Spec 027)
  if ('scoring' in config) {
    if (!config.scoring || typeof config.scoring !== 'object' || Array.isArray(config.scoring)) {
      errors.push('Property "scoring" must be an object.');
    } else {
      for (const key of ['judgeCommand', 'judgeModel', 'judgeProvider', 'judgeEffort', 'judgeApiEndpoint']) {
        if (key in config.scoring && config.scoring[key] !== null && typeof config.scoring[key] !== 'string') {
          errors.push(`Property "scoring.${key}" must be a string or null.`);
        }
      }
      if ('judgeMode' in config.scoring) {
        const allowedJudgeModes = ['subagent', 'command', 'host'];
        if (typeof config.scoring.judgeMode !== 'string' || !allowedJudgeModes.includes(config.scoring.judgeMode)) {
          errors.push(`Property "scoring.judgeMode" must be one of: ${allowedJudgeModes.join(', ')}.`);
        }
      }
      if ('judgeTimeoutMs' in config.scoring) {
        if (config.scoring.judgeTimeoutMs !== null && (!Number.isInteger(config.scoring.judgeTimeoutMs) || config.scoring.judgeTimeoutMs <= 0)) {
          errors.push('Property "scoring.judgeTimeoutMs" must be a positive integer or null.');
        }
      }
      if ('judgeCriticity' in config.scoring) {
        const allowedCriticity = ['permissive', 'strict', 'perfectionist'];
        if (typeof config.scoring.judgeCriticity !== 'string' || !allowedCriticity.includes(config.scoring.judgeCriticity)) {
          errors.push(`Property "scoring.judgeCriticity" must be one of: ${allowedCriticity.join(', ')}.`);
        }
      }
    }
  }

  // codeReview (Spec 00076 AC1, AC2, AC19)
  if ('codeReview' in config) {
    if (!config.codeReview || typeof config.codeReview !== 'object' || Array.isArray(config.codeReview)) {
      errors.push('Property "codeReview" must be an object.');
    } else {
      if ('mode' in config.codeReview) {
        const allowedReviewModes = ['subagent', 'cli', 'command'];
        if (typeof config.codeReview.mode !== 'string' || !allowedReviewModes.includes(config.codeReview.mode)) {
          errors.push(`Property "codeReview.mode" must be one of: ${allowedReviewModes.join(', ')}.`);
        }
      }
      if ('maxIterations' in config.codeReview) {
        if (!Number.isInteger(config.codeReview.maxIterations) || config.codeReview.maxIterations < 1) {
          errors.push('Property "codeReview.maxIterations" must be an integer >= 1.');
        }
      }
      for (const key of ['command', 'model', 'effort']) {
        if (key in config.codeReview && config.codeReview[key] !== null && typeof config.codeReview[key] !== 'string') {
          errors.push(`Property "codeReview.${key}" must be a string or null.`);
        }
      }
    }
  }

  // scmCodeReviewEnabled
  if ('scmCodeReviewEnabled' in config) {
    if (typeof config.scmCodeReviewEnabled !== 'boolean') {
      errors.push('Property "scmCodeReviewEnabled" must be a boolean.');
    }
  }

  // harness (Spec 00078 AC1, AC6, AC10)
  if ('harness' in config) {
    if (!config.harness || typeof config.harness !== 'object' || Array.isArray(config.harness)) {
      errors.push('Property "harness" must be an object.');
    } else {
      if ('adapter' in config.harness) {
        const allowedAdapters = HARNESS_ADAPTERS;
        if (typeof config.harness.adapter !== 'string' || !allowedAdapters.includes(config.harness.adapter)) {
          errors.push(`Property "harness.adapter" must be one of: ${allowedAdapters.join(', ')}.`);
        }
      }
      if ('subagent' in config.harness) {
        if (!config.harness.subagent || typeof config.harness.subagent !== 'object' || Array.isArray(config.harness.subagent)) {
          errors.push('Property "harness.subagent" must be an object.');
        } else {
          if ('defaultModel' in config.harness.subagent && typeof config.harness.subagent.defaultModel !== 'string') {
            errors.push('Property "harness.subagent.defaultModel" must be a string.');
          }
          if ('defaultEffort' in config.harness.subagent) {
            const allowedEfforts = VALID_LLM_EFFORTS;
            if (typeof config.harness.subagent.defaultEffort !== 'string' || !allowedEfforts.includes(config.harness.subagent.defaultEffort)) {
              errors.push(`Property "harness.subagent.defaultEffort" with value "${config.harness.subagent.defaultEffort}" must be one of: ${allowedEfforts.join(', ')}.`);
            }
          }
        }
      }
      if ('effortVariants' in config.harness) {
        const variants = config.harness.effortVariants;
        if (!variants || typeof variants !== 'object' || Array.isArray(variants)) {
          errors.push('Property "harness.effortVariants" must be an object mapping model IDs to effort arrays.');
        } else {
          for (const [modelId, efforts] of Object.entries(variants)) {
            if (!modelId.trim()) {
              errors.push('Property "harness.effortVariants" keys must be non-empty model IDs.');
              continue;
            }
            if (!Array.isArray(efforts) || efforts.length === 0) {
              errors.push(`Property "harness.effortVariants.${modelId}" must be a non-empty array of efforts.`);
              continue;
            }
            if (new Set(efforts).size !== efforts.length) {
              errors.push(`Property "harness.effortVariants.${modelId}" must not contain duplicate efforts.`);
            }
            for (const effort of efforts) {
              if (typeof effort !== 'string' || !VALID_LLM_EFFORTS.includes(effort)) {
                errors.push(`Property "harness.effortVariants.${modelId}" entries must be one of: ${VALID_LLM_EFFORTS.join(', ')}.`);
                break;
              }
            }
          }
        }
      }
    }
  }

  // stateDir
  if ('stateDir' in config) {
    if (typeof config.stateDir !== 'string' || config.stateDir.trim().length === 0) {
      errors.push('Property "stateDir" must be a string.');
    }
  }

  // sandboxDir
  if ('sandboxDir' in config) {
    if (typeof config.sandboxDir !== 'string' || config.sandboxDir.trim().length === 0) {
      errors.push('Property "sandboxDir" must be a string.');
    }
  }

  // skillsRoot
  if ('skillsRoot' in config) {
    if (typeof config.skillsRoot !== 'string' || config.skillsRoot.trim().length === 0) {
      errors.push('Property "skillsRoot" must be a string.');
    }
  }

  // autoResolveGaps
  if ('autoResolveGaps' in config) {
    if (typeof config.autoResolveGaps !== 'boolean') {
      errors.push('Property "autoResolveGaps" must be a boolean.');
    }
  }

  // securityChecksEnabled
  if ('securityChecksEnabled' in config) {
    if (typeof config.securityChecksEnabled !== 'boolean') {
      errors.push('Property "securityChecksEnabled" must be a boolean.');
    }
  }

  // useWorktrees
  if ('useWorktrees' in config) {
    if (typeof config.useWorktrees !== 'boolean') {
      errors.push('Property "useWorktrees" must be a boolean.');
    }
  }

  // enableParallelDAG
  if ('enableParallelDAG' in config) {
    if (typeof config.enableParallelDAG !== 'boolean') {
      errors.push('Property "enableParallelDAG" must be a boolean.');
    }
  }

  // parallelDagMinAcs (spec 00161): non-negative integer threshold.
  if ('parallelDagMinAcs' in config) {
    const value = config.parallelDagMinAcs;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      errors.push(`Property "parallelDagMinAcs" must be a non-negative integer (got ${JSON.stringify(value)}).`);
    }
  }

  // turboBatch (spec 00142)
  if ('turboBatch' in config) {
    if (!['auto', 'on', 'off'].includes(config.turboBatch)) {
      errors.push(`Property "turboBatch" must be one of "auto", "on", "off" (got ${JSON.stringify(config.turboBatch)}).`);
    }
  }

  // turboGuardrailMaxAcs / turboGuardrailMaxTargetFiles (spec 00170):
  // non-negative integers; absent or null resolves through the shared resolver.
  for (const key of ['turboGuardrailMaxAcs', 'turboGuardrailMaxTargetFiles']) {
    if (key in config && config[key] !== null && config[key] !== undefined) {
      const value = config[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        errors.push(`Property "${key}" must be a non-negative integer (got ${JSON.stringify(value)}).`);
      }
    }
  }

  // useFeatureBranches
  if ('useFeatureBranches' in config) {
    if (typeof config.useFeatureBranches !== 'boolean') {
      errors.push('Property "useFeatureBranches" must be a boolean.');
    }
  }

  // branching (AC1-AC5)
  if ('branching' in config) {
    if (!config.branching || typeof config.branching !== 'object' || Array.isArray(config.branching)) {
      errors.push('Property "branching" must be an object.');
    } else {
      const allowedBranchingKeys = ['strategy', 'featurePrefix', 'workBranch', 'integrationBranch', 'updateWorkBranch', 'syncWorkBranchAfterMerge', 'pushSyncedWorkBranch'];
      for (const key of Object.keys(config.branching)) {
        if (!allowedBranchingKeys.includes(key)) {
          errors.push(`Property "branching.${key}" is not a recognized key. Expected one of: ${allowedBranchingKeys.join(', ')}.`);
        }
      }
      if ('strategy' in config.branching) {
        const allowedStrategies = Object.keys(BRANCHING_PRESETS);
        const strategy = config.branching.strategy;
        if (typeof strategy !== 'string') {
          errors.push(`Property "branching.strategy" must be a string; allowed values: ${allowedStrategies.join(', ')}.`);
        } else if (!allowedStrategies.includes(strategy)) {
          errors.push(`Property "branching.strategy" must be one of: ${allowedStrategies.join(', ')}; got unknown value "${strategy}".`);
        }
      }
      for (const key of ['featurePrefix', 'workBranch', 'integrationBranch']) {
        if (!(key in config.branching)) continue;
        const value = config.branching[key];
        if (value === null && key !== 'featurePrefix') continue;
        if (typeof value !== 'string') {
          errors.push(`Property "branching.${key}" must be a string${key === 'featurePrefix' ? '' : ' or null'}.`);
        }
      }
      for (const key of ['updateWorkBranch', 'syncWorkBranchAfterMerge', 'pushSyncedWorkBranch']) {
        if (key in config.branching && typeof config.branching[key] !== 'boolean') {
          errors.push(`Property "branching.${key}" must be a boolean.`);
        }
      }
    }
  }

  // scmProvider (AC1, AC2)
  if ('scmProvider' in config) {
    const allowed = ['none', 'ado', 'github'];
    if (typeof config.scmProvider !== 'string' || !allowed.includes(config.scmProvider)) {
      errors.push(`Property "scmProvider" must be one of: ${allowed.join(', ')}.`);
    }
  }

  // implementation (AC1, AC2, AC27, AC34)
  if ('implementation' in config) {
    if (!config.implementation || typeof config.implementation !== 'object' || Array.isArray(config.implementation)) {
      errors.push('Property "implementation" must be an object.');
    } else {
      if ('mode' in config.implementation) {
        const allowedModes = ['subagent', 'command'];
        if (typeof config.implementation.mode !== 'string' || !allowedModes.includes(config.implementation.mode)) {
          const remediation = String(config.implementation.mode) === 'handoff'
            ? ' The "handoff" mode was replaced by "subagent"; set implementation.mode to "subagent".'
            : '';
          errors.push(`Property "implementation.mode" must be one of: ${allowedModes.join(', ')}.${remediation}`);
        }
      }
      if (config.implementation.mode === 'command') {
        if (!config.implementation.command || typeof config.implementation.command !== 'string' || config.implementation.command.trim().length === 0) {
          errors.push('Property "implementation.command" must be a non-empty string when implementation.mode is "command".');
        }
      }
      if ('timeoutMs' in config.implementation) {
        if (typeof config.implementation.timeoutMs !== 'number' || config.implementation.timeoutMs <= 0) {
          errors.push('Property "implementation.timeoutMs" must be a positive integer.');
        }
      }
      if ('envAllowlist' in config.implementation) {
        if (!Array.isArray(config.implementation.envAllowlist) || !config.implementation.envAllowlist.every(e => typeof e === 'string')) {
          errors.push('Property "implementation.envAllowlist" must be an array of strings.');
        }
      }
      if ('segregateTests' in config.implementation && typeof config.implementation.segregateTests !== 'boolean') {
        errors.push('Property "implementation.segregateTests" must be a boolean.');
      }
      if ('testPatterns' in config.implementation) {
        if (!Array.isArray(config.implementation.testPatterns) || !config.implementation.testPatterns.every(p => typeof p === 'string')) {
          errors.push('Property "implementation.testPatterns" must be an array of strings.');
        }
      }
    }
  }

  // verification
  if ('verification' in config) {
    if (!config.verification || typeof config.verification !== 'object' || Array.isArray(config.verification)) {
      errors.push('Property "verification" must be an object.');
    } else {
      if ('buildCommand' in config.verification && config.verification.buildCommand !== null) {
        if (typeof config.verification.buildCommand !== 'string') {
          errors.push('Property "verification.buildCommand" must be a string or null.');
        }
      }
      if ('testCommand' in config.verification && config.verification.testCommand !== null) {
        if (typeof config.verification.testCommand !== 'string') {
          errors.push('Property "verification.testCommand" must be a string or null.');
        }
      }
      if ('testScope' in config.verification) {
        const allowedTestScopes = ['affected', 'full'];
        if (typeof config.verification.testScope !== 'string' || !allowedTestScopes.includes(config.verification.testScope)) {
          errors.push(`Property "verification.testScope" must be one of: ${allowedTestScopes.join(', ')}.`);
        }
      }
      if ('affectedTestCommand' in config.verification && config.verification.affectedTestCommand !== null) {
        if (typeof config.verification.affectedTestCommand !== 'string') {
          errors.push('Property "verification.affectedTestCommand" must be a string or null.');
        }
      }
      if ('timeoutMs' in config.verification) {
        if (typeof config.verification.timeoutMs !== 'number' || config.verification.timeoutMs <= 0) {
          errors.push('Property "verification.timeoutMs" must be a positive integer.');
        }
      }
    }
  }

  // dag (spec 00162 AC4)
  if ('dag' in config) {
    if (!config.dag || typeof config.dag !== 'object' || Array.isArray(config.dag)) {
      errors.push('Property "dag" must be an object.');
    } else {
      for (const key of ['maxUnits', 'maxAcsPerUnit', 'maxFilesPerUnit']) {
        if (key in config.dag && (!Number.isInteger(config.dag[key]) || config.dag[key] < 1)) {
          errors.push(`Property "dag.${key}" must be a positive integer.`);
        }
      }
    }
  }

  // pushDelivery
  if ('pushDelivery' in config) {
    if (typeof config.pushDelivery !== 'boolean') {
      errors.push('Property "pushDelivery" must be a boolean.');
    }
  }

  // autoCleanUpFeatureBranchesAfterMergedPR
  if ('autoCleanUpFeatureBranchesAfterMergedPR' in config) {
    if (typeof config.autoCleanUpFeatureBranchesAfterMergedPR !== 'boolean') {
      errors.push('Property "autoCleanUpFeatureBranchesAfterMergedPR" must be a boolean.');
    }
  }

  // changelogEnabled / changelogFile (AC12)
  if ('changelogEnabled' in config) {
    if (typeof config.changelogEnabled !== 'boolean') {
      errors.push('Property "changelogEnabled" must be a boolean.');
    }
  }
  if ('changelogFile' in config) {
    if (typeof config.changelogFile !== 'string' || config.changelogFile.trim().length === 0) {
      errors.push('Property "changelogFile" must be a non-empty string.');
    }
  }

  // constitution (spec 00089 AC1/AC3)
  if ('constitution' in config) {
    const constitution = config.constitution;
    if (!constitution || typeof constitution !== 'object' || Array.isArray(constitution)) {
      errors.push('Property "constitution" must be an object.');
    } else {
      if ('enabled' in constitution && typeof constitution.enabled !== 'boolean') {
        errors.push('Property "constitution.enabled" must be a boolean.');
      }
      if ('file' in constitution && (typeof constitution.file !== 'string' || constitution.file.trim().length === 0)) {
        errors.push('Property "constitution.file" must be a non-empty string.');
      }
      if ('areasDir' in constitution && (typeof constitution.areasDir !== 'string' || constitution.areasDir.trim().length === 0)) {
        errors.push('Property "constitution.areasDir" must be a non-empty string.');
      }
      if ('splitLines' in constitution && (!Number.isInteger(constitution.splitLines) || constitution.splitLines < 0)) {
        errors.push('Property "constitution.splitLines" must be a non-negative integer.');
      }
      const specsRaw = typeof config.specsDir === 'string' && config.specsDir.trim() ? config.specsDir : '{projectRoot}/.sdw/specs';
      const fileValue = typeof constitution.file === 'string' && constitution.file.trim() ? constitution.file : null;
      const areasValue = typeof constitution.areasDir === 'string' && constitution.areasDir.trim() ? constitution.areasDir : null;
      if (projectRoot) {
        const rootDir = path.resolve(projectRoot);
        const specsAbs = resolveConstitutionPath(specsRaw, rootDir, null, null);
        const fileAbs = fileValue ? resolveConstitutionPath(fileValue, rootDir, specsAbs, null) : null;
        if (fileAbs && !isPathInsideRoot(fileAbs, rootDir)) {
          errors.push(`Property "constitution.file" resolves outside the project root: ${normalizePath(fileAbs)}`);
        }
        if (areasValue) {
          const fileDirAbs = fileAbs ? path.dirname(fileAbs) : specsAbs;
          const areasAbs = resolveConstitutionPath(areasValue, rootDir, specsAbs, fileDirAbs);
          if (!isPathInsideRoot(areasAbs, rootDir)) {
            errors.push(`Property "constitution.areasDir" resolves outside the project root: ${normalizePath(areasAbs)}`);
          }
        }
      } else {
        if (fileValue && constitutionPathEscapes(fileValue)) {
          errors.push('Property "constitution.file" resolves outside the project root.');
        }
        if (areasValue && constitutionPathEscapes(areasValue)) {
          errors.push('Property "constitution.areasDir" resolves outside the project root.');
        }
      }
    }
  }

  // requiredBuild
  if ('requiredBuild' in config) {
    if (typeof config.requiredBuild !== 'boolean') {
      errors.push('Property "requiredBuild" must be a boolean.');
    } else if (config.requiredBuild === true) {
      const buildCmd = config.verification && config.verification.buildCommand;
      if (!buildCmd || typeof buildCmd !== 'string' || buildCmd.trim().length === 0) {
        errors.push('Missing required build command: "requiredBuild" is true but "verification.buildCommand" is not specified.');
      }
    }
  }

  // The top-level command keys are gone: verification.* is the single source.
  if ('buildCommand' in config) {
    errors.push('Property "buildCommand" was replaced by "verification.buildCommand".');
  }

  // runAllTests
  if ('runAllTests' in config) {
    if (typeof config.runAllTests !== 'boolean') {
      errors.push('Property "runAllTests" must be a boolean.');
    } else if (config.runAllTests === true && config.enableTestingFeatures === true) {
      const testCmd = config.verification && config.verification.testCommand;
      if (!testCmd || typeof testCmd !== 'string' || testCmd.trim().length === 0) {
        errors.push('Missing required test command: "runAllTests" is true but "verification.testCommand" is not specified.');
      }
      const verificationCfg = config.verification || {};
      const resolvesToAffected = verificationCfg.testScope === undefined
        || verificationCfg.testScope === null
        || verificationCfg.testScope === 'affected';
      const affectedCmd = verificationCfg.affectedTestCommand;
      if (resolvesToAffected && !(typeof affectedCmd === 'string' && affectedCmd.trim().length > 0)) {
        errors.push('Missing required affected test command: "runAllTests" is true but "verification.affectedTestCommand" is not specified.');
      }
    }
  }

  // The top-level command keys are gone: verification.* is the single source.
  if ('testCommand' in config) {
    errors.push('Property "testCommand" was replaced by "verification.testCommand".');
  }

  // prePrCommand
  if ('prePrCommand' in config) {
    if (typeof config.prePrCommand !== 'string') {
      errors.push('Property "prePrCommand" must be a string.');
    }
  }

  // prePrInstructions
  if ('prePrInstructions' in config) {
    if (typeof config.prePrInstructions !== 'string') {
      errors.push('Property "prePrInstructions" must be a string.');
    }
  }

  // reviewFixCommand
  if ('reviewFixCommand' in config) {
    if (typeof config.reviewFixCommand !== 'string') {
      errors.push('Property "reviewFixCommand" must be a string.');
    }
  }

  // maxPreemptions
  if ('maxPreemptions' in config) {
    if (typeof config.maxPreemptions !== 'number' || !Number.isInteger(config.maxPreemptions) || config.maxPreemptions < 0) {
      errors.push('Property "maxPreemptions" must be a non-negative integer.');
    }
  }

  // memory
  if ('memory' in config) {
    if (!config.memory || typeof config.memory !== 'object' || Array.isArray(config.memory)) {
      errors.push('Property "memory" must be an object.');
    } else if ('backends' in config.memory) {
      if (!config.memory.backends || typeof config.memory.backends !== 'object' || Array.isArray(config.memory.backends)) {
        errors.push('Property "memory.backends" must be an object.');
      } else {
        for (const key of ['wsMemo', 'traps', 'files', 'constitution', 'history']) {
          if (key in config.memory.backends && typeof config.memory.backends[key] !== 'boolean') {
            errors.push(`Property "memory.backends.${key}" must be a boolean.`);
          }
        }
      }
    }
  }

  // llmConfig (spec 00080 AC1): per-role model configuration.
  // Legacy knobs (scoring.judgeModel, codeReview.model, harness.subagent.defaultModel)
  // remain supported overrides below an explicit llmConfig value.
  if ('llmConfig' in config) {
    if (!config.llmConfig || typeof config.llmConfig !== 'object' || Array.isArray(config.llmConfig)) {
      errors.push('Property "llmConfig" must be an object.');
    } else {
      const allowedRoles = ['orch', 'implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
      for (const key of Object.keys(config.llmConfig)) {
        if (!allowedRoles.includes(key)) {
          errors.push(`Property "llmConfig.${key}" is not a recognized role. Expected one of: ${allowedRoles.join(', ')}.`);
          continue;
        }
        const value = config.llmConfig[key];
        if (value === null || value === undefined) {
          continue;
        }
        if (typeof value === 'string') {
          if (value.trim().length === 0) {
            errors.push(`Property "llmConfig.${key}" must be a non-empty string model ID, "current", or { model, effort }.`);
          }
          continue;
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const objKeys = Object.keys(value);
          if (!('model' in value)) {
            errors.push(`Property "llmConfig.${key}.model" must be a non-empty string.`);
          } else if (typeof value.model !== 'string' || value.model.trim().length === 0) {
            errors.push(`Property "llmConfig.${key}.model" must be a non-empty string.`);
          }
          if ('effort' in value && value.effort !== null && value.effort !== undefined) {
            if (typeof value.effort !== 'string' || !VALID_LLM_EFFORTS.includes(value.effort)) {
              errors.push(`Property "llmConfig.${key}.effort" with value "${value.effort}" must be one of: ${VALID_LLM_EFFORTS.join(', ')}.`);
            }
          }
          for (const sub of objKeys) {
            if (sub !== 'model' && sub !== 'effort') {
              errors.push(`Property "llmConfig.${key}.${sub}" is not a recognized key. Expected one of: model, effort.`);
            }
          }
          continue;
        }
        errors.push(`Property "llmConfig.${key}" must be a non-empty string model ID, "current", null, or { model, effort }.`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

function loadConfig(targetRoot, options = {}) {
  const root = targetRoot ? path.resolve(targetRoot) : findProjectRoot(process.cwd());
  const normalizedRoot = normalizePath(root);
  const configFile = path.join(root, '.sdw', 'config.json');

  let rawConfig = {};
  if (fs.existsSync(configFile)) {
    try {
      rawConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (e) {
      // Fallback
    }
  }

  // verification.* is the single command source: a legacy flat key that reached
  // loadConfig would be ignored by every gate and the run would silently fall
  // back to the built-in default, so it fails fast instead.
  for (const legacy of ['buildCommand', 'testCommand']) {
    if (rawConfig && Object.prototype.hasOwnProperty.call(rawConfig, legacy)) {
      throw new Error(`Property "${legacy}" was replaced by "verification.${legacy}". Update ${normalizePath(configFile)}.`);
    }
  }

  const configuredSkillsRoot = rawConfig && typeof rawConfig.skillsRoot === 'string' && rawConfig.skillsRoot.trim()
    ? normalizePath(path.resolve(root, rawConfig.skillsRoot.trim().replace(/\{projectRoot\}/g, normalizedRoot)))
    : undefined;
  const skillsInfo = resolveSkillsRoot({
    root,
    ...options,
    skillsRoot: options.skillsRoot || process.env.SDW_SKILLS_ROOT || configuredSkillsRoot
  });
  const resolvedSkillsRoot = skillsInfo ? skillsInfo.skillsRoot : normalizedRoot;

  const merged = {
    ...DEFAULT_CONFIG,
    ...rawConfig,
    implementation: {
      ...DEFAULT_CONFIG.implementation,
      ...((rawConfig && rawConfig.implementation) || {})
    },
    verification: {
      ...DEFAULT_CONFIG.verification,
      ...((rawConfig && rawConfig.verification) || {})
    },
    dag: {
      ...DEFAULT_CONFIG.dag,
      ...((rawConfig && rawConfig.dag && typeof rawConfig.dag === 'object' && !Array.isArray(rawConfig.dag)) ? rawConfig.dag : {})
    },
    harness: {
      ...DEFAULT_CONFIG.harness,
      ...((rawConfig && rawConfig.harness) || {}),
      subagent: {
        ...DEFAULT_CONFIG.harness.subagent,
        ...((rawConfig && rawConfig.harness && rawConfig.harness.subagent) || {})
      }
    },
    constitution: {
      ...DEFAULT_CONFIG.constitution,
      ...((rawConfig && rawConfig.constitution && typeof rawConfig.constitution === 'object' && !Array.isArray(rawConfig.constitution)) ? rawConfig.constitution : {})
    }
  };
  // Spec 00170: a null guardrail limit reads as absent (resolver semantics),
  // so it must not override the DEFAULT_CONFIG values merged above.
  for (const key of ['turboGuardrailMaxAcs', 'turboGuardrailMaxTargetFiles']) {
    if (merged[key] === null || merged[key] === undefined) merged[key] = DEFAULT_CONFIG[key];
  }
  const resolved = {};

  for (const [key, value] of Object.entries(merged)) {
    if (typeof value === 'string') {
      resolved[key] = value
        .replace(/\{projectRoot\}/g, normalizedRoot)
        .replace(/\{skillsRoot\}/g, resolvedSkillsRoot)
        .replace(/\{temp\}/g, normalizePath(os.tmpdir()));
    } else {
      resolved[key] = value;
    }
  }

  return {
    ...resolved,
    projectRoot: normalizedRoot,
    skillsRoot: resolvedSkillsRoot,
    skillsMode: skillsInfo ? skillsInfo.mode : 'unknown',
    raw: rawConfig,
    resolved
  };
}

// Spec 00156 (00154-a): optional session-start autoload discovery. `init`
// never writes a harness instruction file; `autoload-plan` is read-only and
// reports the resolved skills root/mode, the topology-rendered snippet from
// the single fail-closed store at templates/autoload-block.md, and per-
// candidate marker/semantic/none state. Existing unconfigured candidates
// beat to-be-created ones; root candidates beat nested variants.
const AUTOLOAD_HINT = 'Optional: run autoload-plan to route skills at session start (skippable).';

function autoloadCandidatePaths(root) {
  const rels = ['AGENTS.md', '.agents/AGENTS.md', 'CLAUDE.md'];
  try {
    const cursorRulesDir = path.join(root, '.cursor', 'rules');
    if (fs.existsSync(cursorRulesDir) && fs.statSync(cursorRulesDir).isDirectory()) {
      fs.readdirSync(cursorRulesDir)
        .filter((name) => name.endsWith('.mdc'))
        .sort()
        .forEach((name) => rels.push(`.cursor/rules/${name}`));
    }
  } catch (_) { /* no Cursor rules directory: no .mdc candidates */ }
  rels.push('.cursorrules', '.windsurfrules', 'GEMINI.md', '.github/muse-instructions.md');
  return rels;
}

function scanAutoloadCandidate(root, rel) {
  const abs = path.join(root, rel);
  let exists = false;
  try { exists = fs.existsSync(abs); } catch (_) { exists = false; }
  if (!exists) return { path: rel, exists: false, alreadyConfigured: 'none', lineNumbers: [] };
  let content;
  try {
    content = fs.readFileSync(abs, 'utf8');
  } catch (_) {
    return { path: rel, exists: true, alreadyConfigured: 'none', lineNumbers: [] };
  }
  const markerStartLines = [];
  const markerEndLines = [];
  const semanticLines = [];
  content.split('\n').forEach((line, index) => {
    const norm = line.replace(/\\/g, '/');
    const marker = norm.match(/^\s*<!--\s*sdw-autoload:(start|end)\s*-->\s*$/);
    if (marker) {
      (marker[1] === 'start' ? markerStartLines : markerEndLines).push(index + 1);
    } else if (/sdw-(router|rules)\/SKILL\.md/.test(norm)) semanticLines.push(index + 1);
  });
  // AC3 counts only a paired marker block (start line plus a later end
  // line) as configured. A lone marker line or a prose substring such as
  // 'sdw-autoload:started' is not a block and falls through below.
  const paired = markerStartLines.some((start) => markerEndLines.some((end) => end > start));
  if (paired) {
    const markerLines = [...markerStartLines, ...markerEndLines].sort((a, b) => a - b);
    return { path: rel, exists: true, alreadyConfigured: 'marker', lineNumbers: markerLines };
  }
  if (semanticLines.length > 0) {
    return { path: rel, exists: true, alreadyConfigured: 'semantic', lineNumbers: semanticLines };
  }
  return { path: rel, exists: true, alreadyConfigured: 'none', lineNumbers: [] };
}

// AC1 gate for the init hint: any candidate already referencing sdw-router
// (marker block or router path) silences the hint. Read-only.
function candidateReferencesRouter(root) {
  for (const rel of autoloadCandidatePaths(root)) {
    const abs = path.join(root, rel);
    try {
      if (!fs.existsSync(abs)) continue;
      const norm = fs.readFileSync(abs, 'utf8').replace(/\\/g, '/');
      if (norm.includes('sdw-router')) return true;
    } catch (_) { /* unreadable candidate: treat as no reference */ }
  }
  return false;
}

function renderAutoloadSnippet(skillsRoot, skillsMode) {
  const templateAbs = path.join(__dirname, '..', 'templates', 'autoload-block.md');
  let raw;
  try {
    raw = fs.readFileSync(templateAbs, 'utf8');
  } catch (err) {
    throw new Error(`sdw-config autoload snippet template missing or unreadable (fail-closed): ${normalizePath(templateAbs)} (${err.code || err.message})`);
  }
  const prefix = skillsMode === 'global' ? '~/.agents/skills' : normalizePath(skillsRoot);
  const snippet = raw.replace(/\r\n/g, '\n').replace(/\n$/, '')
    .split('{{SKILLS_ROOT}}').join(prefix);
  const leftover = snippet.match(/\{\{[A-Z][A-Z0-9_]*\}\}/);
  if (leftover) {
    throw new Error(`sdw-config autoload snippet template has unresolved placeholder ${leftover[0]} (fail-closed)`);
  }
  return snippet;
}

// Spec 00156 ordering keys for placement ranking: demonstrable
// current-harness evidence in the repo (.claude/ config, .cursor/ rules
// dir) beats generic candidates, and root files beat nested variants.
// Deterministic: harness evidence, then path depth, then stable
// candidate-list order. No timestamp or mtime ordering is used.
function autoloadEvidenceRoots(targetRoot) {
  let hasClaude = false;
  let hasCursor = false;
  try { hasClaude = fs.existsSync(path.join(targetRoot, '.claude')); } catch (_) { hasClaude = false; }
  try { hasCursor = fs.existsSync(path.join(targetRoot, '.cursor')); } catch (_) { hasCursor = false; }
  return { hasClaude, hasCursor };
}

function autoloadHarnessBoost(evidence, rel) {
  const norm = rel.replace(/\\/g, '/');
  if (evidence.hasClaude && norm === 'CLAUDE.md') return true;
  if (evidence.hasCursor && (norm === '.cursorrules' || norm.startsWith('.cursor/rules/'))) return true;
  return false;
}

function rankAutoloadCandidates(candidates, targetRoot) {
  const evidence = autoloadEvidenceRoots(targetRoot);
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => {
      if (a.candidate.exists !== b.candidate.exists) return a.candidate.exists ? -1 : 1;
      const aBoost = autoloadHarnessBoost(evidence, a.candidate.path) ? 0 : 1;
      const bBoost = autoloadHarnessBoost(evidence, b.candidate.path) ? 0 : 1;
      if (aBoost !== bBoost) return aBoost - bBoost;
      const aDepth = a.candidate.path.replace(/\\/g, '/').split('/').length;
      const bDepth = b.candidate.path.replace(/\\/g, '/').split('/').length;
      if (aDepth !== bDepth) return aDepth - bDepth;
      return a.index - b.index;
    })
    .map((entry) => entry.candidate);
}

function buildAutoloadPlan(options) {
  const targetRoot = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());
  const skillsInfo = resolveSkillsRoot({ root: targetRoot, ...options });
  const skillsRoot = skillsInfo ? skillsInfo.skillsRoot : normalizePath(path.join(targetRoot, '.agents', 'skills'));
  const skillsMode = skillsInfo ? skillsInfo.mode : 'local';
  const snippet = renderAutoloadSnippet(skillsRoot, skillsMode);
  const candidates = autoloadCandidatePaths(targetRoot).map((rel) => scanAutoloadCandidate(targetRoot, rel));
  const configured = candidates.filter((c) => c.alreadyConfigured !== 'none');
  const duplicateWarning = configured.length > 1;
  let recommendation = null;
  if (duplicateWarning) {
    const rankedConfigured = rankAutoloadCandidates(configured, targetRoot);
    recommendation = {
      file: rankedConfigured[0].path,
      path: rankedConfigured[0].path,
      reason: `Duplicate sdw-router references across ${configured.length} files; keep ${rankedConfigured[0].path} as the single primary file.`
    };
  } else if (configured.length === 0) {
    const ranked = rankAutoloadCandidates(candidates, targetRoot);
    const existing = ranked.find((c) => c.exists);
    const target = existing ? existing.path : 'AGENTS.md';
    const evidence = autoloadEvidenceRoots(targetRoot);
    const boosted = !!existing && autoloadHarnessBoost(evidence, target);
    recommendation = {
      file: target,
      path: target,
      reason: existing
        ? `No candidate references sdw-router yet; ${target} is the recommended placement (existing file${boosted ? ', current-harness evidence' : ''}, root over nested).`
        : 'No candidate file exists; root AGENTS.md is the recommended new instruction file.'
    };
  }
  return {
    success: true,
    root: normalizePath(targetRoot),
    skillsRoot,
    skillsMode,
    snippet,
    candidates,
    duplicateWarning,
    recommendation
  };
}

function cmdAutoloadPlan(options) {
  let plan;
  try {
    plan = buildAutoloadPlan(options);
  } catch (err) {
    console.error(`[sdw-config autoload-plan] ${err.message}`);
    if (options.json) {
      const root = options.root ? normalizePath(path.resolve(options.root)) : normalizePath(findProjectRoot(process.cwd()));
      console.log(JSON.stringify({ success: false, root, error: err.message }, null, 2));
    }
    return 1;
  }
  if (options.json) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(`[sdw-config autoload-plan] skillsRoot: ${plan.skillsRoot} (Mode: ${plan.skillsMode})`);
    console.log('Snippet:');
    console.log(plan.snippet);
    console.log('Candidates:');
    for (const candidate of plan.candidates) {
      const state = candidate.exists ? candidate.alreadyConfigured : 'none (missing)';
      const lines = candidate.lineNumbers.length > 0 ? ` lines ${candidate.lineNumbers.join(', ')}` : '';
      console.log(`  ${candidate.path}: ${state}${lines}`);
    }
    if (plan.duplicateWarning) {
      console.log('Warning: duplicate sdw-router references across files; keep one primary file.');
    }
    if (plan.recommendation) {
      console.log(`Recommendation: ${plan.recommendation.file} (${plan.recommendation.reason})`);
    } else {
      console.log('Recommendation: none (already configured; no second block proposed).');
    }
  }
  return 0;
}

// Spec 00157 fix CR-001: markdown-aware first-H1 scan. Skips fenced code
// blocks and YAML frontmatter so '# comment' lines there never count as the
// insertion anchor; recognizes up-to-3-space indented ATX H1 (CommonMark).
// Fence close requires same char, length >= opener, and trailing spaces only;
// a leading BOM is stripped before the frontmatter check, and frontmatter
// mode is entered only when a closing ---/... delimiter exists later.
function findFirstH1Line(lines) {
  let inFence = false;
  let fenceChar = null;
  let fenceLen = 0;
  const stripCR = (s) => s.replace(/\r$/, '');
  const firstStripped = lines.length > 0 ? stripCR(lines[0].replace(/^\uFEFF/, '')) : '';
  let inFrontmatter = false;
  if (firstStripped === '---') {
    for (let j = 1; j < lines.length; j++) {
      const t = stripCR(lines[j]);
      if (t === '---' || t === '...') { inFrontmatter = true; break; }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    // Spec 00157 fix CR-001 round-3: a leading BOM is an encoding marker, not
    // content. Normalize only this detection copy so a BOM-prefixed H1 on
    // line 0 still anchors; the original line keeps its BOM bytes on splice.
    const line = (i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i]).replace(/\r$/, '');
    if (inFrontmatter) {
      if (i > 0 && (line === '---' || line === '...')) inFrontmatter = false;
      continue;
    }
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      const run = fence[1];
      if (!inFence) { inFence = true; fenceChar = run[0]; fenceLen = run.length; }
      else if (run[0] === fenceChar && run.length >= fenceLen && /^[ \t]*$/.test(line.slice(fence[0].length))) inFence = false;
      continue;
    }
    if (inFence) continue;
    if (/^ {0,3}#(?:[ \t]+\S|[ \t]*$)/.test(line)) return i;
  }
  return -1;
}

// Spec 00157 (00154-b): gated apply writer for a confirmed clean file only.
// Reuses the 00156 snippet store/rendering and `isPathInside` against
// `--root`. Clean existing file: insert after the first H1 (or at top).
// Existing marker block: replace only that block span. Absent target:
// create minimally (`# Project` plus block) with parents under root.
function cmdAutoloadApply(options) {
  const opts = typeof options === 'string' ? { file: options } : (options || {});
  const fileArg = opts.file || opts.path || opts.target || null;
  if (Array.isArray(opts.unknownFlags) && opts.unknownFlags.length > 0) {
    const forFile = typeof fileArg === 'string' && fileArg.trim() ? ` for ${normalizePath(fileArg.trim())}` : '';
    console.error(`[sdw-config autoload-apply] refused: unknown flag ${opts.unknownFlags.join(' ')}${forFile}`);
    return 1;
  }
  if (!fileArg || typeof fileArg !== 'string' || !fileArg.trim()) {
    console.error('[sdw-config autoload-apply] --file <projectRelativePath> is required');
    return 1;
  }
  const targetRoot = opts.root ? path.resolve(opts.root) : findProjectRoot(process.cwd());
  const rawFile = fileArg.trim();
  if (path.isAbsolute(rawFile)) {
    console.error(`[sdw-config autoload-apply] refused: ${normalizePath(rawFile)} is an absolute path; --file requires a project-relative path`);
    return 1;
  }
  const relPosix = normalizePath(rawFile);
  const targetAbs = path.resolve(targetRoot, rawFile);
  if (!isPathInside(targetAbs, targetRoot) || !isRealPathInside(targetAbs, targetRoot)) {
    console.error(`[sdw-config autoload-apply] refused: ${relPosix} is outside root ${normalizePath(targetRoot)}`);
    return 1;
  }
  let skillsInfo;
  try {
    skillsInfo = resolveSkillsRoot({ root: targetRoot, skillsRoot: opts.skillsRoot });
  } catch (err) {
    console.error(`[sdw-config autoload-apply] refused: ${relPosix} skills root could not be resolved: ${err.message}`);
    return 1;
  }
  if (!skillsInfo || skillsInfo.exists === false) {
    const cause = skillsInfo && skillsInfo.error
      ? skillsInfo.error
      : `no skills root resolved under ${normalizePath(targetRoot)}`;
    console.error(`[sdw-config autoload-apply] refused: ${relPosix} skills root could not be resolved: ${cause}`);
    return 1;
  }
  const skillsRoot = skillsInfo.skillsRoot;
  const skillsMode = skillsInfo.mode;
  // 00155 AC1: a semantic reference without a paired marker block is
  // hand-written guidance; refuse instead of silently editing it.
  const scan = scanAutoloadCandidate(targetRoot, relPosix);
  if (scan.alreadyConfigured === 'semantic') {
    const lines = scan.lineNumbers.length > 0 ? ` (lines ${scan.lineNumbers.join(', ')})` : '';
    console.error(`[sdw-config autoload-apply] refused: ${relPosix} has a semantic sdw-router/sdw-rules reference without an sdw-autoload marker${lines}; refusing to edit hand-written guidance`);
    return 1;
  }
  let snippet;
  try {
    snippet = renderAutoloadSnippet(skillsRoot, skillsMode);
  } catch (err) {
    console.error(`[sdw-config autoload-apply] ${err.message}`);
    return 1;
  }
  const snippetLines = snippet.split('\n');
  const snippetStore = normalizePath(path.join(__dirname, '..', 'templates', 'autoload-block.md'));
  const renderedRef = `${skillsMode === 'global' ? '~/.agents/skills' : normalizePath(skillsRoot)}/sdw-router/SKILL.md`;
  let action;
  try {
    if (!fs.existsSync(targetAbs)) {
      // Spec 00157 fix CR-002 round-3: resolve symlinked parent segments
      // (including dangling parents) to the inside-root write target; the
      // guard above already refused outside escapes and null refuses again.
      const resolvedTarget = resolveDanglingInsideTarget(targetAbs, targetRoot);
      if (!resolvedTarget) {
        console.error(`[sdw-config autoload-apply] refused: ${relPosix} is outside root ${normalizePath(targetRoot)}`);
        return 1;
      }
      fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
      fs.writeFileSync(resolvedTarget, `# Project\n\n${snippet}\n`, 'utf8');
      action = 'created';
    } else {
      const content = fs.readFileSync(targetAbs, 'utf8');
      const lines = content.split('\n');
      // Spec 00157 fix CR-002: keep the file's CRLF convention for inserted
      // or replaced block lines so a CRLF file never drifts to mixed EOL.
      const snippetOut = content.includes('\r\n')
        ? snippetLines.map((line) => `${line}\r`)
        : snippetLines;
      let startIdx = -1;
      let endIdx = -1;
      lines.forEach((line, idx) => {
        const m = line.replace(/\r$/, '').match(/^\s*<!--\s*sdw-autoload:(start|end)\s*-->\s*$/);
        if (!m) return;
        if (m[1] === 'start' && startIdx === -1) startIdx = idx;
        else if (m[1] === 'end' && startIdx !== -1 && endIdx === -1 && idx > startIdx) endIdx = idx;
      });
      if (startIdx !== -1 && endIdx !== -1) {
        lines.splice(startIdx, endIdx - startIdx + 1, ...snippetOut);
        action = 'updated';
      } else {
        const h1Idx = findFirstH1Line(lines);
        const insertIdx = h1Idx === -1 ? 0 : h1Idx + 1;
        lines.splice(insertIdx, 0, ...snippetOut);
        action = 'inserted';
      }
      fs.writeFileSync(targetAbs, lines.join('\n'), 'utf8');
    }
  } catch (err) {
    console.error(`[sdw-config autoload-apply] ${err.message}`);
    return 1;
  }
  if (opts.json) {
    console.log(JSON.stringify({
      success: true,
      file: relPosix,
      action,
      snippet: snippetStore,
      snippetPath: snippetStore,
      renderedPath: renderedRef,
      skillsRoot,
      skillsMode
    }, null, 2));
  } else {
    console.log(`[sdw-config autoload-apply] ${relPosix}: ${action} (snippet: ${snippetStore} -> ${renderedRef})`);
  }
  return 0;
}

function cmdInit(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  const sdwDir = path.join(targetRoot, '.sdw');
  const specsDir = path.join(sdwDir, 'specs');
  const stateDir = path.join(sdwDir, 'state');
  const configFile = path.join(sdwDir, 'config.json');
  const schemaFile = path.join(sdwDir, 'config.schema.json');
  const structureFile = path.join(sdwDir, 'directory-structure.md');

  const created = [];
  const skipped = [];

  if (!fs.existsSync(sdwDir)) {
    fs.mkdirSync(sdwDir, { recursive: true });
    created.push('.sdw/');
  }

  if (!fs.existsSync(specsDir)) {
    fs.mkdirSync(specsDir, { recursive: true });
    created.push('.sdw/specs/');
  }

  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
    created.push('.sdw/state/');
  }

  if (!fs.existsSync(schemaFile) || options.force) {
    fs.writeFileSync(schemaFile, JSON.stringify(DEFAULT_SCHEMA, null, 2) + '\n', 'utf8');
    created.push('.sdw/config.schema.json');
  } else {
    skipped.push('.sdw/config.schema.json (already exists)');
  }

  if (!fs.existsSync(configFile) || options.force) {
    // Spec 00088 AC9/AC12: defaults come from DEFAULT_SCHEMA. DEFAULT_CONFIG still
    // supplies non-schema keys (such as skillsRoot) and runtime fallbacks, but every
    // property that declares a schema default takes the schema value.
    const scaffold = configDefaults.fillDefaults(
      withoutSchemaDefaults(DEFAULT_CONFIG, DEFAULT_SCHEMA),
      DEFAULT_SCHEMA
    );
    fs.writeFileSync(configFile, JSON.stringify(scaffold, null, 2) + '\n', 'utf8');
    created.push('.sdw/config.json');
  } else {
    skipped.push('.sdw/config.json (already exists)');
  }

  if (!fs.existsSync(structureFile) || options.force) {
    fs.writeFileSync(structureFile, DEFAULT_DIRECTORY_STRUCTURE, 'utf8');
    created.push('.sdw/directory-structure.md');
  } else {
    skipped.push('.sdw/directory-structure.md (already exists)');
  }

  const skillsInfo = resolveSkillsRoot({ root: targetRoot, ...options });
  // AC1: init never writes a harness instruction file; the optional hint is
  // printed only when no candidate already references sdw-router.
  const autoloadHint = candidateReferencesRouter(targetRoot) ? null : AUTOLOAD_HINT;
  const result = {
    success: true,
    root: normalizePath(targetRoot),
    skillsRoot: skillsInfo ? skillsInfo.skillsRoot : null,
    skillsMode: skillsInfo ? skillsInfo.mode : null,
    created,
    skipped,
    autoloadHint
  };

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[sdw-config init] Initialized .sdw at ${normalizePath(targetRoot)}`);
    if (skillsInfo) {
      console.log(`[sdw-config init] Resolved skillsRoot: ${skillsInfo.skillsRoot} (Mode: ${skillsInfo.mode})`);
    }
    if (created.length > 0) {
      console.log('Created:');
      created.forEach(f => console.log(`  + ${f}`));
    }
    if (skipped.length > 0) {
      console.log('Skipped (use --force to overwrite):');
      skipped.forEach(f => console.log(`  = ${f}`));
    }
    if (autoloadHint) {
      console.log(autoloadHint);
    }
  }

  return 0;
}

// Spec 00088 AC10: add every absent schema-defaulted property and preserve every
// existing value; only write when something was added so repeat runs are no-ops.
function cmdSync(options) {
  const targetRoot = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());
  const sdwDir = path.join(targetRoot, '.sdw');
  const configFile = path.join(sdwDir, 'config.json');
  const schemaFile = path.join(sdwDir, 'config.schema.json');

  const required = [
    [configFile, '.sdw/config.json'],
    [schemaFile, '.sdw/config.schema.json']
  ];
  for (const [file, label] of required) {
    if (!fs.existsSync(file)) {
      console.error(`[sdw-config sync] Missing ${label}. Run "sdw-config init" first.`);
      return 1;
    }
  }

  let config;
  let schema;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (err) {
    console.error(`[sdw-config sync] Invalid JSON in ${normalizePath(configFile)}: ${err.message}`);
    return 1;
  }
  try {
    schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8'));
  } catch (err) {
    console.error(`[sdw-config sync] Invalid JSON in ${normalizePath(schemaFile)}: ${err.message}`);
    return 1;
  }

  // AC10 zero-work-loss guard: a non-object config.json (array, string, number,
  // null) has no values to preserve, so materializing defaults would replace it.
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    const shape = config === null ? 'null' : Array.isArray(config) ? 'array' : typeof config;
    console.error(`[sdw-config sync] ${normalizePath(configFile)} must contain a JSON object (found ${shape}). Refusing to overwrite it with defaults.`);
    return 1;
  }

  const filled = configDefaults.fillDefaults(config, schema);
  const added = configDefaults.collectDefaults(schema)
    .map(([keyPath]) => keyPath)
    .filter((keyPath) => !hasConfigPath(config, keyPath) && hasConfigPath(filled, keyPath));

  if (added.length > 0) {
    fs.writeFileSync(configFile, JSON.stringify(filled, null, 2) + '\n', 'utf8');
  }

  if (options.json) {
    console.log(JSON.stringify({
      success: true,
      root: normalizePath(targetRoot),
      added
    }, null, 2));
  } else {
    console.log(`[sdw-config sync] Target root: ${normalizePath(targetRoot)}`);
    if (added.length > 0) {
      console.log(`Added ${added.length} absent defaulted key(s):`);
      added.forEach((keyPath) => console.log(`  + ${keyPath}`));
    } else {
      console.log('No absent defaulted keys; configuration unchanged.');
    }
  }

  return 0;
}

// Spec 00088 AC4-AC6: catalog resolution order is --models file, then
// config.availableModels, then the host `opencode models` command, then none.
function parseModelCatalog(text) {
  return String(text)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));
}

function readExplicitCatalog(options) {
  if (!(options && typeof options.models === 'string' && options.models.trim())) return undefined;
  const catalogFile = path.resolve(options.models.trim());
  try {
    return { source: normalizePath(catalogFile), models: parseModelCatalog(fs.readFileSync(catalogFile, 'utf8')) };
  } catch (err) {
    // An explicit --models file is operator intent: surface the failure instead
    // of downgrading it to the "no catalog" skip path.
    return { source: normalizePath(catalogFile), models: null, error: err.message };
  }
}

function resolveModelCatalog(options, config) {
  const explicit = readExplicitCatalog(options);
  if (explicit) return explicit;
  if (config && Array.isArray(config.availableModels)) {
    const models = config.availableModels
      .filter(model => typeof model === 'string' && model.trim())
      .map(model => model.trim());
    if (models.length > 0) return { source: 'availableModels', models };
  }
  try {
    const stdout = execSync('opencode models', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
      windowsHide: true
    });
    const models = parseModelCatalog(stdout).filter(line => /^[^\s/]+\/[^\s]+$/.test(line));
    if (models.length > 0) return { source: 'opencode models', models };
  } catch (_) {
    // No host catalog: the caller downgrades this to a warning (AC6).
  }
  return null;
}

// Spec 00088 AC1/AC3: every configured non-current model key is validated
// against the catalog, including the legacy model knobs.
function collectConfiguredModels(config) {
  const entries = [];
  const llmSection = (config && config.llmConfig && typeof config.llmConfig === 'object' && !Array.isArray(config.llmConfig))
    ? config.llmConfig
    : {};
  for (const role of LLM_ROLES) {
    if (!Object.prototype.hasOwnProperty.call(llmSection, role)) continue;
    const value = llmSection[role];
    let model = null;
    if (typeof value === 'string') {
      model = value.trim();
    } else if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.model === 'string') {
      model = value.model.trim();
    }
    if (model && model !== 'current') entries.push({ key: `llmConfig.${role}`, model });
  }
  const legacy = [
    ['scoring.judgeModel', config && config.scoring && config.scoring.judgeModel],
    ['codeReview.model', config && config.codeReview && config.codeReview.model]
  ];
  for (const [key, value] of legacy) {
    if (typeof value === 'string' && value.trim() && value.trim() !== 'current') {
      entries.push({ key, model: value.trim() });
    }
  }
  return entries;
}

function cmdCheck(options) {
  const targetRoot = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());
  const sdwDir = path.join(targetRoot, '.sdw');
  const configFile = path.join(sdwDir, 'config.json');
  const structureFile = path.join(sdwDir, 'directory-structure.md');

  const checks = [];
  const errors = [];
  const warnings = [];
  let valid = true;

  // 1. Check .sdw directory
  const sdwExists = fs.existsSync(sdwDir) && fs.statSync(sdwDir).isDirectory();
  checks.push({
    name: 'sdw_directory_exists',
    target: '.sdw/',
    passed: sdwExists
  });
  if (!sdwExists) {
    valid = false;
    errors.push('Missing .sdw directory. Run "sdw-config init" to create it.');
  }

  // 2. Check config.json exists
  const configExists = fs.existsSync(configFile);
  checks.push({
    name: 'config_file_exists',
    target: '.sdw/config.json',
    passed: configExists
  });
  if (!configExists) {
    valid = false;
    errors.push('Missing .sdw/config.json file.');
  }

  // 3. Parse config.json if it exists
  let parsedConfig = null;
  if (configExists) {
    try {
      const raw = fs.readFileSync(configFile, 'utf8');
      parsedConfig = JSON.parse(raw);
      checks.push({
        name: 'config_json_valid_syntax',
        target: '.sdw/config.json',
        passed: true
      });
    } catch (err) {
      valid = false;
      checks.push({
        name: 'config_json_valid_syntax',
        target: '.sdw/config.json',
        passed: false,
        detail: err.message
      });
      errors.push(`.sdw/config.json syntax error: ${err.message}`);
    }
  }

  // 3.5 Check config.schema.json exists
  const schemaFile = path.join(sdwDir, 'config.schema.json');
  const schemaExists = fs.existsSync(schemaFile);
  checks.push({
    name: 'config_schema_file_exists',
    target: '.sdw/config.schema.json',
    passed: schemaExists
  });
  if (!schemaExists) {
    valid = false;
    errors.push('Missing .sdw/config.schema.json schema file.');
  }

  // 3.6 Validate parsed config.json against schema
  if (parsedConfig) {
    const schemaValidation = validateConfigSchema(parsedConfig, targetRoot);
    checks.push({
      name: 'config_schema_validation',
      target: '.sdw/config.json',
      passed: schemaValidation.valid,
      detail: schemaValidation.errors.length > 0 ? schemaValidation.errors.join('; ') : undefined
    });
    if (!schemaValidation.valid) {
      valid = false;
      errors.push(...schemaValidation.errors);
    }
  }

  // 3.65 Warn about absent schema-defaulted properties without writing the file (Spec 00088 AC11).
  if (parsedConfig && schemaExists) {
    try {
      const schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8'));
      const absent = configDefaults.collectDefaults(schema)
        .map(([keyPath]) => keyPath)
        .filter((keyPath) => !hasConfigPath(parsedConfig, keyPath));
      if (absent.length > 0) {
        const warning = `config_defaults: ${absent.length} absent key(s) with defaults (run "sdw-config sync" to add: ${absent.join(', ')})`;
        warnings.push(warning);
        if (!options.json) console.log(`[sdw-config] ${warning}`);
      }
    } catch (_) {
      // An unreadable schema is already reported by the schema file and validation checks.
    }
  }

  // 3.7 Validate configured model IDs against the resolved catalog (Spec 00088).
  if (parsedConfig) {
    const configuredModels = collectConfiguredModels(parsedConfig);
    // AC2/CR-003: `current` needs no catalog, so never resolve an automatic
    // catalog (and never shell out) when every configured value inherits the
    // host model. An explicit --models file is still validated for readability.
    const catalog = configuredModels.length === 0
      ? readExplicitCatalog(options)
      : resolveModelCatalog(options, parsedConfig);
    if (catalog && catalog.error) {
      const message = `--models catalog ${catalog.source} is unreadable: ${catalog.error}`;
      valid = false;
      errors.push(message);
      checks.push({
        id: 'llm_models_canonical',
        name: 'llm_models_canonical',
        target: catalog.source,
        passed: false,
        status: 'fail',
        source: catalog.source,
        roles: LLM_ROLES.length,
        errors: [message]
      });
    } else if (configuredModels.length === 0) {
      checks.push({
        id: 'llm_models_canonical',
        name: 'llm_models_canonical',
        target: 'no non-current models',
        passed: true,
        status: 'pass',
        source: catalog ? catalog.source : null,
        roles: LLM_ROLES.length,
        errors: []
      });
    } else if (!catalog) {
      const warning = '[sdw-config] catalog check skipped: no model catalog (pass --models or set availableModels)';
      warnings.push(warning);
      if (!options.json) console.log(warning);
      checks.push({
        id: 'llm_models_canonical',
        name: 'llm_models_canonical',
        target: 'no catalog',
        passed: true,
        status: 'skipped',
        source: null,
        roles: LLM_ROLES.length,
        errors: []
      });
    } else {
      const knownModels = new Set(catalog.models);
      const modelErrors = configuredModels
        .filter(entry => !knownModels.has(entry.model))
        .map(entry => `${entry.key}: model "${entry.model}" is not in the catalog (source: ${catalog.source}).`);
      checks.push({
        id: 'llm_models_canonical',
        name: 'llm_models_canonical',
        target: `${LLM_ROLES.length} role(s), catalog ${catalog.source}`,
        passed: modelErrors.length === 0,
        status: modelErrors.length === 0 ? 'pass' : 'fail',
        source: catalog.source,
        roles: LLM_ROLES.length,
        errors: modelErrors
      });
      if (modelErrors.length > 0) {
        valid = false;
        errors.push(...modelErrors);
      }
    }
  }

  // Pre-resolve skillsInfo so {skillsRoot} can be expanded across checks (AC1, AC6)
  const configuredSkillsRoot = parsedConfig && typeof parsedConfig.skillsRoot === 'string' && parsedConfig.skillsRoot.trim()
    ? normalizePath(path.resolve(targetRoot, parsedConfig.skillsRoot.trim().replace(/\{projectRoot\}/g, normalizePath(targetRoot))))
    : undefined;
  const checkOptions = {
    root: targetRoot,
    ...options,
    skillsRoot: options.skillsRoot || process.env.SDW_SKILLS_ROOT || configuredSkillsRoot
  };
  if (options.callerDir === undefined && options.ignoreCaller === undefined) {
    const enclosing = findEnclosingSkillsDir(__dirname);
    const normTarget = normalizePath(targetRoot);
    const normEnclosing = enclosing ? normalizePath(enclosing) : '';
    const home = normalizePath(options.homeDir || os.homedir());
    const globalSkills = home ? normalizePath(path.join(home, '.agents', 'skills')) : '';
    const isGlobal = Boolean(globalSkills) && (normEnclosing === globalSkills || normEnclosing.startsWith(`${globalSkills}/`));
    if (normEnclosing && !normEnclosing.startsWith(normTarget) && !isGlobal) {
      checkOptions.callerDir = null;
    }
  }
  const skillsInfo = resolveSkillsRoot(checkOptions);

  // 4. Validate specsDir key and path
  if (parsedConfig) {
    const hasSpecsDir = typeof parsedConfig.specsDir === 'string' && parsedConfig.specsDir.trim().length > 0;
    checks.push({
      name: 'specs_dir_property_present',
      target: 'specsDir in config.json',
      passed: hasSpecsDir
    });

    if (!hasSpecsDir) {
      valid = false;
      errors.push('config.json missing required string property "specsDir".');
    } else {
      const resolvedSpecs = parsedConfig.specsDir
        .replace(/\{projectRoot\}/g, normalizePath(targetRoot))
        .replace(/\{skillsRoot\}/g, skillsInfo ? skillsInfo.skillsRoot : normalizePath(targetRoot));
      const specsExists = fs.existsSync(resolvedSpecs) && fs.statSync(resolvedSpecs).isDirectory();
      checks.push({
        name: 'specs_dir_exists_on_disk',
        target: resolvedSpecs,
        passed: specsExists
      });
      if (!specsExists) {
        valid = false;
        errors.push(`Configured specsDir does not exist on disk: ${resolvedSpecs}`);
      }
    }

    // 4.4 Validate sandboxDir placement: custom roots must live outside the project.
    if (typeof parsedConfig.sandboxDir === 'string' && parsedConfig.sandboxDir.trim()) {
      try {
        const resolvedSandbox = resolveSandboxPath(targetRoot, parsedConfig.sandboxDir, skillsInfo ? skillsInfo.skillsRoot : undefined);
        checks.push({
          name: 'sandbox_dir_location',
          target: normalizePath(resolvedSandbox),
          passed: true,
          detail: isPathInside(resolvedSandbox, targetRoot) ? 'default in-project location' : 'outside project root'
        });
      } catch (sandboxErr) {
        valid = false;
        errors.push(sandboxErr.message);
        checks.push({
          name: 'sandbox_dir_location',
          target: parsedConfig.sandboxDir,
          passed: false,
          detail: sandboxErr.message
        });
      }
    }

    // 4.5 Validate scmProvider CLI presence and authentication status (AC16)
    const provider = parsedConfig.scmProvider || 'none';
    const executor = typeof options.executor === 'function'
      ? options.executor
      : ((cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    if (provider === 'none') {
      checks.push({
        name: 'scm_provider_status',
        target: 'scmProvider: none',
        passed: true,
        detail: 'SCM integration disabled (none)'
      });
    } else if (provider === 'github' || provider === 'ado') {
      const binName = provider === 'github' ? 'gh' : 'az';
      let installed = false;
      try {
        const probeCmd = process.platform === 'win32' ? `where ${binName}` : `command -v ${binName}`;
        const out = executor(probeCmd);
        installed = Boolean(out && out.trim());
      } catch (e) {
        installed = false;
      }
      checks.push({
        name: `scm_cli_presence_${binName}`,
        target: `CLI: ${binName}`,
        passed: installed,
        detail: installed ? `${binName} is installed on PATH` : `${binName} is NOT installed on PATH`
      });
      if (!installed) {
        valid = false;
        errors.push(`Configured SCM provider "${provider}" requires CLI "${binName}", but it is not installed on PATH.`);
      } else {
        let authenticated = false;
        try {
          const authCmd = binName === 'gh' ? 'gh auth status' : 'az account show';
          executor(authCmd);
          authenticated = true;
        } catch (e) {
          authenticated = false;
        }
        checks.push({
          name: `scm_cli_authenticated_${binName}`,
          target: `CLI auth: ${binName}`,
          passed: authenticated,
          detail: authenticated ? `${binName} is authenticated` : `${binName} is NOT authenticated`
        });
        if (!authenticated) {
          valid = false;
          errors.push(`Configured SCM provider "${provider}" CLI "${binName}" is not authenticated.`);
        }
      }
    } else {
      valid = false;
      checks.push({
        name: 'scm_provider_status',
        target: `scmProvider: ${provider}`,
        passed: false,
        detail: `Unsupported or invalid SCM provider: ${provider}`
      });
      if (!errors.some(e => e.includes('scmProvider'))) {
        errors.push(`Property "scmProvider" must be one of: none, ado, github.`);
      }
    }
  }

  // 5. Check directory-structure.md exists
  const structureExists = fs.existsSync(structureFile);
  checks.push({
    name: 'directory_structure_doc_exists',
    target: '.sdw/directory-structure.md',
    passed: structureExists
  });
  if (!structureExists) {
    valid = false;
    errors.push('Missing .sdw/directory-structure.md documentation.');
  }

  // 6. Check skillsRoot resolution (AC6, AC9)
  const hasSkills = Boolean(skillsInfo && skillsInfo.exists);
  const skillsDetail = hasSkills
    ? `Mode: ${skillsInfo.mode} (${skillsInfo.skillsRoot})`
    : (skillsInfo && skillsInfo.error ? skillsInfo.error : 'Missing skills directory on disk');
  checks.push({
    name: 'skills_root_resolution',
    target: hasSkills ? skillsInfo.skillsRoot : (skillsInfo && skillsInfo.skillsRoot ? skillsInfo.skillsRoot : 'none'),
    passed: hasSkills,
    detail: skillsDetail
  });
  if (!hasSkills) {
    valid = false;
    if (skillsInfo && skillsInfo.error) errors.push(skillsInfo.error);
    errors.push('No valid skills directory found on disk (checked project-local and global $HOME/.agents/skills).');
  }

  // 00155 AC2: warn (never fail) when no candidate references the router.
  // Reuses the init-hint scan so upstream semantic references stay silent.
  if (!candidateReferencesRouter(targetRoot)) {
    const warning = 'autoload-not-configured: sdw-config autoload-plan (optional)';
    warnings.push(warning);
    if (!options.json) console.log(`[sdw-config check] Warning: ${warning}`);
  }

  const result = {
    valid,
    root: normalizePath(targetRoot),
    skillsRoot: skillsInfo ? skillsInfo.skillsRoot : null,
    skillsMode: skillsInfo ? skillsInfo.mode : null,
    checks,
    warnings,
    errors
  };

  // Spec 00080 AC5: report the effective model, effort, and source per llmConfig role.
  // Legacy knobs (scoring.judgeModel, codeReview.model, harness.subagent.defaultModel)
  // remain supported overrides below an explicit llmConfig value.
  // Resolve the same merged config sdw-run uses (DEFAULT_CONFIG + file) so
  // legacy defaults are reported; fall back to the raw file if that throws.
  let llmReportLines = [];
  try {
    let effectiveConfig = parsedConfig || {};
    try {
      effectiveConfig = loadConfig(targetRoot, options);
    } catch (_) {
      effectiveConfig = parsedConfig || {};
    }
    for (const role of LLM_ROLES) {
      const resolved = resolveLlmConfig(effectiveConfig, role);
      const effortDisplay = resolved.effort || 'low';
      llmReportLines.push(`  - ${role}: model=${resolved.model} effort=${effortDisplay} source=${resolved.source}`);
    }
    result.llmConfig = {};
    for (const role of LLM_ROLES) {
      result.llmConfig[role] = resolveLlmConfig(effectiveConfig, role);
    }
  } catch (_) {
    llmReportLines = [];
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[sdw-config check] Target root: ${normalizePath(targetRoot)}`);
    if (skillsInfo) {
      console.log(`[sdw-config check] Skills root: ${skillsInfo.skillsRoot} (Mode: ${skillsInfo.mode})`);
    }
    console.log(`Status: ${valid ? 'PASS' : 'FAIL'}`);
    console.log('\nChecks:');
    checks.forEach(c => {
      const mark = c.passed ? '[PASS]' : '[FAIL]';
      console.log(`  ${mark} ${c.name} (${c.target})`);
      if (c.detail) console.log(`         Detail: ${c.detail}`);
    });
    if (llmReportLines.length > 0) {
      console.log('\nEffective LLM configuration (llmConfig > legacy > current):');
      llmReportLines.forEach(line => console.log(line));
    }
    if (errors.length > 0) {
      console.log('\nErrors:');
      errors.forEach(e => console.log(`  ! ${e}`));
    }
  }

  return valid ? 0 : 1;
}

function cmdParse(options) {
  const targetRoot = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());
  const sdwDir = path.join(targetRoot, '.sdw');
  const configFile = path.join(sdwDir, 'config.json');

  if (!fs.existsSync(configFile)) {
    const err = { error: `Missing config file at ${normalizePath(configFile)}` };
    if (options.json) {
      console.log(JSON.stringify(err, null, 2));
    } else {
      console.error(`[sdw-config parse] Error: ${err.error}`);
    }
    return 1;
  }

  let rawConfig;
  try {
    rawConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (err) {
    const errorRes = { error: `Invalid JSON in ${normalizePath(configFile)}: ${err.message}` };
    if (options.json) {
      console.log(JSON.stringify(errorRes, null, 2));
    } else {
      console.error(`[sdw-config parse] Error: ${errorRes.error}`);
    }
    return 1;
  }

  const normalizedRoot = normalizePath(targetRoot);
  const configuredSkillsRoot = rawConfig && typeof rawConfig.skillsRoot === 'string' && rawConfig.skillsRoot.trim()
    ? normalizePath(path.resolve(targetRoot, rawConfig.skillsRoot.trim().replace(/\{projectRoot\}/g, normalizedRoot)))
    : undefined;
  const skillsInfo = resolveSkillsRoot({
    root: targetRoot,
    ...options,
    skillsRoot: options.skillsRoot || process.env.SDW_SKILLS_ROOT || configuredSkillsRoot
  });
  const resolvedSkillsRoot = skillsInfo ? skillsInfo.skillsRoot : normalizedRoot;
  const resolved = {};

  for (const [key, value] of Object.entries(rawConfig)) {
    if (typeof value === 'string') {
      resolved[key] = value
        .replace(/\{projectRoot\}/g, normalizedRoot)
        .replace(/\{skillsRoot\}/g, resolvedSkillsRoot)
        .replace(/\{temp\}/g, normalizePath(os.tmpdir()));
    } else {
      resolved[key] = value;
    }
  }

  if (options.key) {
    if (options.key === 'skillsRoot' && !(options.key in resolved)) {
      resolved.skillsRoot = resolvedSkillsRoot;
    }
    if (options.key === 'skillsMode' && !(options.key in resolved)) {
      resolved.skillsMode = skillsInfo ? skillsInfo.mode : 'unknown';
    }
    if (options.key in resolved) {
      if (options.json) {
        console.log(JSON.stringify({ [options.key]: resolved[options.key] }, null, 2));
      } else {
        console.log(resolved[options.key]);
      }
      return 0;
    } else {
      const err = { error: `Key "${options.key}" not found in config` };
      if (options.json) {
        console.log(JSON.stringify(err, null, 2));
      } else {
        console.error(`[sdw-config parse] Error: ${err.error}`);
      }
      return 1;
    }
  }

  const output = {
    projectRoot: normalizedRoot,
    skillsRoot: resolvedSkillsRoot,
    skillsMode: skillsInfo ? skillsInfo.mode : 'unknown',
    raw: rawConfig,
    resolved
  };

  if (options.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`[sdw-config parse] Project Root: ${normalizedRoot}`);
    console.log(`[sdw-config parse] Skills Root: ${resolvedSkillsRoot} (${skillsInfo ? skillsInfo.mode : 'unknown'})`);
    console.log('\nResolved Configuration:');
    for (const [k, v] of Object.entries(resolved)) {
      console.log(`  ${k}: ${v}`);
    }
  }

  return 0;
}

function showHelp() {
  console.log(`Usage: node sdw_config.cjs <subcommand> [options]

Subcommands:
  init           Scaffold .sdw directory and default files in project root
  sync           Add absent schema-defaulted configuration keys without overwriting values
  check          Verify .sdw directory structure, config syntax, and paths
  parse          Parse and resolve .sdw/config.json with {projectRoot} and {skillsRoot} tokens
  autoload-plan  Read-only scan of harness instruction files for sdw-router autoload state
  autoload-apply Insert or update the sdw-router autoload block in a confirmed file (--file <path>)

Options:
  --root <path>        Explicit project root directory (default: auto-detected)
  --skills-root <path> Explicit skills root directory (default: auto-detected)
  --force              Overwrite existing files on init
  --models <path>      (check only) Canonical model catalog file, one model ID per line
  --json               Output results in JSON format
  --key <name>         (parse only) Extract a single resolved config key
  -h, --help           Show this help message
`);
}

function main() {
  const args = process.argv.slice(2);
  const options = parseArgs(args);

  if (!options.subcommand || options.subcommand === 'help' || args.includes('-h') || args.includes('--help')) {
    showHelp();
    process.exit(args.includes('-h') || args.includes('--help') || options.subcommand === 'help' ? 0 : 1);
  }

  let exitCode = 0;
  switch (options.subcommand) {
    case 'init':
      exitCode = cmdInit(options);
      break;
    case 'sync':
      exitCode = cmdSync(options);
      break;
    case 'check':
      exitCode = cmdCheck(options);
      break;
    case 'parse':
      exitCode = cmdParse(options);
      break;
    case 'autoload-plan':
      exitCode = cmdAutoloadPlan(options);
      break;
    case 'autoload-apply':
      exitCode = cmdAutoloadApply(options);
      break;
    default:
      console.error(`Unknown subcommand: "${options.subcommand}". Available: init, sync, check, parse, autoload-plan, autoload-apply`);
      showHelp();
      exitCode = 1;
      break;
  }

  process.exit(exitCode);
}

if (require.main === module) {
  main();
}

module.exports = {
  cmdInit,
  cmdSync,
  cmdCheck,
  cmdParse,
  cmdAutoloadPlan,
  cmdAutoloadApply,
  rankAutoloadCandidates,
  loadConfig,
  validateConfigSchema,
  resolveTurboGuardrailLimits,
  resolveBranching,
  resolveSkillsRoot,
  resolveLlmConfig,
  LLM_ROLES,
  VALID_LLM_EFFORTS,
  hasSdwSkills,
  findEnclosingSkillsDir,
  detectSkillsMode,
  DEFAULT_CONFIG,
  DEFAULT_SCHEMA,
  findProjectRoot,
  normalizePath,
  isPathInside,
  resolveSandboxPath,
  showHelp
};
