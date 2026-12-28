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
import { getPodEphemeralStorageUsedBytes } from './nodeSummaryApi';

describe('getPodEphemeralStorageUsedBytes', () => {
  it('returns zero when there are no Pods', () => {
    expect(getPodEphemeralStorageUsedBytes({ pods: [] })).toBe(0);
  });

  it('sums Pod usedBytes values', () => {
    expect(
      getPodEphemeralStorageUsedBytes({
        pods: [
          { 'ephemeral-storage': { usedBytes: 1024 } },
          { 'ephemeral-storage': { usedBytes: 2048 } },
        ],
      })
    ).toBe(3072);
  });

  it('returns unknown when usedBytes is absent', () => {
    expect(
      getPodEphemeralStorageUsedBytes({
        pods: [{ 'ephemeral-storage': { capacityBytes: 4096, availableBytes: 1024 } }],
      })
    ).toBe(-1);
  });

  it('returns unknown when Summary API Pods are missing', () => {
    expect(getPodEphemeralStorageUsedBytes(null)).toBe(-1);
    expect(getPodEphemeralStorageUsedBytes({ node: { fs: { usedBytes: 4096 } } })).toBe(-1);
  });

  it('returns unknown instead of undercounting partial Pod data', () => {
    expect(
      getPodEphemeralStorageUsedBytes({
        pods: [{ 'ephemeral-storage': { usedBytes: 1024 } }, { 'ephemeral-storage': {} }],
      })
    ).toBe(-1);
  });
});
