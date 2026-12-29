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

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { default: signWindowsFile } = require('../windows/sign');

describe('Windows signing with a product signer', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-windows-sign-'));
    vi.stubEnv('ESRP_PATH', path.join(directory, 'missing-esrp.exe'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function useSigner(body: string) {
    const signer = path.join(directory, 'signer.cjs');
    fs.writeFileSync(signer, `exports.sign = async filePath => { ${body} };`);
    vi.stubEnv('HEADLAMP_WINDOWS_SIGNER', signer);
  }

  it('signs with it instead of ESRP, including the uninstaller ESRP skips', async () => {
    const uninstaller = path.join(directory, '__uninstaller-nsis-headlamp.exe');
    fs.writeFileSync(uninstaller, 'unsigned');
    useSigner(`require('node:fs').writeFileSync(filePath, 'signed');`);

    await signWindowsFile({ path: uninstaller });

    expect(fs.readFileSync(uninstaller, 'utf8')).toBe('signed');
  });

  it('stops packaging when it fails', async () => {
    useSigner(`throw new Error('signing service unavailable');`);

    await expect(signWindowsFile({ path: 'app.exe' })).rejects.toThrow(
      'signing service unavailable'
    );
  });
});
