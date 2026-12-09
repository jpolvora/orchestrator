export type Role = 'orchestrator' | 'worker';

const ROLES: readonly Role[] = ['orchestrator', 'worker'];

export interface RoleOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the runtime mode from `--role` (flag or `--role=value`), then
 * `ORCH_ROLE`, defaulting to orchestrator. Both modes share this package.
 */
export function resolveRole(options: RoleOptions = {}): Role {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  let candidate: string | undefined = env.ORCH_ROLE?.trim() || undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--role') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('--role requires a value (orchestrator or worker)');
      }
      candidate = value;
      index += 1;
    } else if (arg.startsWith('--role=')) {
      candidate = arg.slice('--role='.length);
    }
  }

  const role = (candidate ?? 'orchestrator').trim().toLowerCase();
  if (!ROLES.includes(role as Role)) {
    throw new Error(`Invalid role "${role}"; expected orchestrator or worker`);
  }
  return role as Role;
}
