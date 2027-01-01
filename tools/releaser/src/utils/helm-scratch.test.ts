/*
 * Copyright 2025 The Kubernetes Authors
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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

for (const fail of [false, true]) {
  test(
    `Helm regeneration preserves local scratch notes and cleans temporary files (failure=${fail})`,
    {
      skip: process.platform === 'win32' ? 'Requires POSIX bash and executable Helm stub' : false,
    },
    () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-scratch-'));
      try {
        const tests = path.join(repo, 'charts/headlamp/tests');
        fs.mkdirSync(path.join(tests, 'expected_templates'), { recursive: true });
        fs.mkdirSync(path.join(tests, 'test_cases'));
        fs.mkdirSync(path.join(tests, 'update_default.yaml'));
        const note = path.join(tests, 'update_default.yaml/note.txt');
        fs.writeFileSync(note, 'precious local note');
        fs.writeFileSync(
          path.join(repo, 'charts/headlamp/Chart.yaml'),
          'version: 1.2.3\nappVersion: 1.2.3\n'
        );
        fs.writeFileSync(path.join(repo, 'charts/headlamp/values.yaml'), '{}');
        const scratch = path.join(repo, 'temporary files');
        const bin = path.join(repo, 'bin');
        fs.mkdirSync(scratch);
        fs.mkdirSync(bin);
        fs.writeFileSync(
          path.join(bin, 'helm'),
          fail ? '#!/bin/bash\nexit 17\n' : '#!/bin/bash\nprintf "rendered manifest\\n"\n',
          { mode: 0o755 }
        );
        const run = () =>
          execFileSync(
            'bash',
            [
              fileURLToPath(
                new URL('../../../../charts/headlamp/tests/update-version.sh', import.meta.url)
              ),
            ],
            {
              cwd: repo,
              env: {
                ...process.env,
                TMPDIR: scratch,
                PATH: bin + path.delimiter + process.env.PATH,
              },
              stdio: 'pipe',
            }
          );
        if (fail) assert.throws(run, { status: 17 });
        else {
          run();
          assert.equal(
            fs.readFileSync(path.join(tests, 'expected_templates/default.yaml'), 'utf8'),
            'rendered manifest\n'
          );
        }
        assert.deepEqual(fs.readdirSync(path.dirname(note)), ['note.txt']);
        assert.equal(fs.readFileSync(note, 'utf8'), 'precious local note');
        assert.deepEqual(fs.readdirSync(scratch), []);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }
  );
}
