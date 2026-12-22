// Loads the real Forge entry file, so a bad import fails here and not in production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('every handler in manifest.yml is exported by src/index.js', async () => {
  const entry = await import('../src/index.js');
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const handlers = [...manifest.matchAll(/handler: index\.(\w+)/g)].map((m) => m[1]);
  assert.ok(handlers.length > 0);
  for (const h of handlers) assert.equal(typeof entry[h], 'function', h);
});
