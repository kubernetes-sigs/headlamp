// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import type { Asset } from './asset-tools.js';

// The uploader, verification CLI and fake gh command share this on-disk draft.
globalThis.fetch = async (url, { method, body, redirect, headers } = {}) => {
  assert.ok(typeof url === 'string' || url instanceof URL);
  if (process.env.EXPECTED_AUTH) {
    assert.ok(new Headers(headers).get('authorization') === `token ${process.env.EXPECTED_AUTH}`);
    if (process.env.EXPECTED_AUTH === 'fixture-from-gh') {
      assert.ok(!process.env.GITHUB_TOKEN && !process.env.GH_TOKEN);
    }
  }
  const { pathname, searchParams } = new URL(url);
  const prefix = `/repos/${process.env.EXPECTED_REPOSITORY}`;
  assert.ok(
    pathname === prefix || pathname.startsWith(`${prefix}/`),
    `Wrong repository: ${pathname}`
  );
  const path = decodeURIComponent(pathname.slice(prefix.length));
  if (method !== 'GET') assert.equal(redirect, 'error');
  if (method !== 'GET' && process.env.READ_ONLY) {
    appendFileSync('changes', `${method} ${pathname}\n`);
    assert.fail('Preflight must not mutate GitHub');
  }
  if (method === 'GET' && path === '/actions/workflows/publish-release.yml') {
    if (process.env.MISSING_PUBLISHER) return Response.json({}, { status: 404 });
    return Response.json({
      state: process.env.PUBLISHER_STATE || 'active',
      path: '.github/workflows/publish-release.yml',
    });
  }
  if (method === 'GET' && path === '/contents/.github/workflows/publish-release.yml') {
    assert.equal(searchParams.get('ref'), 'main');
    if (process.env.NO_MAIN_PUBLISHER) return Response.json({}, { status: 404 });
    const file = new URL('../../../../../.github/workflows/publish-release.yml', import.meta.url);
    const yaml = process.env.NO_DISPATCH ? 'on: { push: {} }' : readFileSync(file, 'utf8');
    return Response.json({
      type: 'file',
      encoding: 'base64',
      content: Buffer.from(yaml).toString('base64'),
    });
  }
  if (method === 'POST' && path === '/actions/workflows/draft-release.yml/dispatches') {
    assert.ok(typeof body === 'string');
    assert.equal(JSON.parse(body).ref, 'main');
    appendFileSync('changes', `dispatch ${pathname}\n`);
    return Response.json({ workflow_run_id: 321 });
  }
  if (method === 'GET' && path === '/commits/hl-rc-1.2.3') return Response.json({ sha: 'tested' });
  const desktop = /^\/contents\/\.github\/workflows\/app-artifacts-(linux|mac|win)\.yml$/.exec(
    path
  );
  if (method === 'GET' && desktop) {
    assert.equal(searchParams.get('ref'), 'tested');
    const workflow = new URL(
      `../../../../../.github/workflows/app-artifacts-${desktop[1]}.yml`,
      import.meta.url
    );
    const yaml = readFileSync(workflow, 'utf8');
    const source =
      desktop[1] === process.env.LEGACY_PLATFORM
        ? yaml.split('    - name: Generate provenance')[0]
        : yaml;
    return Response.json({
      type: 'file',
      encoding: 'base64',
      content: Buffer.from(source).toString('base64'),
    });
  }
  if (method === 'POST' && process.env.LEGACY_PLATFORM) {
    appendFileSync('changes', `${pathname}\n`);
    assert.fail('Unexpected dispatch for an incompatible maintenance branch');
  }
  if (method === 'POST' && path === '/actions/workflows/app-artifacts-mac.yml/dispatches') {
    assert.ok(typeof body === 'string');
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
  if (method === 'GET' && path === '/actions/workflows/app-artifacts-mac.yml/runs') {
    assert.equal(searchParams.get('per_page'), '2');
    return Response.json({
      total_count: 1,
      workflow_runs: [
        {
          id: 322,
          status: 'completed',
          conclusion: 'success',
          head_branch: 'hl-rc-1.2.3',
          head_sha: 'tested',
          created_at: '2026-01-01T00:00:00Z',
          html_url: `https://github.com/${process.env.EXPECTED_REPOSITORY}/actions/runs/322`,
        },
      ],
    });
  }
  if (method === 'GET' && path === '/actions/runs/322/artifacts') {
    return Response.json({ artifacts: [{ id: 17, name: 'dmgs', size_in_bytes: 512 }] });
  }
  if (method === 'GET' && path === '/releases') {
    if (process.env.NO_RELEASE) return Response.json([]);
    return Response.json([JSON.parse(readFileSync('release.json', 'utf8'))]);
  }
  if (method === 'GET' && path === '/git/ref/tags/v1.2.3-rc.1') {
    if (process.env.NO_TAG) return Response.json({}, { status: 404 });
    return Response.json({ object: { type: 'tag', sha: 'tag-object' } });
  }
  if (method === 'GET' && path === '/git/tags/tag-object') {
    return Response.json({
      tag: 'v1.2.3-rc.1',
      object: { type: 'commit', sha: 'tested' },
      verification: { verified: true, reason: 'valid' },
    });
  }
  if (method === 'GET' && path === '/commits/refs/tags/v1.2.3-rc.1') {
    return Response.json({ sha: 'tested' });
  }
  const assets: Asset[] = JSON.parse(readFileSync('assets.json', 'utf8'));
  const id = Number(path.split('/').pop());
  if (method === 'GET' && !path) return Response.json({});
  if (method === 'GET' && path === '/releases/123') {
    return Response.json({ id: 123, draft: true, tag_name: 'v1.2.3', name: '1.2.3', assets });
  }
  if (method === 'GET' && path.startsWith('/releases/assets/')) {
    assert.notEqual(redirect, 'error', 'GitHub redirects release asset downloads');
    const isManifest = assets.some(asset => asset.id === id && asset.name === 'checksums.txt');
    return new Response(readFileSync(`remote/${id}`), {
      headers: {
        'content-type': isManifest ? 'application/json; charset=utf-8' : 'application/octet-stream',
      },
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
  assert.ok(typeof body === 'string' || body instanceof Uint8Array);
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  const asset = {
    id: 1 + Math.max(100, ...assets.map(item => item.id)),
    name,
    state: 'uploaded',
    size: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  };
  appendFileSync('changes', `upload ${name}\n`);
  writeFileSync(`remote/${asset.id}`, bytes);
  writeFileSync('assets.json', JSON.stringify([...assets, asset]));
  if (name === 'checksums.txt') {
    return Response.json({ message: 'lost response after storing manifest' }, { status: 502 });
  }
  return Response.json(asset, { status: 201 });
};
