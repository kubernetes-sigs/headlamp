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

import { describe, expect, it } from 'vitest';
import { escapeSettingsPathSegment, joinSettingsPath, splitSettingsPath } from './settingsPath';

describe('escapeSettingsPathSegment', () => {
  it('escapes dots and backslashes', () => {
    expect(escapeSettingsPathSegment('a.b')).toBe('a\\.b');
    expect(escapeSettingsPathSegment('a\\b')).toBe('a\\\\b');
    expect(escapeSettingsPathSegment('plain')).toBe('plain');
  });
});

describe('joinSettingsPath', () => {
  it('joins segments with dots', () => {
    expect(joinSettingsPath('clusters', 'prod', 'name')).toBe('clusters.prod.name');
  });

  it('escapes dots inside a segment so it stays one segment', () => {
    expect(joinSettingsPath('clusters', 'my.cluster', 'name')).toBe('clusters.my\\.cluster.name');
  });
});

describe('splitSettingsPath', () => {
  it('splits on unescaped dots', () => {
    expect(splitSettingsPath('clusters.prod.name')).toEqual(['clusters', 'prod', 'name']);
  });

  it('keeps escaped dots inside a segment', () => {
    expect(splitSettingsPath('clusters.my\\.cluster.name')).toEqual([
      'clusters',
      'my.cluster',
      'name',
    ]);
  });

  it('round-trips segments containing dots and backslashes', () => {
    const segments = ['clusters', 'a.b', 'c\\d', 'plain'];
    expect(splitSettingsPath(joinSettingsPath(...segments))).toEqual(segments);
  });

  it('keeps a trailing backslash', () => {
    expect(splitSettingsPath('a\\')).toEqual(['a\\']);
  });

  it('returns a single empty segment for an empty path', () => {
    expect(splitSettingsPath('')).toEqual(['']);
  });
});
