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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  copyTranslations,
  extractEmptyTranslations,
  loadTranslationFile,
  saveTranslationFile,
} from '../src/lib/translations';
import { Translations } from '../src/lib/types';

let testDir = '';

describe('translations module integration tests', () => {
  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-i18n-test-'));
    fs.mkdirSync(path.join(testDir, 'en'), { recursive: true });
    fs.mkdirSync(path.join(testDir, 'fr'), { recursive: true });
  });

  afterEach(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('saveTranslationFile and loadTranslationFile', () => {
    it('should save and load translation files', () => {
      const translations: Translations = {
        hello: 'Hello',
        world: 'World',
        missing: '',
      };

      const filePath = path.join(testDir, 'test.json');
      saveTranslationFile(filePath, translations);

      assert.equal(fs.existsSync(filePath), true);

      const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.deepEqual(loaded, translations);
    });

    it('should load translation file by namespace', () => {
      const translations: Translations = {
        key1: 'value1',
        key2: '',
      };

      const filePath = path.join(testDir, 'en', 'translation.json');
      saveTranslationFile(filePath, translations);

      const loaded = loadTranslationFile(testDir, 'en', 'translation');
      assert.deepEqual(loaded, translations);
    });

    it('should return null for non-existent files', () => {
      const loaded = loadTranslationFile(testDir, 'de', 'translation');
      assert.equal(loaded, null);
    });
  });

  describe('extractEmptyTranslations', () => {
    it('should extract empty translations to new file', () => {
      const translations: Translations = {
        key1: 'translated',
        key2: '',
        key3: 'translated too',
        key4: '',
      };

      const empty = extractEmptyTranslations(translations);

      assert.deepEqual(empty, {
        key2: '',
        key4: '',
      });
      assert.equal(Object.keys(empty).length, 2);
    });
  });

  describe('copyTranslations', () => {
    it('should copy missing translations between files', () => {
      const source: Translations = {
        key1: 'source1',
        key2: 'source2',
        key3: 'source3',
      };
      const dest: Translations = {
        key1: 'existing',
        key2: '',
        key3: '',
      };

      const result = copyTranslations(source, dest);

      assert.equal(result.copiedCount, 2);
      assert.equal(result.updatedTranslations.key1, 'existing');
      assert.equal(result.updatedTranslations.key2, 'source2');
      assert.equal(result.updatedTranslations.key3, 'source3');
    });

    it('should overwrite with force option', () => {
      const source: Translations = {
        key1: 'new value',
      };
      const dest: Translations = {
        key1: 'old value',
      };

      const result = copyTranslations(source, dest, { force: true });

      assert.equal(result.copiedCount, 1);
      assert.equal(result.updatedTranslations.key1, 'new value');
    });

    it('should add new keys with all option', () => {
      const source: Translations = {
        key1: 'value1',
        key2: 'value2',
      };
      const dest: Translations = {
        key1: 'existing',
      };

      const result = copyTranslations(source, dest, { all: true });

      assert.equal(result.copiedCount, 1);
      assert.equal(result.updatedTranslations.key2, 'value2');
    });
  });
});
