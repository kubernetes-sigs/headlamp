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
