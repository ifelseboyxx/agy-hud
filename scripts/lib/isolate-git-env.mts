// Cross-repo sync: keep aligned with claude-hud and codex-hud scripts/lib/isolate-git-env.mts.
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

for (const key of Object.keys(process.env)) {
  if (key.toUpperCase().startsWith('GIT_')) delete process.env[key];
}

// Keep unit/integration tests isolated from host ~/.gitconfig and /etc/gitconfig unless explicitly overridden.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = NULL_DEVICE;

// Live HUD renders would otherwise pick up agents the developer is really running in this checkout.
process.env.AGENT_PROGRESS_DIR = NULL_DEVICE;
