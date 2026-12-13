'use strict';

// Spec 00122 (issue #173, RETRO-104): shared worker-environment determinism
// block carried by every generated worker prompt (task test-author and
// implementation roles, judge, reviewer, fixer), so host briefs no longer
// re-inject the same three environment corrections per dispatch.
// Spec 00127 (candidate F): the block text lives in
// templates/worker-environment.md and is loaded through prompt_templates.cjs;
// this module keeps the exported constant for existing consumers.
const { loadTemplate } = require('./prompt_templates.cjs');

const WORKER_ENVIRONMENT_BLOCK = loadTemplate('worker-environment');

module.exports = {
  WORKER_ENVIRONMENT_BLOCK
};
