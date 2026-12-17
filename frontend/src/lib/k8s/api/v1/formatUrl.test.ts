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
import type { QueryParameters } from './queryParameters';

describe('buildUrl', () => {
  it('returns a URL when given a string path', () => {
    expect(buildUrl('/api/v1/pods')).toBe('/api/v1/pods');
  });

  it('joins URL parts with a slash', () => {
    expect(buildUrl(['api', 'v1', 'pods'])).toBe('api/v1/pods');
  });

  it('filters empty URL segments', () => {
    expect(buildUrl(['api', '', 'v1', '', 'pods'])).toBe('api/v1/pods');
  });

  it('appends query parameters to the URL', () => {
    expect(buildUrl('/api/v1/pods', { limit: 10 })).toBe('/api/v1/pods?limit=10');
  });
});

describe('combinePath', () => {
  it('combines paths without existing boundary slashes', () => {
    expect(combinePath('/api/v1', 'pods')).toBe('/api/v1/pods');
  });

  it('removes the trailing slash from the base path', () => {
    expect(combinePath('/api/v1/', 'pods')).toBe('/api/v1/pods');
  });

  it('removes the leading slash from the path', () => {
    expect(combinePath('/api/v1', '/pods')).toBe('/api/v1/pods');
  });

  it('handles a trailing slash in the base and a leading slash in the path', () => {
    expect(combinePath('/api/v1/', '/pods')).toBe('/api/v1/pods');
  });
});

describe('getApiRoot', () => {
  it('returns the core API root for an empty API group', () => {
    expect(getApiRoot('', 'v1')).toBe('api/v1');
  });

  it('returns the API root for a named API group', () => {
    expect(getApiRoot('apps', 'v1')).toBe('/apis/apps/v1');
  });
});

describe('asQuery', () => {
  it('returns an empty string when query parameters are undefined', () => {
    expect(asQuery(undefined)).toBe('');
  });

  it('returns an empty string for an empty object', () => {
    expect(asQuery({})).toBe('');
  });

  it('converts a numeric limit to a string', () => {
    expect(asQuery({ limit: 10 })).toBe('?limit=10');
  });

  it('accepts a string limit', () => {
    expect(asQuery({ limit: '10' })).toBe('?limit=10');
  });

  it('keeps a limit of zero', () => {
    expect(asQuery({ limit: 0 })).toBe('?limit=0');
  });

  it('keeps a string limit of zero', () => {
    expect(asQuery({ limit: '0' })).toBe('?limit=0');
  });

  it('omits an undefined limit', () => {
    expect(asQuery({ limit: undefined })).toBe('');
  });

  it('omits an invalid limit while preserving other query parameters', () => {
    const queryParams = { limit: null, continue: 'next-page' } as unknown as QueryParameters;

    expect(asQuery(queryParams)).toBe('?continue=next-page');
  });
});
