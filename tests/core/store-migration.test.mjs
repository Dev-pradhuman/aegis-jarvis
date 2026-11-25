import test from 'node:test';
import assert from 'node:assert';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('Store Migration', async (t) => {
  await t.test('migrates old model aliases and creates a backup', async () => {
    const prevDataDir = process.env.JARVIS_DATA_DIR;
    const testDataDir = await mkdtemp(path.join(os.tmpdir(), 'jarvis-store-migration-'));
    process.env.JARVIS_DATA_DIR = testDataDir;
    const { getState, resetStateCache } = await import('../../server/core/store.js');

    try {
      const oldState = {
        modelRouting: {
          manualModel: 'muse-spark-1.2'
        },
        runs: [
          { id: '1', logicalModel: 'nemotron-3-nano-omni' },
          { id: '2', logicalModel: 'muse-spark-1.2' }
        ]
      };
      const stateFile = path.join(testDataDir, 'state.json');
      await writeFile(stateFile, JSON.stringify(oldState), 'utf8');

      resetStateCache?.();
      // getState() triggers load() internally
      const snapshot = await getState();

      assert.strictEqual(snapshot.modelRouting.manualModel, 'agent_brain');
      assert.strictEqual(snapshot.runs[0].logicalModel, 'perception');
      assert.strictEqual(snapshot.runs[1].logicalModel, 'agent_brain');

      const files = await readdir(testDataDir);
      const backups = files.filter(f => f.startsWith('state.backup-'));
      assert.ok(backups.length > 0, 'Backup file should be created');
    } finally {
      resetStateCache?.();
      if (prevDataDir === undefined) delete process.env.JARVIS_DATA_DIR;
      else process.env.JARVIS_DATA_DIR = prevDataDir;
      await rm(testDataDir, { recursive: true, force: true });
    }
  });
});
