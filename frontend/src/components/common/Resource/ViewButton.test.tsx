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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KubeObject } from '../../../lib/k8s/cluster';
import ViewButton from './ViewButton';

const { mockActivityClose, mockActivityLaunch, mockFetchLatestKubeObject, mockEnqueueSnackbar } =
  rstest.hoisted(() => ({
    mockActivityClose: testRunner.fn(),
    mockActivityLaunch: testRunner.fn(),
    mockFetchLatestKubeObject: testRunner.fn(),
    mockEnqueueSnackbar: testRunner.fn(),
  }));

const { mockUnverifiedNamespaces } = rstest.hoisted(() => ({
  mockUnverifiedNamespaces: new WeakSet<object>(),
}));

rstest.mock('../../../lib/k8s/api/v2/useKubeObjectList', () => ({
  isUnverifiedNamespace: (item: object) => mockUnverifiedNamespaces.has(item),
}));

rstest.mock('notistack', () => ({ useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }) }));

rstest.mock('../../activity/Activity', () => ({
  Activity: {
    close: (...args: unknown[]) => mockActivityClose(...args),
    launch: (...args: unknown[]) => mockActivityLaunch(...args),
  },
}));

rstest.mock('./fetchLatestKubeObject', () => ({
  fetchLatestKubeObject: (...args: unknown[]) => mockFetchLatestKubeObject(...args),
}));

rstest.mock('../ActionButton', () => ({
  default: ({ onClick }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick}>View</button>
  ),
}));

rstest.mock('./EditorDialog', () => ({
  default: () => null,
}));

rstest.mock('@iconify/react', () => ({
  Icon: () => null,
}));

rstest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const item = {
  cluster: 'test-cluster',
  jsonData: { metadata: { resourceVersion: '1' } },
  kind: 'Pod',
  metadata: {
    name: 'test-pod',
    namespace: 'default',
    uid: 'test-uid',
  },
} as KubeObject;

const latestItem = {
  ...item,
  jsonData: { metadata: { resourceVersion: '2' } },
} as KubeObject;

describe('ViewButton', () => {
  beforeEach(() => {
    mockEnqueueSnackbar.mockReset();
    mockActivityClose.mockReset();
    mockActivityLaunch.mockReset();
    mockFetchLatestKubeObject.mockReset();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  });

  it('opens the latest resource beside the current content when clicked', async () => {
    mockFetchLatestKubeObject.mockResolvedValue(latestItem);

    render(<ViewButton item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));

    await waitFor(() => {
      expect(mockActivityClose).toHaveBeenCalledWith('yaml-test-uid');
      expect(mockActivityLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          cluster: 'test-cluster',
          id: 'yaml-test-uid',
          location: 'split-right-wide',
          title: 'test-pod',
        })
      );
    });
  });

  it('opens the resource in a centered window on medium screens', async () => {
    mockFetchLatestKubeObject.mockResolvedValue(latestItem);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });

    render(<ViewButton item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));

    await waitFor(() =>
      expect(mockActivityLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ location: 'window-medium' })
      )
    );
  });

  it('opens the resource fullscreen on phones', async () => {
    mockFetchLatestKubeObject.mockResolvedValue(latestItem);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(<ViewButton item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));

    await waitFor(() =>
      expect(mockActivityLaunch).toHaveBeenCalledWith(expect.objectContaining({ location: 'full' }))
    );
  });

  it('opens automatically when initially toggled', async () => {
    mockFetchLatestKubeObject.mockResolvedValue(latestItem);

    render(<ViewButton item={item} initialToggle />);

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
  });

  it('falls back to the supplied resource when fetching fails', async () => {
    const error = new Error('request failed');
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    mockFetchLatestKubeObject.mockRejectedValue(error);

    render(<ViewButton item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));

    await waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith(
        'Error while fetching latest resource for YAML view:',
        {
          cluster: 'test-cluster',
          kind: 'Pod',
          name: 'test-pod',
          namespace: 'default',
        },
        error
      );
      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
    });
    consoleError.mockRestore();
  });

  it.each([0, 2])(
    'does not view a partial Secret with %i keys after a failed fetch',
    async dataCount => {
      const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
      mockFetchLatestKubeObject.mockRejectedValue({ status: 403 });
      const partialSecret = {
        ...item,
        kind: 'Secret',
        jsonData: { ...item.jsonData, data: {}, dataCount },
      } as KubeObject;
      render(<ViewButton item={partialSecret} />);
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      await waitFor(() => expect(mockEnqueueSnackbar).toHaveBeenCalled());
      expect(mockActivityLaunch).not.toHaveBeenCalled();
      consoleError.mockRestore();
    }
  );

  it('does not view a namespace placeholder after a failed fetch', async () => {
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    mockFetchLatestKubeObject.mockRejectedValue({ status: 403 });
    const placeholder = {
      cluster: 'test-cluster',
      jsonData: { kind: 'Namespace', apiVersion: 'v1', metadata: { name: 'forbidden' } },
      kind: 'Namespace',
      metadata: { name: 'forbidden' },
    } as unknown as KubeObject;
    mockUnverifiedNamespaces.add(placeholder);
    render(<ViewButton item={placeholder} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    await waitFor(() =>
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.any(String), { variant: 'error' })
    );
    expect(mockActivityLaunch).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('opens namespace placeholders without a uid under separate activities', async () => {
    const placeholders = ['first', 'second'].map(
      name =>
        ({
          cluster: 'test-cluster',
          jsonData: { kind: 'Namespace', apiVersion: 'v1', metadata: { name } },
          kind: 'Namespace',
          metadata: { name },
        } as unknown as KubeObject)
    );
    mockFetchLatestKubeObject.mockImplementation(async (placeholder: KubeObject) => placeholder);

    const view = render(<ViewButton item={placeholders[0]} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    view.rerender(<ViewButton item={placeholders[1]} />);
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(2));

    const ids = mockActivityLaunch.mock.calls.map(([activity]) => activity.id);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids).not.toContain('yaml-undefined');
  });

  it('ignores a stale successful request', async () => {
    let resolveFirstRequest!: (value: KubeObject) => void;
    const firstRequest = new Promise<KubeObject>(resolve => {
      resolveFirstRequest = resolve;
    });
    mockFetchLatestKubeObject.mockReturnValueOnce(firstRequest).mockResolvedValueOnce(latestItem);

    render(<ViewButton item={item} />);
    const button = screen.getByRole('button', { name: 'View' });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    await act(async () => resolveFirstRequest(item));
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
  });

  it('ignores an error from a stale request', async () => {
    let rejectFirstRequest!: (reason: Error) => void;
    const firstRequest = new Promise<KubeObject>((_resolve, reject) => {
      rejectFirstRequest = reject;
    });
    mockFetchLatestKubeObject.mockReturnValueOnce(firstRequest).mockResolvedValueOnce(latestItem);

    render(<ViewButton item={item} />);
    const button = screen.getByRole('button', { name: 'View' });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    await act(async () => rejectFirstRequest(new Error('stale request failed')));
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
  });
});
