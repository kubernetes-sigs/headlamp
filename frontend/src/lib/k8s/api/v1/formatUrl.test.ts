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
    it('joins array URL parts and filters out falsy segments', () => {
      expect(buildUrl(['/api/v1', '', 'namespaces', 'default', 'pods'])).toBe(
        '/api/v1/namespaces/default/pods'
      );
    });

    it('returns string URL as-is when no query params are provided', () => {
      expect(buildUrl('/api/v1/pods')).toBe('/api/v1/pods');
    });

    it('appends query parameters when provided', () => {
      expect(buildUrl(['/api/v1', 'pods'], { labelSelector: 'app=web', limit: 10 })).toBe(
        '/api/v1/pods?labelSelector=app%3Dweb&limit=10'
      );
    });
  });

  describe('combinePath', () => {
    it('combines paths with a single slash regardless of leading/trailing slashes', () => {
      expect(combinePath('/api/v1/', '/pods')).toBe('/api/v1/pods');
      expect(combinePath('/api/v1', 'pods')).toBe('/api/v1/pods');
      expect(combinePath('/api/v1/', 'pods')).toBe('/api/v1/pods');
      expect(combinePath('/api/v1', '/pods')).toBe('/api/v1/pods');
    });
  });

  describe('getApiRoot', () => {
    it('returns /apis/{group}/{version} when group is provided', () => {
      expect(getApiRoot('apps', 'v1')).toBe('/apis/apps/v1');
    });

    it('returns api/{version} when group is empty', () => {
      expect(getApiRoot('', 'v1')).toBe('api/v1');
    });
  });

  describe('asQuery', () => {
    it('returns empty string when queryParams is undefined or empty', () => {
      expect(asQuery()).toBe('');
      expect(asQuery({})).toBe('');
    });

    it('converts numeric limit to string', () => {
      expect(asQuery({ limit: 50 })).toBe('?limit=50');
    });

    it('keeps string limit as-is', () => {
      expect(asQuery({ limit: '25' })).toBe('?limit=25');
    });

    it('omits limit when it is not a string or number', () => {
      expect(asQuery({ labelSelector: 'env=prod', limit: undefined })).toBe(
        '?labelSelector=env%3Dprod'
      );
    });

    it('returns empty string when limit was the only key and omitted', () => {
      expect(asQuery({ limit: undefined })).toBe('');
    });
  });
});
