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

import { createLocation } from 'history';
import { expect, it } from 'vitest';

it('leaves native URI decoding and unrelated URLs unchanged when the router is imported', async () => {
  const nativeDecoder = globalThis.decodeURI;
  const url = '/reports/July%20Report.pdf?next=/c/team%252Bprod#part%20one';
  const expected = '/reports/July Report.pdf?next=/c/team%2Bprod#part one';
  expect(nativeDecoder(url)).toBe(expected);
  expect(createLocation(url).pathname).toBe('/reports/July Report.pdf');

  await import('./clusterHistory');

  expect(globalThis.decodeURI).toBe(nativeDecoder);
  expect(decodeURI(url)).toBe(expected);
  expect(decodeURI('/c/team%252Bprod')).toBe('/c/team%2Bprod');
  expect(createLocation(url).pathname).toBe('/reports/July Report.pdf');
  expect(createLocation('/reports/July%20Report.pdf?x=1').search).toBe('?x=1');
  expect(createLocation('/c/team%252Bprod/pods').pathname).toBe('/c/team%252Bprod/pods');
});
