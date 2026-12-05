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

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { KubeObject } from '../../../lib/k8s/KubeObject';
import CompareMultipleButton, {
  canCompareResources,
  getComparisonLabel,
} from './CompareMultipleButton';

const { mockActivityClose, mockActivityLaunch, mockEnqueueSnackbar, mockFetchLatestKubeObject } =
  vi.hoisted(() => ({
    mockActivityClose: vi.fn(),
    mockActivityLaunch: vi.fn(),
    mockEnqueueSnackbar: vi.fn(),
    mockFetchLatestKubeObject: vi.fn(),
  }));

vi.mock('notistack', () => ({
  useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
}));

vi.mock('../../activity/Activity', () => ({
  Activity: {
    close: (...args: unknown[]) => mockActivityClose(...args),
    launch: (...args: unknown[]) => mockActivityLaunch(...args),
  },
}));

vi.mock('./fetchLatestKubeObject', () => ({
  fetchLatestKubeObject: (...args: unknown[]) => mockFetchLatestKubeObject(...args),
}));

vi.mock('../ActionButton', () => ({
  default: ({
    onClick,
    iconButtonProps,
  }: {
    onClick: () => void;
    iconButtonProps?: { disabled?: boolean };
  }) => (
    <button onClick={onClick} disabled={iconButtonProps?.disabled}>
      Compare
    </button>
  ),
}));

vi.mock('./ResourceComparison', () => ({
  default: () => null,
}));

vi.mock('@iconify/react', () => ({
  Icon: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function makeObject(
  name: string,
  cluster: string,
  {
    kind = 'Deployment',
    apiVersion = 'apps/v1',
    namespace = 'default' as string | null,
    extraJsonData = {} as Record<string, unknown>,
  } = {}
) {
  const metadata = { name, namespace: namespace ?? undefined, uid: `${cluster}-${name}` };
  return {
    cluster,
    kind,
    metadata,
    jsonData: { apiVersion, kind, metadata, ...extraJsonData },
  } as KubeObject;
}

describe('canCompareResources', () => {
  it('accepts two objects of the same kind, including from different clusters', () => {
    expect(canCompareResources([makeObject('a', 'staging'), makeObject('b', 'staging')])).toBe(
      true
    );
    expect(canCompareResources([makeObject('web', 'staging'), makeObject('web', 'prod')])).toBe(
      true
    );
  });

  it('rejects any number of objects other than two', () => {
    expect(canCompareResources([])).toBe(false);
    expect(canCompareResources([makeObject('a', 'staging')])).toBe(false);
    expect(
      canCompareResources([
        makeObject('a', 'staging'),
        makeObject('b', 'staging'),
        makeObject('c', 'staging'),
      ])
    ).toBe(false);
  });

  it('rejects objects of different kinds or apiVersions', () => {
    expect(
      canCompareResources([
        makeObject('a', 'staging'),
        makeObject('b', 'staging', { kind: 'ConfigMap', apiVersion: 'v1' }),
      ])
    ).toBe(false);
    expect(
      canCompareResources([
        makeObject('a', 'staging'),
        makeObject('b', 'staging', { apiVersion: 'apps/v1beta2' }),
      ])
    ).toBe(false);
  });
});

describe('getComparisonLabel', () => {
  it('describes an object by its cluster, namespace and name', () => {
    expect(getComparisonLabel(makeObject('web', 'prod'))).toBe('prod / default / web');
  });

  it('leaves out the namespace of cluster-scoped objects', () => {
    const clusterRole = makeObject('view', 'prod', { kind: 'ClusterRole', namespace: null });
    expect(getComparisonLabel(clusterRole)).toBe('prod / view');
  });
});

describe('CompareMultipleButton', () => {
  beforeEach(() => {
    mockActivityClose.mockReset();
    mockActivityLaunch.mockReset();
    mockEnqueueSnackbar.mockReset();
    mockFetchLatestKubeObject.mockReset();
  });

  it('opens a comparison of the latest versions of both objects', async () => {
    const staging = makeObject('web', 'staging');
    const prod = makeObject('web', 'prod');
    const latestProd = makeObject('web', 'prod');
    mockFetchLatestKubeObject.mockImplementation(async (item: KubeObject) =>
      item === prod ? latestProd : item
    );

    render(<CompareMultipleButton items={[staging, prod]} />);
    fireEvent.click(screen.getByText('Compare'));

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    const activity = mockActivityLaunch.mock.calls[0][0];
    expect(activity.id).toBe('compare-staging-web-prod-web');
    // Both objects are named web, so the title names it once.
    expect(activity.title).toBe('translation|Compare {{name}}');
    expect(mockActivityClose).toHaveBeenCalledWith(activity.id);
    // The two objects are in different clusters, so the activity is not tied to one.
    expect(activity.cluster).toBeUndefined();
    expect(activity.content.props).toMatchObject({
      original: staging.jsonData,
      modified: latestProd.jsonData,
      originalLabel: 'staging / default / web',
      modifiedLabel: 'prod / default / web',
    });
  });

  it('shows the cluster when both objects are in the same one', async () => {
    mockFetchLatestKubeObject.mockImplementation(async (item: KubeObject) => item);

    render(
      <CompareMultipleButton items={[makeObject('a', 'staging'), makeObject('b', 'staging')]} />
    );
    fireEvent.click(screen.getByText('Compare'));

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    expect(mockActivityLaunch.mock.calls[0][0].cluster).toBe('staging');
    expect(mockActivityLaunch.mock.calls[0][0].title).toBe(
      'translation|Compare {{first}} and {{second}}'
    );
  });

  it('compares the selected version when the latest one cannot be fetched', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = makeObject('a', 'staging');
    const second = makeObject('b', 'staging');
    mockFetchLatestKubeObject.mockRejectedValue(new Error('forbidden'));

    render(<CompareMultipleButton items={[first, second]} />);
    fireEvent.click(screen.getByText('Compare'));

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    expect(mockActivityLaunch.mock.calls[0][0].content.props).toMatchObject({
      original: first.jsonData,
      modified: second.jsonData,
    });
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('compares complete Secret objects even if refreshing fails', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = makeObject('creds', 'staging', {
      kind: 'Secret',
      apiVersion: 'v1',
      extraJsonData: { data: { token: 'c3RhZ2luZw==' } },
    });
    const second = makeObject('creds', 'prod', {
      kind: 'Secret',
      apiVersion: 'v1',
      extraJsonData: { data: { token: 'cHJvZA==' } },
    });
    mockFetchLatestKubeObject.mockRejectedValue(new Error('forbidden'));

    render(<CompareMultipleButton items={[first, second]} />);
    fireEvent.click(screen.getByText('Compare'));

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it.each([0, 2])(
    'shows an error and does not launch comparison when fetching a partial Secret row with %i keys fails',
    async dataCount => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const first = makeObject('creds', 'staging', {
        kind: 'Secret',
        apiVersion: 'v1',
        extraJsonData: { data: {}, dataCount },
      });
      const second = makeObject('creds', 'prod', {
        kind: 'Secret',
        apiVersion: 'v1',
        extraJsonData: { data: {}, dataCount },
      });
      mockFetchLatestKubeObject.mockRejectedValue(new Error('forbidden'));

      render(<CompareMultipleButton items={[first, second]} />);
      const btn = screen.getByRole('button', { name: 'Compare' });
      fireEvent.click(btn);

      await waitFor(() =>
        expect(mockEnqueueSnackbar).toHaveBeenCalledWith('translation|Failed to load resources', {
          variant: 'error',
        })
      );
      expect(mockActivityLaunch).not.toHaveBeenCalled();
      expect(btn).not.toBeDisabled();
      consoleErrorSpy.mockRestore();
    }
  );

  it('does not launch comparison if only one partial Secret row fails to fetch', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = makeObject('creds', 'staging', {
      kind: 'Secret',
      apiVersion: 'v1',
      extraJsonData: { data: {}, dataCount: 1 },
    });
    const second = makeObject('creds', 'prod', {
      kind: 'Secret',
      apiVersion: 'v1',
      extraJsonData: { data: {}, dataCount: 1 },
    });
    const fullFirst = makeObject('creds', 'staging', {
      kind: 'Secret',
      apiVersion: 'v1',
      extraJsonData: { data: { token: 'c3RhZ2luZw==' } },
    });
    mockFetchLatestKubeObject.mockImplementation(async (item: KubeObject) => {
      if (item === first) {
        return fullFirst;
      }
      throw new Error('forbidden');
    });

    render(<CompareMultipleButton items={[first, second]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));

    await waitFor(() =>
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith('translation|Failed to load resources', {
        variant: 'error',
      })
    );
    expect(mockActivityLaunch).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('disables the button while fetching and re-enables once resolved', async () => {
    const resolvers: Array<(val: KubeObject) => void> = [];
    const first = makeObject('a', 'staging');
    const second = makeObject('b', 'staging');
    mockFetchLatestKubeObject.mockImplementation(
      () =>
        new Promise<KubeObject>(resolve => {
          resolvers.push(resolve);
        })
    );

    render(<CompareMultipleButton items={[first, second]} />);
    const btn = screen.getByRole('button', { name: 'Compare' });
    fireEvent.click(btn);
    expect(btn).toBeDisabled();
    expect(resolvers).toHaveLength(2);

    resolvers[0](first);
    resolvers[1](second);
    await waitFor(() => expect(btn).not.toBeDisabled());
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
  });

  it('does not launch an Activity or snackbar if unmounted before fetches finish', async () => {
    const resolvers: Array<(val: KubeObject) => void> = [];
    const first = makeObject('a', 'staging');
    const second = makeObject('b', 'staging');
    mockFetchLatestKubeObject.mockImplementation(
      () =>
        new Promise<KubeObject>(resolve => {
          resolvers.push(resolve);
        })
    );

    const { unmount } = render(<CompareMultipleButton items={[first, second]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(resolvers).toHaveLength(2);

    unmount();
    resolvers[0](first);
    resolvers[1](second);
    await Promise.resolve();
    await Promise.resolve();

    expect(mockActivityLaunch).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
  });

  it('does nothing when fewer than two comparable items are provided', () => {
    render(<CompareMultipleButton items={[makeObject('a', 'staging')]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(mockFetchLatestKubeObject).not.toHaveBeenCalled();
    expect(mockActivityLaunch).not.toHaveBeenCalled();
  });
});
