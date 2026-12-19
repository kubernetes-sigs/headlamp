// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

// The uploader, verification CLI and fake gh command share this on-disk draft.
globalThis.fetch = async (url, { method, body, redirect }) => {
  const { pathname, searchParams } = new URL(url);
  const prefix = `/repos/${process.env.EXPECTED_REPOSITORY}`;
  assert.ok(
    pathname === prefix || pathname.startsWith(`${prefix}/`),
    `Wrong repository: ${pathname}`
  );
  const path = pathname.slice(prefix.length);
  if (method !== 'GET') assert.equal(redirect, 'error');
  if (method === 'GET' && path === '/actions/workflows/publish-release.yml') {
    if (process.env.MISSING_PUBLISHER) return Response.json({}, { status: 404 });
    return Response.json({ state: 'active', path: '.github/workflows/publish-release.yml' });
  }
  if (method === 'POST' && path === '/actions/workflows/draft-release.yml/dispatches') {
    assert.equal(JSON.parse(body).ref, 'main');
    appendFileSync('changes', `dispatch ${pathname}\n`);
    return Response.json({ workflow_run_id: 321 });
  }
  if (method === 'GET' && path === '/commits/hl-rc-1.2.3') return Response.json({ sha: 'tested' });
  if (method === 'POST' && path === '/actions/workflows/app-artifacts-mac.yml/dispatches') {
    const { ref, inputs } = JSON.parse(body);
    assert.equal(ref, 'hl-rc-1.2.3');
    assert.deepEqual(inputs, { buildBranch: ref, signBinaries: 'false' });
    return Response.json({ workflow_run_id: 322 });
  }
  if (method === 'GET' && path === '/actions/runs/322') {
    return Response.json({
      head_sha: 'tested',
      html_url: `https://github.com/${process.env.EXPECTED_REPOSITORY}/actions/runs/322`,
    });
  }
  const assets = JSON.parse(readFileSync('assets.json', 'utf8'));
  const id = Number(path.split('/').pop());
  if (method === 'GET' && !path) return Response.json({});
  if (method === 'GET' && path === '/releases/123') {
    return Response.json({ id: 123, draft: true, tag_name: 'v1.2.3', name: '1.2.3', assets });
  }
  if (method === 'GET' && path.startsWith('/releases/assets/')) {
    return new Response(readFileSync(`remote/${id}`), {
      headers: { 'content-type': 'application/octet-stream' },
    });
  }
  if (method === 'DELETE' && path.startsWith('/releases/assets/')) {
    const asset = assets.find(item => item.id === id);
    assert.ok(asset, `Unexpected deletion: ${path}`);
    appendFileSync('changes', `delete ${asset.name}\n`);
    writeFileSync('assets.json', JSON.stringify(assets.filter(item => item.id !== id)));
    return new Response(null, { status: 204 });
  }
  assert.equal(method, 'POST');
  assert.equal(path, '/releases/123/assets');
  const name = searchParams.get('name');
  assert.ok(name && !assets.some(asset => asset.name === name));
  const asset = {
    id: 1 + Math.max(100, ...assets.map(item => item.id)),
    name,
    state: 'uploaded',
    size: Buffer.byteLength(body),
    digest: 'sha256:' + createHash('sha256').update(body).digest('hex'),
  };
  appendFileSync('changes', `upload ${name}\n`);
  writeFileSync(`remote/${asset.id}`, Buffer.from(body));
  writeFileSync('assets.json', JSON.stringify([...assets, asset]));
  if (name === 'checksums.txt') {
    return Response.json({ message: 'lost response after storing manifest' }, { status: 502 });
  }
  return Response.json(asset, { status: 201 });
};
