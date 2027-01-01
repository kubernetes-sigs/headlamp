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
import os from 'node:os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  areDevelopmentPluginsEnabled,
  getAdminSettingsPath,
  loadSettings,
  saveSettings,
  setDevelopmentPluginsEnabled,
} from './settings';

function tmpPath(): string {
  return path.join(os.tmpdir(), `settings-test-${Date.now()}-${Math.random()}.json`);
}

describe('settings load/save', () => {
  let filePath: string;

  beforeEach(() => {
    filePath = tmpPath();
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  });

  describe('admin settings path', () => {
    it('uses standard machine-wide locations on macOS and Windows', () => {
      expect(getAdminSettingsPath('darwin', {})).toBe(
        '/Library/Application Support/Headlamp/settings.json'
      );
      expect(getAdminSettingsPath('win32', { ProgramData: 'D:\\ProgramData' })).toBe(
        'D:\\ProgramData\\Headlamp\\settings.json'
      );
    });

    it('uses the product name for machine-wide admin settings locations', () => {
      expect(getAdminSettingsPath('darwin', {}, 'Example Desktop')).toBe(
        '/Library/Application Support/Example Desktop/settings.json'
      );
      expect(getAdminSettingsPath('win32', {}, 'Example Desktop')).toBe(
        'C:\\ProgramData\\Example Desktop\\settings.json'
      );
      expect(getAdminSettingsPath('linux', {}, 'Example Desktop')).toBe(
        '/etc/example-desktop/settings.json'
      );
    });

    it('allows managed launchers to select a settings file', () => {
      expect(
        getAdminSettingsPath('win32', { HEADLAMP_ADMIN_SETTINGS: 'D:\\Managed\\headlamp.json' })
      ).toBe('D:\\Managed\\headlamp.json');
    });
  });

  afterEach(() => {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  });

  it('loadSettings returns {} when file does not exist', () => {
    expect(fs.existsSync(filePath)).toBe(false);
    const res = loadSettings(filePath);
    expect(res).toEqual({});
  });

  it('saveSettings writes JSON and loadSettings reads it back', () => {
    const obj = { a: 1, b: 'two', nested: { ok: true } };
    saveSettings(filePath, obj);
    expect(fs.existsSync(filePath)).toBe(true);

    const raw = fs.readFileSync(filePath, 'utf-8');
    expect(raw).toBe(JSON.stringify(obj));

    const loaded = loadSettings(filePath);
    expect(loaded).toEqual(obj);
  });

  it('loadSettings returns {} for invalid JSON content', () => {
    fs.writeFileSync(filePath, 'not-a-json', 'utf-8');
    const res = loadSettings(filePath);
    expect(res).toEqual({});
  });

  it('loadSettings returns {} when reading a directory path (read error)', () => {
    // point to a directory to force read error
    const dirPath = os.tmpdir();
    const res = loadSettings(dirPath);
    expect(res).toEqual({});
  });

  it('keeps development plugins disabled unless the setting is exactly true', () => {
    expect(areDevelopmentPluginsEnabled(filePath)).toBe(false);
    saveSettings(filePath, { developmentPlugins: 'true' });
    expect(areDevelopmentPluginsEnabled(filePath)).toBe(false);
    saveSettings(filePath, { developmentPlugins: true });
    expect(areDevelopmentPluginsEnabled(filePath)).toBe(true);
  });

  it('keeps development plugins disabled for non-object settings', () => {
    fs.writeFileSync(filePath, 'null', 'utf-8');

    expect(areDevelopmentPluginsEnabled(filePath)).toBe(false);
  });

  it('persists development plugin opt-in without replacing other settings', () => {
    saveSettings(filePath, { existing: 'value' });

    setDevelopmentPluginsEnabled(true, filePath);

    expect(loadSettings(filePath)).toEqual({ existing: 'value', developmentPlugins: true });
  });

  it('replaces non-object settings when persisting development plugin opt-in', () => {
    fs.writeFileSync(filePath, 'null', 'utf-8');

    setDevelopmentPluginsEnabled(true, filePath);

    expect(loadSettings(filePath)).toEqual({ developmentPlugins: true });
  });
  it.skipIf(process.platform === 'win32')('keeps settings.json readable only by its owner', () => {
    fs.writeFileSync(filePath, '{}', { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
    const previousUmask = process.umask(0o022);

    try {
      saveSettings(filePath, { mcp: { servers: { example: { env: { TOKEN: 'secret' } } } } });
    } finally {
      process.umask(previousUmask);
    }

    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('keeps the existing settings when writing new settings fails', () => {
    const saved = { confirmedCommands: { 'plugin-a': { minikube: true } } };
    saveSettings(filePath, saved);
    const realWriteFileSync = fs.writeFileSync;
    const writeFileSync = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data) => {
      realWriteFileSync(file, String(data).slice(0, 10));
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });

    try {
      expect(() => saveSettings(filePath, { ...saved, mcp: { enabled: true } })).toThrow(
        'no space left on device'
      );
    } finally {
      writeFileSync.mockRestore();
    }

    expect(loadSettings(filePath)).toEqual(saved);
    expect(
      fs
        .readdirSync(path.dirname(filePath))
        .filter(name => name.startsWith(path.basename(filePath)))
    ).toEqual([path.basename(filePath)]);
  });
});
