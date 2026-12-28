// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Draft } from '../chart-publication.integration.js';

// Persist actual Octokit HTTP bodies across runner attempts. Only the transport destination changes.
const state = 'chart-draft.json';
const server = createServer(async (req, res) => {
  assert.ok(req.url);
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const base = '/repos/kubernetes-sigs/headlamp/releases';
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const draft: Draft | null = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null;
  /** Send the JSON response expected by Octokit.
   * @param status HTTP status returned to the client.
   * @param data Response payload; omit for a successful deletion.
   */
  function reply(status: number, data?: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }
  if (req.method === 'GET' && pathname === base) return reply(200, draft ? [draft] : []);
  if (req.method === 'POST' && pathname === base) {
    assert(!draft);
    const created = { ...JSON.parse(bytes.toString()), id: 42, sequence: 0, assets: [] };
    assert.equal(created.draft, true);
    assert.equal(created.make_latest, 'false');
    writeFileSync(state, JSON.stringify(created));
    return reply(201, created);
  }
  if (req.method === 'GET' && pathname === `${base}/42`) return reply(200, draft);
  assert(draft?.draft, 'No writes to a public release');
  if (req.method === 'POST' && pathname === `${base}/42/assets`) {
    const name = searchParams.get('name');
    assert(name && !name.includes('/'));
    assert(!draft.assets.some(asset => asset.name === name));
    if (name === process.env.INTERRUPT) return reply(503, { message: 'Transfer interrupted' });
    const stored = name === process.env.CORRUPT ? Buffer.alloc(bytes.length) : bytes;
    const hash = createHash('sha256').update(stored).digest('hex');
    const asset = {
      id: ++draft.sequence,
      name,
      size: bytes.length,
      digest: `sha256:${hash}`,
      state: 'uploaded',
    };
    draft.assets.push(asset);
    writeFileSync(`remote/${name}`, stored);
    writeFileSync(state, JSON.stringify(draft));
    return reply(201, asset);
  }
  if (req.method === 'DELETE' && pathname.startsWith(`${base}/assets/`)) {
    draft.assets = draft.assets.filter(asset => asset.id !== Number(pathname.split('/').pop()));
    writeFileSync(state, JSON.stringify(draft));
    return reply(204);
  }
  assert.equal(req.method, 'PATCH');
  assert.equal(pathname, `${base}/42`);
  assert.deepEqual(JSON.parse(bytes.toString()), { draft: false, make_latest: 'false' });
  assert.equal(draft.assets.length, 4);
  draft.draft = false;
  writeFileSync(state, JSON.stringify(draft));
  reply(200, draft);
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
server.unref();
const fetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  assert.ok(typeof url === 'string' || url instanceof URL);
  const { host, pathname, search } = new URL(url);
  assert.equal(host, pathname.endsWith('/assets') ? 'uploads.github.com' : 'api.github.com');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return fetch(`http://127.0.0.1:${address.port}${pathname}${search}`, options);
};
