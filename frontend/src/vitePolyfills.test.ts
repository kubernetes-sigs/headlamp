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

import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';

// Vite and esbuild must run in Node, not the jsdom test environment.
test('Vite only polyfills process locally in development dependencies', () => {
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { build } from 'esbuild';
        import { runInNewContext } from 'node:vm';
        import { resolveConfig } from 'vite';

        const config = await resolveConfig({}, 'serve');
        const { banner, inject } = config.optimizeDeps.esbuildOptions;
        const output = await build({
          stdin: { contents: 'globalThis.result = typeof process.nextTick;' },
          inject,
          platform: 'browser',
          bundle: true,
          write: false,
        });
        const browser = {};
        runInNewContext(output.outputFiles[0].text, browser);
        console.log(JSON.stringify({
          sourceBanner: config.esbuild.banner,
          dependencyBanner: banner?.js,
          dependencyProcess: browser.result,
          hasGlobalProcess: 'process' in browser,
        }));
      `,
    ],
    { cwd: process.cwd(), encoding: 'utf8' }
  );
  const { sourceBanner, dependencyBanner, dependencyProcess, hasGlobalProcess } = JSON.parse(
    result.trim()
  );

  expect(sourceBanner).not.toContain('globalThis.process');
  expect(dependencyBanner).not.toContain('globalThis.process');
  expect(dependencyProcess).toBe('function');
  expect(hasGlobalProcess).toBe(false);
});
