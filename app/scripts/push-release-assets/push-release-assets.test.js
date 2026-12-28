/*
 * Copyright 2026 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('a partial replacement cannot leave the old checksum signature on the draft', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-upload-'));
  const argv = process.argv;
  const token = process.env.GITHUB_TOKEN;
  t.after(() => {
    process.argv = argv;
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const names = ['checksums.txt.sigstore.json', 'first.dmg', 'second.dmg', 'checksums.txt'];
  const assets = names.map((name, id) => ({ id, name }));
  const files = names.slice(1, 3).map(name => path.join(temp, name));
  files.forEach(file => fs.writeFileSync(file, 'replacement'));
  const changes = [];
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    const { pathname, searchParams } = new URL(url);
    if (method === 'GET' && pathname.endsWith('/headlamp')) return Response.json({});
    if (method === 'GET' && pathname.endsWith('/releases')) {
      return Response.json([
        { id: 41, draft: true, name: 'headlamp-0.47.0-rc.1', tag_name: 'v0.47.0-rc.2', assets },
        { id: 42, draft: true, name: 'headlamp-0.47.0-rc.1', tag_name: 'v0.47.0-rc.1', assets },
      ]);
    }
    if (method === 'GET' && pathname.endsWith('/releases/assets/3')) {
      return new Response('', { headers: { 'content-type': 'application/octet-stream' } });
    }
    if (method === 'DELETE') {
      const { name } = assets[Number(pathname.split('/').pop())];
      changes.push(`delete ${name}`);
      if (name === 'second.dmg') {
        return Response.json({ message: 'replacement failed' }, { status: 422 });
      }
      return new Response(null, { status: 204 });
    }
    if (method === 'POST') {
      assert.ok(pathname.endsWith('/releases/42/assets'));
      changes.push(`upload ${searchParams.get('name')}`);
      return Response.json({}, { status: 201 });
    }
    assert.fail(`Unexpected request: ${method} ${pathname}`);
  });

  process.env.GITHUB_TOKEN = 'test';
  process.argv = [process.execPath, 'push-release-assets.js', '0.47.0-rc.1', ...files];
  await assert.rejects(import('./push-release-assets.js'), /replacement failed/);
  assert.deepEqual(changes, [
    'delete checksums.txt.sigstore.json',
    'delete first.dmg',
    'upload first.dmg',
    'delete second.dmg',
  ]);
});

test('a second batch follows a checksum download redirect and preserves the first batch', async t => {
  const argv = process.argv;
  const token = process.env.GITHUB_TOKEN;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-redirect-'));
  const previous = `${'a'.repeat(64)}  previous.exe\n`;
  let manifest = previous;
  const server = createServer((req, res) => {
    if (req.url === '/download') {
      res.writeHead(302, { location: '/manifest' });
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(manifest);
    }
  });
  t.after(() => {
    server.close();
    process.argv = argv;
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const download = `http://127.0.0.1:${server.address().port}/download`;
  const file = path.join(temp, 'new.dmg');
  const binary = Buffer.from([0, 255, 128, 10]);
  fs.writeFileSync(file, binary);
  const assets = [
    { id: 1, name: 'checksums.txt', size: previous.length, digest: `sha256:${'0'.repeat(64)}` },
    { id: 2, name: 'checksums.txt.sigstore.json' },
  ];
  const calls = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, { method, body, redirect }) => {
    const { pathname, searchParams } = new URL(url);
    if (method === 'GET' && pathname.endsWith('/releases/42')) {
      return Response.json({ id: 42, name: '1.2.3', draft: true, tag_name: 'v1.2.3', assets });
    }
    if (method === 'GET' && pathname.endsWith('/releases/assets/1')) {
      calls.push('read manifest');
      return fetch(download, { redirect });
    }
    if (method === 'GET') return Response.json({});
    assert.equal(redirect, 'error');
    if (method === 'DELETE') {
      calls.push(`delete ${pathname.split('/').pop()}`);
      return new Response(null, { status: 204 });
    }
    const name = searchParams.get('name');
    calls.push(`upload ${name}`);
    assert.equal(new URL(url).hostname, 'uploads.github.com');
    assert.ok(pathname.endsWith('/releases/42/assets'));
    if (name === 'checksums.txt') {
      assert.equal(
        String(body),
        `${createHash('sha256').update(binary).digest('hex')}  new.dmg\n${previous}`
      );
    } else {
      assert.deepEqual(Buffer.from(body), binary);
    }
    return Response.json({}, { status: 201 });
  });
  process.env.GITHUB_TOKEN = 'test';
  process.argv = [process.execPath, 'push-release-assets.js', '--release-id', '42', '1.2.3', file];
  await assert.rejects(
    import('./push-release-assets.js?mismatch'),
    /does not match the release asset/
  );
  assert.deepEqual(calls, ['read manifest']);

  for (const invalid of [`${previous}${previous.replace('\n', '\r\n')}`, 'invalid  new.dmg\r\n']) {
    calls.length = 0;
    manifest = invalid;
    assets[0].size = Buffer.byteLength(manifest);
    assets[0].digest = `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
    await assert.rejects(
      import(`./push-release-assets.js?invalid=${manifest.length}`),
      /Invalid or duplicate entry/
    );
    assert.deepEqual(calls, ['read manifest']);
  }

  calls.length = 0;
  manifest = previous;
  assets[0].size = Buffer.byteLength(previous);
  assets[0].digest = `sha256:${createHash('sha256').update(previous).digest('hex')}`;
  await import('./push-release-assets.js?redirect');
  assert.deepEqual(calls, [
    'read manifest',
    'delete 2',
    'upload new.dmg',
    'delete 1',
    'upload checksums.txt',
  ]);
});

test('a forced repair refuses a retagged release before deleting any assets', async t => {
  const argv = process.argv;
  const token = process.env.GITHUB_TOKEN;
  t.after(() => {
    process.argv = argv;
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  });
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    assert.equal(method, 'GET');
    const { pathname } = new URL(url);
    if (pathname.endsWith('/headlamp')) return Response.json({});
    assert.ok(pathname.endsWith('/releases/42'));
    return Response.json({
      id: 42,
      draft: false,
      name: 'headlamp-0.47.0-rc.1',
      tag_name: 'v0.47.0-rc.2',
      assets: [{ id: 1, name: 'checksums.txt.sigstore.json' }],
    });
  });
  process.env.GITHUB_TOKEN = 'test';
  process.argv = [
    process.execPath,
    'push-release-assets.js',
    '--force',
    '--release-id',
    '42',
    '0.47.0-rc.1',
    'first.dmg',
  ];
  await assert.rejects(import('./push-release-assets.js?repair'), /expected v0\.47\.0-rc\.1/);
});

for (const outcome of [
  'complete',
  'wrong digest',
  'partial',
  'missing',
  'retained',
  'published',
  'rate limited',
]) {
  test(`lost asset response: ${outcome} readback never replays the write`, async t => {
    const argv = process.argv;
    const token = process.env.GITHUB_TOKEN;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-readback-'));
    t.after(() => {
      process.argv = argv;
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
      fs.rmSync(temp, { recursive: true, force: true });
    });
    const name = 'app.exe';
    const file = path.join(temp, name);
    fs.writeFileSync(file, 'build');
    const calls = [];
    const assets = [{ id: 7, name }];
    t.mock.method(globalThis, 'fetch', async (url, { method, body, redirect }) => {
      const { pathname } = new URL(url);
      if (method === 'GET') assert.notEqual(redirect, 'error');
      else assert.equal(redirect, 'error');
      if (method === 'GET' && pathname.endsWith('/headlamp')) return Response.json({});
      calls.push(method);
      if (method === 'GET') {
        assert.ok(pathname.endsWith('/releases/42'));
        const draft = outcome !== 'published' || calls.length === 1;
        return Response.json({ id: 42, name: '1.2.3', draft, tag_name: 'v1.2.3', assets });
      }
      if (method === 'DELETE') {
        assert.ok(pathname.endsWith('/assets/7'));
        if (outcome === 'rate limited') {
          return Response.json(
            { message: 'secondary rate limit' },
            {
              status: 429,
              headers: { 'retry-after': '1' },
            }
          );
        }
        if (outcome !== 'retained') assets.pop();
        return Response.json({ message: 'lost deletion response' }, { status: 503 });
      }
      assert.equal(method, 'POST');
      if (outcome !== 'missing') {
        assets.push({
          name,
          id: 8,
          state: outcome === 'partial' ? 'starter' : 'uploaded',
          size: body.length,
          digest:
            'sha256:' +
            createHash('sha256')
              .update(outcome === 'wrong digest' ? 'other' : body)
              .digest('hex'),
        });
      }
      return Response.json({ message: 'lost upload response' }, { status: 502 });
    });
    process.env.GITHUB_TOKEN = 'test';
    process.argv = [
      process.execPath,
      'push-release-assets.js',
      '--release-id',
      '42',
      '--skip-checksums',
      '1.2.3',
      file,
    ];
    const attempt = import(`./push-release-assets.js?readback=${encodeURIComponent(outcome)}`);
    if (outcome === 'rate limited') {
      await assert.rejects(attempt, /secondary rate limit/);
      assert.deepEqual(calls, ['GET', 'DELETE']);
      return;
    }
    if (outcome === 'retained' || outcome === 'published') {
      await assert.rejects(
        attempt,
        outcome === 'published' ? /status changed/ : /lost deletion response/
      );
      assert.deepEqual(calls, ['GET', 'DELETE', 'GET']);
      return;
    }
    if (outcome === 'complete') await attempt;
    else await assert.rejects(attempt, /Could not confirm upload/);
    assert.deepEqual(calls, ['GET', 'DELETE', 'GET', 'POST', 'GET']);
  });
}
