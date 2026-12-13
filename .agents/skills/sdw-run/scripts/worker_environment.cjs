'use strict';

// Spec 00122 (issue #173, RETRO-104): shared worker-environment determinism
// block carried by every generated worker prompt (task test-author and
// implementation roles, judge, reviewer, fixer), so host briefs no longer
// re-inject the same three environment corrections per dispatch. One
// deterministic block renderer, mirroring the sandbox fence in sandbox.cjs;
// protocol counterpart: orchestrator_protocol.md Step 4 dispatch section.
const WORKER_ENVIRONMENT_BLOCK = [
  '## Worker Environment Determinism',
  '- Run commands on the repo-pinned Node 22: source nvm and run `nvm use` (via `.nvmrc`, `NVM_DIR`/`nvm.sh` where present). Never use the newest installed Node.',
  '- For nested test invocations, strip the inherited `NODE_TEST_CONTEXT` (unset it) so an outer `node --test` runner cannot corrupt nested runs.',
  '- If `memo` is absent (missing or not on PATH), record a skip for the memo step instead of silently skipping it; a silent skip is never acceptable.'
].join('\n');

module.exports = {
  WORKER_ENVIRONMENT_BLOCK
};
