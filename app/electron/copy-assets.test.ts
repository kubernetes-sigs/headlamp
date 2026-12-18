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

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { copyIcons, copyPlugins } = require('../scripts/copy-assets.js') as {
  copyIcons: (options?: { sourceDir?: string; destinationDir?: string }) => string[];
  copyPlugins: (options?: { sourceDir?: string; destinationDir?: string }) => void;
};

const scriptPath = path.resolve(__dirname, '../scripts/copy-assets.js');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('copy-assets', () => {
  describe('copyIcons', () => {
    it('copies top-level icon files flat and ignores non-icons and subdirectories', () => {
      const root = createTempDir('headlamp-copy-icons-');
      const sourceDir = path.join(root, 'frontend-build');
      const destinationDir = path.join(root, 'build', 'icons');

      fs.mkdirSync(path.join(sourceDir, 'nested.png'), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'icon.ico'), 'ico');
      fs.writeFileSync(path.join(sourceDir, 'icon.icns'), 'icns');
      fs.writeFileSync(path.join(sourceDir, 'android-chrome-512x512.png'), 'png');
      fs.writeFileSync(path.join(sourceDir, 'logo.svg'), 'svg');
      fs.writeFileSync(path.join(sourceDir, 'index.html'), 'html');
      fs.writeFileSync(path.join(sourceDir, 'nested.png', 'child.png'), 'child');

      const copied = copyIcons({ sourceDir, destinationDir });

      expect(copied).toEqual(['android-chrome-512x512.png', 'icon.icns', 'icon.ico', 'logo.svg']);
      expect(fs.readdirSync(destinationDir).sort()).toEqual(copied);
      expect(fs.readFileSync(path.join(destinationDir, 'icon.ico'), 'utf8')).toBe('ico');
      expect(fs.existsSync(path.join(destinationDir, 'index.html'))).toBe(false);
      expect(fs.existsSync(path.join(destinationDir, 'nested.png'))).toBe(false);
    });

    it('throws when the source directory is missing or not a directory', () => {
      const root = createTempDir('headlamp-copy-icons-err-');
      const fileSource = path.join(root, 'not-a-dir');
      const destinationDir = path.join(root, 'out');
      fs.writeFileSync(fileSource, 'file');

      expect(() => copyIcons({ sourceDir: path.join(root, 'missing'), destinationDir })).toThrow(
        /does not exist/
      );
      expect(() => copyIcons({ sourceDir: fileSource, destinationDir })).toThrow(
        /must be a real directory/
      );
    });

    it.runIf(process.platform !== 'win32')(
      'skips icon symlinks and rejects symlinked source',
      () => {
        const root = createTempDir('headlamp-copy-icons-symlink-');
        const sourceDir = path.join(root, 'frontend-build');
        const linkDir = path.join(root, 'link');
        const destinationDir = path.join(root, 'build', 'icons');
        const outsideFile = path.join(root, 'outside.png');

        fs.mkdirSync(sourceDir);
        fs.writeFileSync(path.join(sourceDir, 'icon.ico'), 'ico');
        fs.writeFileSync(outsideFile, 'secret');
        fs.symlinkSync(outsideFile, path.join(sourceDir, 'linked.png'));
        fs.symlinkSync(sourceDir, linkDir);

        expect(copyIcons({ sourceDir, destinationDir })).toEqual(['icon.ico']);
        expect(fs.existsSync(path.join(destinationDir, 'linked.png'))).toBe(false);
        expect(() => copyIcons({ sourceDir: linkDir, destinationDir })).toThrow(
          /must be a real directory/
        );
      }
    );
  });

  describe('copyPlugins', () => {
    it('replaces stale destination contents and recursively copies plugin files', () => {
      const root = createTempDir('headlamp-copy-plugins-');
      const sourceDir = path.join(root, '.plugins');
      const destinationDir = path.join(root, 'build', '.plugins');

      fs.mkdirSync(path.join(destinationDir, 'stale-plugin'), { recursive: true });
      fs.writeFileSync(path.join(destinationDir, 'stale-plugin', 'main.js'), 'old');

      fs.mkdirSync(path.join(sourceDir, 'app-catalog', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'app-catalog', 'package.json'), '{"name":"catalog"}');
      fs.writeFileSync(path.join(sourceDir, 'app-catalog', 'dist', 'main.js'), 'new');

      copyPlugins({ sourceDir, destinationDir });

      expect(fs.existsSync(path.join(destinationDir, 'stale-plugin'))).toBe(false);
      expect(
        fs.readFileSync(path.join(destinationDir, 'app-catalog', 'package.json'), 'utf8')
      ).toBe('{"name":"catalog"}');
      expect(
        fs.readFileSync(path.join(destinationDir, 'app-catalog', 'dist', 'main.js'), 'utf8')
      ).toBe('new');
    });

    it('creates an empty destination directory when the source directory does not exist', () => {
      const root = createTempDir('headlamp-copy-plugins-empty-');
      const destinationDir = path.join(root, 'build', '.plugins');
      fs.mkdirSync(destinationDir, { recursive: true });
      fs.writeFileSync(path.join(destinationDir, 'stale.js'), 'old');

      copyPlugins({ sourceDir: path.join(root, 'missing'), destinationDir });

      expect(fs.readdirSync(destinationDir)).toEqual([]);
    });

    it('rejects a non-directory plugins source path', () => {
      const root = createTempDir('headlamp-copy-plugins-file-');
      const fileSource = path.join(root, 'not-a-dir');
      const destinationDir = path.join(root, 'build', '.plugins');
      fs.writeFileSync(fileSource, 'file');

      expect(() => copyPlugins({ sourceDir: fileSource, destinationDir })).toThrow(
        /must be a real directory/
      );
    });

    it.runIf(process.platform !== 'win32')(
      'rejects symlinks as the source directory or inside plugins',
      () => {
        const root = createTempDir('headlamp-copy-plugins-symlink-');
        const sourceDir = path.join(root, '.plugins');
        const linkedSource = path.join(root, 'linked-plugins');
        const destinationDir = path.join(root, 'build', '.plugins');
        const outside = path.join(root, 'outside.txt');

        fs.mkdirSync(path.join(sourceDir, 'my-plugin'), { recursive: true });
        fs.writeFileSync(outside, 'outside');
        fs.symlinkSync(sourceDir, linkedSource);

        expect(() => copyPlugins({ sourceDir: linkedSource, destinationDir })).toThrow(
          /must be a real directory/
        );

        fs.symlinkSync(outside, path.join(sourceDir, 'my-plugin', 'escape.txt'));
        expect(() => copyPlugins({ sourceDir, destinationDir })).toThrow(
          /Refusing to copy symlink/
        );
      }
    );
  });

  describe('CLI', () => {
    it('rejects missing or unknown targets with a non-zero exit code', () => {
      for (const args of [[], ['unknown'], ['icons', 'extra']]) {
        const result = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
      }
    });
  });
});
