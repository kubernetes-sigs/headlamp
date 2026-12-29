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
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { IDENTITY_RESET_EVENT, resetAccessibleNamespaces } from '../../../lib/queryClient';
import store from '../../../redux/stores/store';
import { TestContext } from '../../../test';
import EditButton from './EditButton';

const mockEnqueueSnackbar = vi.fn();
const mockDispatchEvent = vi.fn();
const mockFetchLatestKubeObject = vi.fn();
const mockActivityClose = vi.fn();
const mockActivityLaunch = vi.fn();
const mockActivityUpdate = vi.fn();

let authProps: any = {};
let mockWatchedItem: any = null;

vi.mock('notistack', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
  };
});

vi.mock('../../../redux/headlampEventSlice', async () => {
  const actual = (await vi.importActual('../../../redux/headlampEventSlice')) as Record<
    string,
    any
  >;
  return {
    ...actual,
    useEventCallback: () => mockDispatchEvent,
  };
});

vi.mock('../../../redux/clusterActionSlice', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    clusterAction: (fn: () => Promise<void>, opts: any) => ({ type: 'CLUSTER_ACTION', fn, opts }),
  };
});

vi.mock('../../activity/Activity', () => ({
  Activity: {
    close: (...args: any[]) => mockActivityClose(...args),
    launch: (...args: any[]) => mockActivityLaunch(...args),
    update: (...args: any[]) => mockActivityUpdate(...args),
  },
}));

vi.mock('./AuthVisible', () => ({
  default: (props: any) => {
    authProps = props;
    return <div data-testid="auth-visible">{props.children}</div>;
  },
}));

vi.mock('./ViewButton', () => ({
  default: ({ item }: any) => <button data-testid="view-button">View {item.metadata.name}</button>,
}));

vi.mock('./EditorDialog', () => ({
  default: (props: any) => {
    return (
      <div data-testid="editor-dialog">
        <span data-testid="editor-rv">{props.item?.metadata?.resourceVersion}</span>
        {props.errorMessage && <span data-testid="editor-error">{props.errorMessage}</span>}
        <button
          data-testid="editor-save"
          onClick={() => props.onSave([{ ...props.item, saved: true }])}
        >
          Save
        </button>
        <button
          data-testid="editor-save-single"
          onClick={() => props.onSave({ ...props.item, savedSingle: true })}
        >
          SaveSingle
        </button>
        <button data-testid="editor-close" onClick={() => props.onClose()}>
          Close
        </button>
        <button data-testid="editor-change" onClick={() => props.onEditorChanged()}>
          Change
        </button>
        <button
          data-testid="editor-rebase"
          onClick={() =>
            props.onBaselineAccepted({
              ...props.item,
              metadata: { ...props.item.metadata, resourceVersion: '99' },
            })
          }
        >
          Rebase
        </button>
        <button data-testid="editor-accept" onClick={() => props.onBaselineAccepted(props.item)}>
          Accept
        </button>
      </div>
    );
  },
}));

vi.mock('./fetchLatestKubeObject', () => ({
  fetchLatestKubeObject: (...args: any[]) => mockFetchLatestKubeObject(...args),
}));

const { mockUnverifiedNamespaces } = vi.hoisted(() => ({
  mockUnverifiedNamespaces: new WeakSet<object>(),
}));

vi.mock('../../../lib/k8s/api/v2/useKubeObjectList', async importOriginal => ({
  ...((await importOriginal()) as Record<string, any>),
  isUnverifiedNamespace: (item: object) => mockUnverifiedNamespaces.has(item),
}));

const compactSecretItem = {
  kind: 'Secret',
  cluster: 'test-cluster',
  metadata: { name: 'example', namespace: 'default', uid: 'secret-uid' },
  jsonData: { data: {}, dataCount: 2 },
} as unknown as KubeObject;

describe('EditButton compact Secrets', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each([401, 403, 500])(
    'does not edit a partial Secret when fetching fails with %i',
    async status => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mockFetchLatestKubeObject.mockRejectedValue({ status });
      render(
        <TestContext>
          <EditButton item={compactSecretItem} />
        </TestContext>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await waitFor(() =>
        expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.any(String), { variant: 'error' })
      );
      expect(mockActivityLaunch).not.toHaveBeenCalled();
      expect(mockDispatchEvent).not.toHaveBeenCalled();
    }
  );

  it('opens the full Secret after a successful refresh', async () => {
    const latest = { ...compactSecretItem, jsonData: { data: { token: 'YQ==' } } } as KubeObject;
    mockFetchLatestKubeObject.mockResolvedValue(latest);
    render(
      <TestContext>
        <EditButton item={compactSecretItem} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalled());
    expect(mockActivityLaunch.mock.calls[0][0].content.props.item).toBe(latest);
  });

  it('keeps the authorization fallback for an ordinary full resource', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const full = { ...compactSecretItem, jsonData: { data: { token: 'YQ==' } } } as KubeObject;
    mockFetchLatestKubeObject.mockRejectedValue({ status: 403 });
    render(
      <TestContext>
        <EditButton item={full} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalled());
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.any(String), { variant: 'warning' });
  });
});

describe('EditButton unverified namespaces', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each([401, 403])(
    'does not edit a namespace placeholder when fetching fails with %i',
    async status => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // Name-only: its real labels are unknown, so an editor based on it would drop them.
      const placeholder = {
        kind: 'Namespace',
        cluster: 'test-cluster',
        metadata: { name: 'forbidden' },
        jsonData: { kind: 'Namespace', apiVersion: 'v1', metadata: { name: 'forbidden' } },
      } as unknown as KubeObject;
      mockUnverifiedNamespaces.add(placeholder);
      mockFetchLatestKubeObject.mockRejectedValue({ status });
      render(
        <TestContext>
          <EditButton item={placeholder} />
        </TestContext>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await waitFor(() =>
        expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.any(String), { variant: 'error' })
      );
      expect(mockActivityLaunch).not.toHaveBeenCalled();
      expect(mockDispatchEvent).not.toHaveBeenCalled();
    }
  );

  it('edits namespace placeholders without a uid under separate activities', async () => {
    const placeholders = ['first', 'second'].map(name => {
      const placeholder = {
        kind: 'Namespace',
        cluster: 'test-cluster',
        metadata: { name },
        jsonData: { kind: 'Namespace', apiVersion: 'v1', metadata: { name } },
      } as unknown as KubeObject;
      mockUnverifiedNamespaces.add(placeholder);
      return placeholder;
    });
    // Both became readable: the fetches succeed.
    mockFetchLatestKubeObject.mockImplementation(async (placeholder: KubeObject) => placeholder);

    for (const placeholder of placeholders) {
      const view = render(
        <TestContext>
          <EditButton item={placeholder} />
        </TestContext>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await waitFor(() =>
        expect(mockActivityLaunch).toHaveBeenCalledTimes(placeholders.indexOf(placeholder) + 1)
      );
      view.unmount();
    }

    const ids = mockActivityLaunch.mock.calls.map(([activity]) => activity.id);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids).not.toContain('edit-undefined');
  });
});

function makeItem(resourceVersion = '10', extra: Record<string, any> = {}) {
  const patchUpdate = vi.fn().mockResolvedValue({});
  class FakeKubeObject {
    kind = 'ConfigMap';
    cluster = 'minikube';
    metadata = {
      uid: 'uid-cm-1',
      name: 'my-cm',
      namespace: 'default',
      resourceVersion,
    };
    patchUpdate = patchUpdate;
    static useGet() {
      return [mockWatchedItem];
    }
    getEditableObject() {
      return {
        kind: this.kind,
        metadata: { ...this.metadata },
        ...extra,
      };
    }
  }
  return new FakeKubeObject() as any;
}

describe('EditButton', () => {
  let mockDispatch: ReturnType<typeof vi.spyOn>;
  let consoleSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mockWatchedItem = null;
    authProps = {};
    mockDispatch = vi.spyOn(store, 'dispatch').mockImplementation((action: any) => action);
  });

  afterEach(() => {
    mockDispatch.mockRestore();
    consoleSpy?.mockRestore();
    consoleSpy = undefined;
  });

  it('switches to ViewButton when unauthorized or on auth error', () => {
    const item = makeItem();
    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();

    // Simulate unauthorized
    act(() => {
      authProps.onAuthResult({ allowed: false });
    });
    expect(screen.getByTestId('view-button')).toBeInTheDocument();

    act(() => {
      authProps.onAuthResult({ allowed: true });
    });
    expect(screen.queryByTestId('view-button')).not.toBeInTheDocument();

    // Re-render and simulate auth error
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );
    act(() => {
      authProps.onError(new Error('auth failed'));
    });
    expect(consoleSpy).toHaveBeenCalled();
    expect(screen.getAllByTestId('view-button')).toHaveLength(1);
  });

  it('hides Edit while the authorization refresh is read-only', () => {
    const item = makeItem();
    const view = render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );
    act(() => authProps.onError(new Error('auth failed')));
    expect(view.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(view.getByTestId('view-button')).toBeInTheDocument();
  });

  it('fetches latest object and launches editor activity on click', async () => {
    const item = makeItem('10');
    const latestItem = makeItem('12');
    const afterConfirm = vi.fn();
    mockFetchLatestKubeObject.mockResolvedValue(latestItem);

    render(
      <TestContext>
        <EditButton item={item} afterConfirm={afterConfirm} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    await waitFor(() => {
      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
    });

    expect(afterConfirm).toHaveBeenCalledTimes(1);
    expect(mockActivityClose).toHaveBeenCalledWith('edit-uid-cm-1');
    expect(mockDispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ resource: latestItem })
    );

    // Render the launched activity content
    const launchArg = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{launchArg.content}</TestContext>);
    expect(screen.getByTestId('editor-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('12');

    // Close editor
    mockActivityClose.mockClear();
    fireEvent.click(screen.getByTestId('editor-close'));
    expect(mockActivityClose).toHaveBeenCalledWith('edit-uid-cm-1');
  });

  it('handles 401/403 with warning and falls back to item, and blocks on 409/500/unknown errors', async () => {
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const item = makeItem('10');

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    // 403 -> warning snackbar + launches activity with original item
    mockFetchLatestKubeObject.mockRejectedValueOnce({ status: 403 });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.any(String), { variant: 'warning' });
    });
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);

    // 409 -> error snackbar, no activity launch
    mockFetchLatestKubeObject.mockRejectedValueOnce({ status: 409 });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
        expect.stringContaining('modified by another process'),
        { variant: 'error' }
      );
    });
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);

    // 500 -> error snackbar with status code
    mockFetchLatestKubeObject.mockRejectedValueOnce({ status: 500 });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.stringContaining('500'), {
        variant: 'error',
      });
    });

    // Generic error without message -> unknown error fallback
    mockFetchLatestKubeObject.mockRejectedValueOnce({});
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.stringContaining('unknown error'), {
        variant: 'error',
      });
    });
  });

  it('handles save, patchUpdate failure, error clearing, and baseline rebase in EditorActivityContent', async () => {
    const item = makeItem('10');
    const afterConfirm = vi.fn();
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} afterConfirm={afterConfirm} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));

    const launchArg = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{launchArg.content}</TestContext>);

    // Successful save
    fireEvent.click(screen.getByTestId('editor-save'));
    expect(mockActivityUpdate).toHaveBeenCalledWith('edit-uid-cm-1', { minimized: true });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const action = mockDispatch.mock.calls[0][0];
    mockActivityClose.mockClear();
    await action.fn();
    expect(item.patchUpdate).toHaveBeenCalledTimes(1);
    expect(item.patchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ resourceVersion: '10' }) }),
      expect.objectContaining({ saved: true }),
      undefined
    );
    expect(mockActivityClose).toHaveBeenCalledWith('edit-uid-cm-1');
    expect(afterConfirm).toHaveBeenCalledTimes(2);

    // Rebase baseline and save single item
    fireEvent.click(screen.getByTestId('editor-rebase'));
    fireEvent.click(screen.getByTestId('editor-save-single'));
    const action2 = mockDispatch.mock.calls[1][0];
    await action2.fn();
    // Version 99 isn't the one the editor shows, so the rebased object is used for the checks.
    expect(item.patchUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ resourceVersion: '99' }) }),
      expect.objectContaining({ savedSingle: true }),
      expect.objectContaining({ metadata: expect.objectContaining({ resourceVersion: '99' }) })
    );

    // Failed patchUpdate sets errorMessage and un-minimizes activity
    item.patchUpdate.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByTestId('editor-save'));
    const action3 = mockDispatch.mock.calls[2][0];
    await expect(action3.fn()).rejects.toThrow('boom');
    expect(mockActivityUpdate).toHaveBeenLastCalledWith('edit-uid-cm-1', { minimized: false });
    await waitFor(() => {
      expect(screen.getByTestId('editor-error')).toHaveTextContent('boom');
    });

    // Clear error on editor change
    fireEvent.click(screen.getByTestId('editor-change'));
    await waitFor(() => {
      expect(screen.queryByTestId('editor-error')).not.toBeInTheDocument();
    });
  });

  it('shows the conflict message when the patch no longer applies to the resource', async () => {
    const item = makeItem('10');
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    render(<TestContext>{mockActivityLaunch.mock.calls[0][0].content}</TestContext>);

    // This is how a failed JSON Patch `test` op comes back from the API server.
    item.patchUpdate.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'Unprocessable Entity - the server rejected our request due to an error in our request'
        ),
        { status: 422 }
      )
    );
    fireEvent.click(screen.getByTestId('editor-save'));
    await expect(mockDispatch.mock.calls[0][0].fn()).rejects.toThrow();

    await waitFor(() => {
      expect(screen.getByTestId('editor-error')).toHaveTextContent('modified by another process');
    });
  });

  it('shows the status code for a 422 that is not a failed patch check', async () => {
    const item = makeItem('10');
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    render(<TestContext>{mockActivityLaunch.mock.calls[0][0].content}</TestContext>);

    // An ordinary validation error, e.g. an invalid field value.
    item.patchUpdate.mockRejectedValueOnce(
      Object.assign(new Error('Deployment.apps "web" is invalid: spec.replicas: Invalid value'), {
        status: 422,
      })
    );
    fireEvent.click(screen.getByTestId('editor-save'));
    await expect(mockDispatch.mock.calls[0][0].fn()).rejects.toThrow();

    await waitFor(() => {
      expect(screen.getByTestId('editor-error')).toHaveTextContent('code 422');
    });
    expect(screen.getByTestId('editor-error')).not.toHaveTextContent('modified by another process');
  });

  it('diffs the save against the newer watched version the editor opens with', async () => {
    const item = makeItem('10');
    // The query cache already has a newer version when the editor opens.
    mockWatchedItem = makeItem('15');
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    render(<TestContext>{mockActivityLaunch.mock.calls[0][0].content}</TestContext>);
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('15');

    fireEvent.click(screen.getByTestId('editor-save'));
    await mockDispatch.mock.calls[0][0].fn();
    expect(item.patchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ resourceVersion: '15' }) }),
      expect.anything(),
      undefined
    );
  });

  it('passes the whole server object with the fields the editor leaves out', async () => {
    const item = makeItem('10');
    item.jsonData = {
      kind: 'ConfigMap',
      metadata: { ...item.metadata },
      hidden: 'read-only',
    };
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    const content = mockActivityLaunch.mock.calls[0][0].content;
    const { rerender } = render(<TestContext>{content}</TestContext>);

    fireEvent.click(screen.getByTestId('editor-save'));
    await mockDispatch.mock.calls[0][0].fn();
    expect(item.patchUpdate).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ hidden: expect.anything() }),
      expect.objectContaining({ saved: true }),
      item.jsonData
    );

    // A newer version arrives and the editor rebases onto it.
    const newer = makeItem('20');
    newer.jsonData = { ...item.jsonData, metadata: { ...newer.metadata }, hidden: 'newer' };
    mockWatchedItem = newer;
    rerender(<TestContext>{content}</TestContext>);
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('20');
    fireEvent.click(screen.getByTestId('editor-accept'));

    fireEvent.click(screen.getByTestId('editor-save'));
    await mockDispatch.mock.calls[1][0].fn();
    expect(item.patchUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ resourceVersion: '20' }) }),
      expect.anything(),
      newer.jsonData
    );
  });

  it('keeps the whole server object when the editor hides the resourceVersion', async () => {
    const item = makeItem('10');
    item.jsonData = { kind: 'ConfigMap', metadata: { ...item.metadata }, hidden: 'read-only' };
    item.getEditableObject = () => ({ kind: 'ConfigMap', metadata: { name: 'test' } });
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));
    const content = mockActivityLaunch.mock.calls[0][0].content;
    const { rerender } = render(<TestContext>{content}</TestContext>);

    // A newer version arrives; the editor's copy has no version to compare.
    const newer = makeItem('20');
    newer.jsonData = { kind: 'ConfigMap', metadata: { ...newer.metadata }, hidden: 'newer' };
    newer.getEditableObject = () => ({
      kind: 'ConfigMap',
      metadata: { name: 'test' },
      data: { added: 'yes' },
    });
    mockWatchedItem = newer;
    rerender(<TestContext>{content}</TestContext>);
    fireEvent.click(screen.getByTestId('editor-accept'));

    fireEvent.click(screen.getByTestId('editor-save'));
    await mockDispatch.mock.calls[0][0].fn();
    expect(item.patchUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { added: 'yes' } }),
      expect.anything(),
      newer.jsonData
    );
  });

  it('prefers fresher watchedItem and ignores stale numeric watchedItem', async () => {
    const item = makeItem('10');
    mockWatchedItem = makeItem('5'); // stale
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));

    const launchArg = mockActivityLaunch.mock.calls[0][0];
    const { rerender } = render(<TestContext>{launchArg.content}</TestContext>);
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('10');

    // Newer numeric version
    mockWatchedItem = makeItem('15');
    rerender(<TestContext>{launchArg.content}</TestContext>);
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('15');

    // Non-numeric opaque version is trusted
    mockWatchedItem = makeItem('opaque-v2');
    rerender(<TestContext>{launchArg.content}</TestContext>);
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('opaque-v2');
  });

  it('closes an open Secret editor when the cluster identity resets', async () => {
    const item = makeItem('10');
    item.kind = 'Secret';
    item.getEditableObject = () => ({
      kind: 'Secret',
      metadata: { ...item.metadata },
      data: { token: 'cHJldmlvdXMtdXNlcg==' },
    });
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledOnce());

    const { content } = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{content}</TestContext>);
    mockActivityClose.mockClear();

    act(() =>
      window.dispatchEvent(new CustomEvent(IDENTITY_RESET_EVENT, { detail: { cluster: 'other' } }))
    );
    expect(mockActivityClose).not.toHaveBeenCalled();

    act(() => resetAccessibleNamespaces(item.cluster));
    expect(mockActivityClose).toHaveBeenCalledWith('edit-uid-cm-1');
    expect(screen.queryByTestId('editor-dialog')).not.toBeInTheDocument();
  });

  it('rejects a queued save after the cluster identity resets', async () => {
    const item = makeItem('10');
    mockFetchLatestKubeObject.mockResolvedValue(item);
    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledOnce());
    const { content } = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{content}</TestContext>);

    fireEvent.click(screen.getByTestId('editor-save'));
    const queuedSave = mockDispatch.mock.calls[0][0];
    resetAccessibleNamespaces(item.cluster);

    await expect(queuedSave.fn()).rejects.toThrow('identity changed');
    expect(item.patchUpdate).not.toHaveBeenCalled();
    expect(mockActivityClose).toHaveBeenCalledWith('edit-uid-cm-1');
  });

  it('does not open a Secret editor from before the current identity', async () => {
    const item = makeItem('10');
    item.kind = 'Secret';
    item.getEditableObject = () => ({
      kind: 'Secret',
      metadata: { ...item.metadata },
      data: { token: 'cHJldmlvdXMtdXNlcg==' },
    });
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );
    resetAccessibleNamespaces(item.cluster);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(mockFetchLatestKubeObject).not.toHaveBeenCalled();
    expect(mockActivityLaunch).not.toHaveBeenCalled();
  });

  it('opens an editor from the refreshed identity after rerender', async () => {
    const stale = makeItem('10');
    const { rerender } = render(
      <TestContext>
        <EditButton item={stale} />
      </TestContext>
    );
    resetAccessibleNamespaces(stale.cluster);

    const current = makeItem('11');
    mockFetchLatestKubeObject.mockResolvedValue(current);
    rerender(
      <TestContext>
        <EditButton item={current} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledOnce());

    const { content } = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{content}</TestContext>);
    expect(screen.getByTestId('editor-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('editor-rv')).toHaveTextContent('11');
  });
});
