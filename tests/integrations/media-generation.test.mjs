import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateMedia } from '../../server/integrations/mediaGeneration.js';
// Mocked provider responses exercise the explicit paid-policy path without spending.
process.env.ZERO_SPEND_MODE = 'false';
process.env.ALLOW_PAID_API_USAGE = 'true';

test('image generation uses Gemini generateContent with image response modality', async (t) => {
  const prevDataDir = process.env.JARVIS_DATA_DIR;
  let ownedTempDir = null;
  if (!prevDataDir) {
    ownedTempDir = mkdtempSync(path.join(os.tmpdir(), 'jarvis-media-test-'));
    process.env.JARVIS_DATA_DIR = ownedTempDir;
  }
  t.after(() => {
    if (ownedTempDir) {
      if (prevDataDir === undefined) delete process.env.JARVIS_DATA_DIR;
      else process.env.JARVIS_DATA_DIR = prevDataDir;
      rmSync(ownedTempDir, { recursive: true, force: true });
    }
  });

  process.env.GEMINI_API_KEY = 'test';
  process.env.GEMINI_IMAGE_MODEL = 'image-test';
  let request;
  const media = await generateMedia('image', 'amber neural brain', async (url, init) => {
    request = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from('image').toString('base64') } }] } }] }) };
  });
  assert.match(request.url, /image-test:generateContent/);
  assert.deepEqual(request.body.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
  assert.equal(media.status, 'completed');
  assert.match(media.url, /^\/api\/generated\/[a-f0-9-]+\.png$/);
  await unlink(path.join(process.env.JARVIS_DATA_DIR, 'generated', path.basename(media.url)));
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_IMAGE_MODEL;
});

test('video generation uses configured Veo model and returns a durable operation record', async () => { process.env.GEMINI_API_KEY = 'test'; process.env.GEMINI_VIDEO_MODEL = 'veo-test'; let request; const media = await generateMedia('video', 'flying robot', async (url, init) => { request = { url, body: JSON.parse(init.body) }; return { ok: true, status: 200, json: async () => ({ name: 'operations/video-1' }) }; }); assert.match(request.url, /veo-test:predictLongRunning/); assert.equal(request.body.instances[0].prompt, 'flying robot'); assert.equal(media.status, 'processing'); assert.equal(media.operationName, 'operations/video-1'); delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_VIDEO_MODEL; });
