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

import { app } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'path';

export const SETTINGS_PATH = path.join(app?.getPath('userData') || 'testing', 'settings.json');
const DEVELOPMENT_PLUGINS_SETTING = 'developmentPlugins';

export function getAdminSettingsName(productName: string = 'Headlamp'): string {
  return (
    productName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'headlamp'
  );
}

function getAdminSettingsDirectoryName(productName: string, platform: NodeJS.Platform): string {
  const safeName = productName
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (!safeName) {
    return platform === 'linux' ? 'headlamp' : 'Headlamp';
  }
  return platform === 'linux' ? getAdminSettingsName(safeName) : safeName;
}

export function getAdminSettingsPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  productName = 'Headlamp'
): string | undefined {
  if (env.HEADLAMP_ADMIN_SETTINGS) {
    return env.HEADLAMP_ADMIN_SETTINGS;
  }
  const settingsName = getAdminSettingsDirectoryName(productName, platform);
  if (platform === 'darwin') {
    return path.posix.join('/Library/Application Support', settingsName, 'settings.json');
  }
  if (platform === 'win32') {
    return path.win32.join(env.ProgramData || 'C:\\ProgramData', settingsName, 'settings.json');
  }
  if (platform === 'linux') {
    return path.posix.join('/etc', settingsName, 'settings.json');
  }
  return undefined;
}

function asSettingsObject(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

/**
 * Loads the user settings.
 * If the settings file does not exist, an empty object is returned.
 * @returns The settings object.
 */
export function loadSettings(settingsPath: string): Record<string, any> {
  try {
    const data = fs.readFileSync(settingsPath, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    return {};
  }
}

/**
 * Saves the user settings.
 * @param settings - The settings object to save.
 */
export function saveSettings(settingsPath: string, settings: Record<string, any>) {
  const temporaryFile = `${settingsPath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(settings), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(temporaryFile, settingsPath);
  } finally {
    fs.rmSync(temporaryFile, { force: true });
  }
}

/**
 * Reads whether packaged apps may load development plugins and issue capabilities to them.
 *
 * @param settingsPath - Settings file to read.
 * @returns Whether Plugin Development Mode is explicitly enabled.
 */
export function areDevelopmentPluginsEnabled(settingsPath: string = SETTINGS_PATH): boolean {
  return asSettingsObject(loadSettings(settingsPath))[DEVELOPMENT_PLUGINS_SETTING] === true;
}

/**
 * Persists whether packaged apps may load development plugins and issue capabilities to them.
 *
 * @param enabled - Whether Plugin Development Mode should be enabled.
 * @param settingsPath - Settings file to update.
 */
export function setDevelopmentPluginsEnabled(
  enabled: boolean,
  settingsPath: string = SETTINGS_PATH
): void {
  const settings = asSettingsObject(loadSettings(settingsPath));
  settings[DEVELOPMENT_PLUGINS_SETTING] = enabled;
  saveSettings(settingsPath, settings);
}
