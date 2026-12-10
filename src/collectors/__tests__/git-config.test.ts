import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildSafeGitEnv } from '../git.ts';

void describe('collectors/git-env pure env construction', () => {
  void it('preserves explicit GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, and GIT_CONFIG_NOSYSTEM', () => {
    const explicitConfigEnv = buildSafeGitEnv('/tmp/work/repo', {
      GIT_CONFIG_GLOBAL: '/tmp/custom-global',
      GIT_CONFIG_SYSTEM: '/tmp/custom-system',
      GIT_CONFIG_NOSYSTEM: '1',
    });
    assert.equal(explicitConfigEnv.GIT_CONFIG_GLOBAL, '/tmp/custom-global');
    assert.equal(explicitConfigEnv.GIT_CONFIG_SYSTEM, '/tmp/custom-system');
    assert.equal(explicitConfigEnv.GIT_CONFIG_NOSYSTEM, '1');
  });

  void it('preserves mixed-case Windows env keys while stripping unsafe GIT_* vars', () => {
    const env = buildSafeGitEnv('/tmp/work/repo', {
      Path: 'C:\\Windows\\System32',
      UserProfile: 'C:\\Users\\alice',
      HomeDrive: 'C:',
      HomePath: '\\Users\\alice',
      Xdg_Config_Home: 'C:\\Users\\alice\\.config',
      git_config_global: '/custom/global',
      GIT_SSH_COMMAND: '/evil/ssh',
      GIT_CONFIG_PARAMETERS: "'core.bare=true'",
    });
    assert.equal(env.Path, 'C:\\Windows\\System32');
    assert.equal(env.UserProfile, 'C:\\Users\\alice');
    assert.equal(env.HomeDrive, 'C:');
    assert.equal(env.HomePath, '\\Users\\alice');
    assert.equal(env.Xdg_Config_Home, 'C:\\Users\\alice\\.config');
    assert.equal(env.git_config_global, '/custom/global');
    assert.equal(env.GIT_SSH_COMMAND, undefined);
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  });
});
