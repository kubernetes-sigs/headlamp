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

import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import Pod from '../../lib/k8s/pod';
import { PodMetrics } from '../../lib/k8s/PodMetrics';
import { TestContext } from '../../test';
import PodList from './List';

const { dispatchEvent } = vi.hoisted(() => ({ dispatchEvent: vi.fn() }));

// Like the real hook, return a new function on every render.
vi.mock('../../redux/headlampEventSlice', async importOriginal => ({
  ...(await importOriginal<typeof import('../../redux/headlampEventSlice')>()),
  useEventCallback: () => (data: unknown) => dispatchEvent(data),
}));

vi.mock('../common/Resource/ResourceListView', () => ({ default: () => null }));

const noPods: Pod[] = [];
const pods = [new Pod({ metadata: { name: 'web', uid: 'web-uid' } } as any)];

function mockPodList(items: Pod[], errors: ApiError[] | null = null) {
  vi.spyOn(Pod, 'useList').mockReturnValue({ items, errors } as any);
}

const podList = () => (
  <TestContext>
    <PodList />
  </TestContext>
);

describe('PodList list view event', () => {
  beforeEach(() => {
    dispatchEvent.mockClear();
    vi.spyOn(PodMetrics, 'useList').mockReturnValue({ items: [] } as any);
    mockPodList(noPods);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is not sent again when nothing changes', () => {
    const { rerender } = render(podList());

    rerender(podList());

    expect(dispatchEvent).toHaveBeenCalledTimes(1);
  });

  it('is sent again when the pods change', () => {
    const { rerender } = render(podList());

    mockPodList(pods);
    rerender(podList());

    expect(dispatchEvent).toHaveBeenCalledTimes(2);
    expect(dispatchEvent).toHaveBeenLastCalledWith(expect.objectContaining({ resources: pods }));
  });

  it('is sent again when the errors change', () => {
    const { rerender } = render(podList());
    const error = new ApiError('forbidden');

    mockPodList(noPods, [error]);
    rerender(podList());

    expect(dispatchEvent).toHaveBeenCalledTimes(2);
    expect(dispatchEvent).toHaveBeenLastCalledWith(expect.objectContaining({ error }));
  });
});
