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
import { KubeObject } from '../../../lib/k8s/KubeObject';
import DownloadButton from './DownloadButton';

const { mockFetchLatestKubeObject, mockDump, mockEnqueueSnackbar } = rstest.hoisted(() => ({
  mockFetchLatestKubeObject: testRunner.fn(),
  mockDump: testRunner.fn(() => 'secret-yaml'),
  mockEnqueueSnackbar: testRunner.fn(),
}));

rstest.mock('./fetchLatestKubeObject', () => ({
  fetchLatestKubeObject: (...args: unknown[]) => mockFetchLatestKubeObject(...args),
}));
const { mockUnverifiedNamespaces } = rstest.hoisted(() => ({
  mockUnverifiedNamespaces: new WeakSet<object>(),
}));

rstest.mock('../../../lib/k8s/api/v2/useKubeObjectList', () => ({
  isUnverifiedNamespace: (item: object) => mockUnverifiedNamespaces.has(item),
}));
rstest.mock('js-yaml', () => ({ dump: mockDump }));
rstest.mock('notistack', () => ({ useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }) }));
rstest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
rstest.mock('../ActionButton', () => ({
  default: ({ onClick }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick}>Download</button>
  ),
}));

const secret = {
  kind: 'Secret',
  jsonData: { metadata: { name: 'example' }, data: {}, dataCount: 2 },
  getName: () => 'example',
} as KubeObject;

const latestSecret = {
  ...secret,
  jsonData: { metadata: { name: 'example' }, data: { token: 'YQ==' } },
} as KubeObject;

describe('DownloadButton', () => {
  beforeEach(() => {
    testRunner.clearAllMocks();
    URL.createObjectURL = testRunner.fn(() => 'blob:test');
    URL.revokeObjectURL = testRunner.fn();
    testRunner.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    testRunner.restoreAllMocks();
  });

  it('fetches a full Secret instead of downloading a metadata-only list row', async () => {
    mockFetchLatestKubeObject.mockResolvedValue(latestSecret);
    render(<DownloadButton item={secret} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(mockDump).toHaveBeenCalledWith(latestSecret.jsonData, { lineWidth: -1 })
    );
  });

  it('does not download a metadata-only Secret when the full fetch fails', async () => {
    mockFetchLatestKubeObject.mockRejectedValue(new Error('forbidden'));
    render(<DownloadButton item={secret} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(mockEnqueueSnackbar).toHaveBeenCalled());
    expect(mockDump).not.toHaveBeenCalled();
  });
  it('downloads a full Secret without requiring get permission', async () => {
    mockFetchLatestKubeObject.mockRejectedValue({ status: 403 });
    render(<DownloadButton item={latestSecret} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(mockDump).toHaveBeenCalledWith(latestSecret.jsonData, { lineWidth: -1 })
    );
    expect(mockFetchLatestKubeObject).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
  });

  describe('namespace placeholders', () => {
    const makePlaceholder = () => {
      const placeholder = {
        kind: 'Namespace',
        jsonData: { kind: 'Namespace', apiVersion: 'v1', metadata: { name: 'forbidden' } },
        getName: () => 'forbidden',
      } as unknown as KubeObject;
      mockUnverifiedNamespaces.add(placeholder);
      return placeholder;
    };

    it('downloads the fetched namespace instead of the placeholder', async () => {
      const placeholder = makePlaceholder();
      const latest = {
        ...placeholder,
        jsonData: { ...placeholder.jsonData, metadata: { name: 'forbidden', labels: { a: 'b' } } },
      } as KubeObject;
      mockFetchLatestKubeObject.mockResolvedValue(latest);
      render(<DownloadButton item={placeholder} />);
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
      await waitFor(() =>
        expect(mockDump).toHaveBeenCalledWith(latest.jsonData, { lineWidth: -1 })
      );
    });

    it('does not download the placeholder when the fetch fails', async () => {
      mockFetchLatestKubeObject.mockRejectedValue({ status: 403 });
      render(<DownloadButton item={makePlaceholder()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
      await waitFor(() => expect(mockEnqueueSnackbar).toHaveBeenCalled());
      expect(mockDump).not.toHaveBeenCalled();
    });
  });

  it('still refreshes a compact Secret with zero keys', async () => {
    mockFetchLatestKubeObject.mockRejectedValue({ status: 403 });
    const empty = { ...secret, jsonData: { ...secret.jsonData, dataCount: 0 } } as KubeObject;
    render(<DownloadButton item={empty} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(mockEnqueueSnackbar).toHaveBeenCalled());
    expect(mockFetchLatestKubeObject).toHaveBeenCalledWith(empty);
    expect(mockDump).not.toHaveBeenCalled();
  });
});
