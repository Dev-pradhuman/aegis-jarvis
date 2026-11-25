import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, DEFAULT_DATA_DIR, DIST_DIR, PLUGINS_DIR, PROJECT_ROOT, PUBLIC_DIR, SERVER_ROOT } from '../server/paths.js';

const expectedRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('server/paths resolves repo-relative directories consistently', () => {
  assert.equal(PROJECT_ROOT, expectedRepoRoot);
  assert.equal(SERVER_ROOT, path.join(expectedRepoRoot, 'server'));
  assert.equal(DEFAULT_DATA_DIR, path.join(expectedRepoRoot, 'server', 'data'));
  assert.equal(DIST_DIR, path.join(expectedRepoRoot, 'dist'));
  assert.equal(PUBLIC_DIR, path.join(expectedRepoRoot, 'public'));
  assert.equal(PLUGINS_DIR, path.join(expectedRepoRoot, 'server', 'plugins'));

  if (process.env.JARVIS_DATA_DIR) {
    assert.equal(DATA_DIR, process.env.JARVIS_DATA_DIR);
  } else {
    assert.equal(DATA_DIR, path.join(expectedRepoRoot, 'server', 'data'));
  }

  // Verify DATA_DIR resolves to <repo>/server/data when JARVIS_DATA_DIR is unset
  const env = { ...process.env };
  delete env.JARVIS_DATA_DIR;
  const unpatchedDataDir = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `import { DATA_DIR } from ${JSON.stringify(path.join(expectedRepoRoot, 'server', 'paths.js'))}; process.stdout.write(DATA_DIR);`],
    { encoding: 'utf8', env }
  );
  assert.equal(unpatchedDataDir, path.join(expectedRepoRoot, 'server', 'data'));
});
