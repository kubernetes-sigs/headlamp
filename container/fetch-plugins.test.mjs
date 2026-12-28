/*
 * Copyright 2025 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'fetch-plugins.sh');
const manifestPath = path.join(__dirname, 'build-manifest.json');

describe('container/fetch-plugins.sh', () => {
  let tmp;
  let archiveBuffer;
  let archiveSha256;
  let server;
  let baseUrl;
  let statusMode = 'ok';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-fetch-plugins-test-'));

    const srcDir = path.join(tmp, 'pkg-src', 'sample-plugin');
    fs.mkdirSync(path.join(srcDir, 'locales', 'en'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'main.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"sample-plugin"}\n');
    fs.writeFileSync(path.join(srcDir, 'locales', 'en', 'translation.json'), '{"hello":"world"}\n');

    const tgzPath = path.join(tmp, 'sample-plugin.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', path.join(tmp, 'pkg-src'), 'sample-plugin']);
    archiveBuffer = fs.readFileSync(tgzPath);
    archiveSha256 = crypto.createHash('sha256').update(archiveBuffer).digest('hex');

    server = http.createServer((req, res) => {
      if (statusMode === '404') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(archiveBuffer);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function runFetch(manifest, destDir) {
    const manifestFile = path.join(tmp, `manifest-${Date.now()}-${Math.random()}.json`);
    fs.writeFileSync(
      manifestFile,
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2)
    );
    const sep = process.platform === 'win32' ? ';' : ':';
    const gitUsrBin =
      process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin' : '';
    const extraPath = gitUsrBin && fs.existsSync(gitUsrBin) ? `${gitUsrBin}${sep}` : '';
    const toPosix = p => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    return new Promise((resolve, reject) => {
      const child = spawn('sh', [toPosix(scriptPath), toPosix(destDir)], {
        env: {
          ...process.env,
          BUILD_MANIFEST: toPosix(manifestFile),
          PATH: `${extraPath}${process.env.PATH || ''}`,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr.on('data', chunk => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`fetch-plugins.sh timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 10000);
      child.on('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', status => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
  }

  it('checked-in container/build-manifest.json specifies valid sha256 digests', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(Array.isArray(manifest.plugins) && manifest.plugins.length > 0);
    for (const plugin of manifest.plugins) {
      assert.match(plugin.sha256, /^[0-9a-f]{64}$/);
      assert.match(plugin.archive, /^https:\/\//);
    }
  });

  it('downloads, verifies sha256, and extracts plugin files', async () => {
    statusMode = 'ok';
    const destDir = path.join(tmp, 'dest-ok');
    const result = await runFetch(
      {
        plugins: [
          { name: 'sample-plugin', archive: `${baseUrl}/sample.tgz`, sha256: archiveSha256 },
        ],
      },
      destDir
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(destDir, 'sample-plugin', 'main.js'), 'utf8'), 'console.log("ok");\n');
    assert.equal(
      fs.readFileSync(path.join(destDir, 'sample-plugin', 'locales', 'en', 'translation.json'), 'utf8'),
      '{"hello":"world"}\n'
    );
  });

  it('rejects archive when sha256 digest does not match before extracting', async () => {
    statusMode = 'ok';
    const destDir = path.join(tmp, 'dest-bad-sha');
    const result = await runFetch(
      {
        plugins: [
          { name: 'sample-plugin', archive: `${baseUrl}/sample.tgz`, sha256: '0'.repeat(64) },
        ],
      },
      destDir
    );
    assert.notEqual(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.equal(fs.existsSync(path.join(destDir, 'sample-plugin')), false);
  });

  it('rejects manifest entry without a valid sha256 digest', async () => {
    statusMode = 'ok';
    const destDir = path.join(tmp, 'dest-missing-sha');
    const result = await runFetch(
      {
        plugins: [{ name: 'sample-plugin', archive: `${baseUrl}/sample.tgz` }],
      },
      destDir
    );
    assert.notEqual(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /missing or invalid sha256/);
  });

  it('fails when download returns HTTP 404 instead of passing HTML to tar', async () => {
    statusMode = '404';
    const destDir = path.join(tmp, 'dest-404');
    const result = await runFetch(
      {
        plugins: [
          { name: 'sample-plugin', archive: `${baseUrl}/missing.tgz`, sha256: archiveSha256 },
        ],
      },
      destDir
    );
    assert.notEqual(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.equal(fs.existsSync(path.join(destDir, 'sample-plugin')), false);
  });

  it('rejects plugin names containing path traversal', async () => {
    statusMode = 'ok';
    const destDir = path.join(tmp, 'dest-traversal');
    const result = await runFetch(
      {
        plugins: [
          { name: '../evil', archive: `${baseUrl}/sample.tgz`, sha256: archiveSha256 },
        ],
      },
      destDir
    );
    assert.notEqual(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /invalid plugin name/);
  });

  it('rejects malformed JSON before fetching any plugins', async () => {
    const destDir = path.join(tmp, 'dest-malformed');
    const result = await runFetch('{"plugins": [', destDir);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /parse error|Invalid|Unfinished|Expected/i);
    assert.equal(fs.existsSync(destDir), false);
  });

  for (const [label, manifest] of [
    ['missing plugins', {}],
    ['non-array plugins', { plugins: {} }],
    ['empty document', ''],
    ['multiple documents', '{"plugins": []}\n{"plugins": []}'],
  ]) {
    it(`rejects a manifest with ${label}`, async () => {
      const destDir = path.join(tmp, `dest-${label.replaceAll(' ', '-')}`);
      const result = await runFetch(manifest, destDir);
      assert.notEqual(result.status, 0, result.stdout);
      assert.equal(fs.existsSync(destDir), false);
    });
  }

  for (const [index, name] of ['', ' ', 'a b', 'a\nb', 'a\r', '*', '.', null].entries()) {
    it(`rejects invalid plugin name ${JSON.stringify(name)} before fetching`, async () => {
      statusMode = 'ok';
      const destDir = path.join(tmp, `dest-invalid-name-${index}`);
      const result = await runFetch(
        {
          plugins: [
            { name: 'sample-plugin', archive: `${baseUrl}/sample.tgz`, sha256: archiveSha256 },
            { name, archive: `${baseUrl}/sample.tgz`, sha256: archiveSha256 },
          ],
        },
        destDir
      );
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /invalid plugin name/);
      assert.equal(fs.existsSync(destDir), false);
    });
  }

  it('rejects a manifest containing only an empty plugin name', async () => {
    const destDir = path.join(tmp, 'dest-empty-name');
    const result = await runFetch(
      { plugins: [{ name: '', archive: `${baseUrl}/sample.tgz`, sha256: archiveSha256 }] },
      destDir
    );
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /invalid plugin name/);
    assert.equal(fs.existsSync(destDir), false);
  });

  it('fetches every plugin in a valid multi-plugin manifest', async () => {
    statusMode = 'ok';
    const destDir = path.join(tmp, 'dest-multiple');
    const result = await runFetch(
      {
        plugins: ['first-plugin', 'second_plugin'].map(name => ({
          name,
          archive: `${baseUrl}/sample.tgz`,
          sha256: archiveSha256,
        })),
      },
      destDir
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(destDir).sort(), ['first-plugin', 'second_plugin']);
    for (const name of ['first-plugin', 'second_plugin']) {
      assert.equal(fs.readFileSync(path.join(destDir, name, 'main.js'), 'utf8'), 'console.log("ok");\n');
    }
  });

  it('accepts a manifest with an intentionally empty plugin list', async () => {
    const destDir = path.join(tmp, 'dest-empty-list');
    const result = await runFetch({ plugins: [] }, destDir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(destDir), false);
  });
});
