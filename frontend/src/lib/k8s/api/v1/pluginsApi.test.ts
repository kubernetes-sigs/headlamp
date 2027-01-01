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

import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { request } from './clusterRequests';
import { deletePlugin } from './pluginsApi';

vi.mock('./clusterRequests', () => ({ request: vi.fn() }));
vi.mock('../../../../helpers/getHeadlampAPIHeaders', () => ({ getHeadlampAPIHeaders: vi.fn() }));

describe('deletePlugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getHeadlampAPIHeaders).mockReturnValue({});
  });

  it('deletes without a location filter and accepts an empty response', async () => {
    vi.mocked(request).mockResolvedValueOnce(undefined);

    await expect(deletePlugin('example')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      '/plugins/example',
      { method: 'DELETE', headers: {} },
      false,
      false
    );
  });

  it.each(['development', 'user'] as const)(
    'targets the %s location with backend headers',
    async type => {
      const headers = { 'X-HEADLAMP_BACKEND-TOKEN': 'test-token' };
      vi.mocked(getHeadlampAPIHeaders).mockReturnValue(headers);
      const response = { message: 'Plugin deleted' };
      vi.mocked(request).mockResolvedValueOnce(response);

      await expect(deletePlugin('example', type)).resolves.toEqual(response);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        `/plugins/example?type=${type}`,
        { method: 'DELETE', headers },
        false,
        false
      );
    }
  );

  it('propagates the backend error without retrying a different location', async () => {
    const error = new Error('Plugin not found');
    vi.mocked(request).mockRejectedValueOnce(error);

    await expect(deletePlugin('missing', 'development')).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
