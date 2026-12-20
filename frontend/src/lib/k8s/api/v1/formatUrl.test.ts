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

import { describe, expect, it } from 'vitest';
import { asQuery, buildUrl, combinePath, getApiRoot } from './formatUrl';

describe('formatUrl', () => {
  describe('buildUrl', () => {
    it('joins URL parts and filters out empty strings', () => {
      expect(buildUrl(['/api', '', 'v1', 'pods'])).toBe('/api/v1/pods');
    });

    it('appends query parameters to string URLs', () => {
      expect(buildUrl('/api/v1/pods', { limit: 10, labelSelector: 'app=web' })).toBe(
        '/api/v1/pods?limit=10&labelSelector=app%3Dweb'
      );
    });

    it('returns the URL unchanged when query params are omitted or undefined', () => {
      expect(buildUrl('/api/v1/pods')).toBe('/api/v1/pods');
      expect(buildUrl('/api/v1/pods', { limit: undefined, watch: undefined })).toBe('/api/v1/pods');
    });
  });

  describe('combinePath', () => {
    it('combines paths with a single slash regardless of edge slashes', () => {
      expect(combinePath('/api/v1/', '/pods')).toBe('/api/v1/pods');
      expect(combinePath('/api/v1', 'pods')).toBe('/api/v1/pods');
      expect(combinePath('/api/v1/', 'pods')).toBe('/api/v1/pods');
      expect(combinePath('/api/v1', '/pods')).toBe('/api/v1/pods');
    });
  });

  describe('getApiRoot', () => {
    it('returns /apis/<group>/<version> when group is provided', () => {
      expect(getApiRoot('apps', 'v1')).toBe('/apis/apps/v1');
    });

    it('returns api/<version> when group is empty', () => {
      expect(getApiRoot('', 'v1')).toBe('api/v1');
    });
  });

  describe('asQuery', () => {
    it('returns empty string when queryParams is undefined or empty', () => {
      expect(asQuery()).toBe('');
      expect(asQuery({})).toBe('');
    });

    it('omits parameters with undefined values', () => {
      expect(asQuery({ labelSelector: undefined, limit: undefined })).toBe('');
      expect(asQuery({ labelSelector: undefined, limit: 5 })).toBe('?limit=5');
    });

    it('converts numeric limit to string and preserves string limit', () => {
      expect(asQuery({ limit: 0 })).toBe('?limit=0');
      expect(asQuery({ limit: 25 })).toBe('?limit=25');
      expect(asQuery({ limit: '50' })).toBe('?limit=50');
    });

    it('encodes multiple query parameters', () => {
      expect(asQuery({ fieldSelector: 'status.phase=Running', resourceVersion: '1234' })).toBe(
        '?fieldSelector=status.phase%3DRunning&resourceVersion=1234'
      );
    });
  });
});
