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

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { labelSelectorToQuery } from '../../../lib/k8s';
import Deployment from '../../../lib/k8s/deployment';
import Job from '../../../lib/k8s/job';
import JobSet from '../../../lib/k8s/jobSet';
import LeaderWorkerSet from '../../../lib/k8s/leaderWorkerSet';
import Pod from '../../../lib/k8s/pod';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { TestContext } from '../../../test';
import { useLocalStorageState } from '../../globalSearch/useLocalStorageState';
import { launchWorkloadLogs, LogsButton, WorkloadLogs } from './LogsButton';

const {
  MockKubeObject,
  mockClusterFetch,
  mockEnqueueSnackbar,
  mockActivityLaunch,
  mockXTermWrite,
  mockXTermClear,
} = vi.hoisted(() => {
  class MockKubeObject {
    jsonData: any;
    _clusterName: string;
    static kind = '';
    static apiGroupName = '';
    constructor(data: any, cluster = '') {
      this.jsonData = data;
      this._clusterName = cluster;
    }
    get kind() {
      return this.jsonData?.kind;
    }
    static isClassOf(maybeInstance: any) {
      return maybeInstance?.kind === this.kind;
    }
    _class() {
      return this.constructor as any;
    }
    get metadata() {
      return this.jsonData?.metadata;
    }
    get spec() {
      return this.jsonData?.spec;
    }
    get status() {
      return this.jsonData?.status;
    }
    get cluster() {
      return this._clusterName;
    }
    getName() {
      return this.jsonData?.metadata?.name ?? '';
    }
    getNamespace() {
      return this.jsonData?.metadata?.namespace ?? '';
    }
  }
  return {
    MockKubeObject,
    mockClusterFetch: vi.fn(),
    mockEnqueueSnackbar: vi.fn(),
    mockActivityLaunch: vi.fn(),
    mockXTermWrite: vi.fn(),
    mockXTermClear: vi.fn(),
  };
});

vi.mock('../../../lib/k8s/KubeObject', () => ({ KubeObject: MockKubeObject }));

vi.mock('../../../lib/k8s/deployment', () => {
  class Deployment extends MockKubeObject {
    static kind = 'Deployment';
  }
  return { default: Deployment, __esModule: true };
});

vi.mock('../../../lib/k8s/pod', () => {
  class Pod extends MockKubeObject {
    static kind = 'Pod';
    getLogs() {
      return () => {};
    }
  }
  return { default: Pod, __esModule: true };
});

vi.mock('../../../lib/k8s/daemonSet', () => {
  class DaemonSet extends MockKubeObject {
    static kind = 'DaemonSet';
  }
  return { default: DaemonSet, __esModule: true };
});

vi.mock('../../../lib/k8s/replicaSet', () => {
  class ReplicaSet extends MockKubeObject {
    static kind = 'ReplicaSet';
  }
  return { default: ReplicaSet, __esModule: true };
});

vi.mock('../../../lib/k8s/statefulSet', () => {
  class StatefulSet extends MockKubeObject {
    static kind = 'StatefulSet';
  }
  return { default: StatefulSet, __esModule: true };
});

vi.mock('../../../lib/k8s/job', () => {
  class Job extends MockKubeObject {
    static kind = 'Job';
  }
  return { default: Job, __esModule: true };
});

vi.mock('../../../lib/k8s/jobSet', () => {
  class JobSet extends MockKubeObject {
    static kind = 'JobSet';
  }
  return { default: JobSet, __esModule: true };
});

vi.mock('../../../lib/k8s/leaderWorkerSet', () => {
  class LeaderWorkerSet extends MockKubeObject {
    static kind = 'LeaderWorkerSet';
  }
  return {
    default: LeaderWorkerSet,
    LEADER_WORKER_SET_NAME_LABEL: 'leaderworkerset.sigs.k8s.io/name',
    __esModule: true,
  };
});

// launchWorkloadLogs calls i18next's t() directly (outside any React tree), so
// without this mock it resolves against an uninitialized i18next instance and
// returns undefined instead of the interpolated string. Keep everything else
// from the real module intact (other code, e.g. the redux store, calls
// i18next.t() too) and only patch t() to do simple key interpolation.
vi.mock('i18next', async importOriginal => {
  const actual = await importOriginal<typeof import('i18next')>();
  const fakeT = (key: string, options?: { itemName?: string }) => {
    // Keep existing tests stable by defaulting to returning the key unchanged.
    if (key !== 'glossary|Logs: {{ itemName }}') {
      return key;
    }
    const resolvedKey = 'Logs: {{ itemName }}';
    return options?.itemName
      ? resolvedKey.replace('{{ itemName }}', options.itemName)
      : resolvedKey;
  };
  const defaultExport: any = actual.default;
  if (defaultExport) {
    defaultExport.t = fakeT;
  }
  return {
    ...actual,
    t: fakeT,
    default: defaultExport,
  };
});
vi.mock('../../../lib/k8s', () => ({ labelSelectorToQuery: vi.fn(() => 'app=test') }));
vi.mock('../../../lib/k8s/api/v2/fetch', () => ({
  clusterFetch: (...args: any[]) => mockClusterFetch(...args),
}));
vi.mock('notistack', () => ({
  useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
  SnackbarProvider: ({ children }: any) => children,
}));
vi.mock('../../activity/Activity', () => ({
  Activity: {
    launch: (...args: any[]) => mockActivityLaunch(...args),
    close: vi.fn(),
  },
  ActivitiesRenderer: () => null,
}));
let terminalLoading: Promise<void> | undefined;
vi.mock('../LogViewer', () => ({
  LogViewer: (props: any) => {
    const { xtermRef, onTerminalReady } = props;
    const onReadyRef = React.useRef(onTerminalReady);
    onReadyRef.current = onTerminalReady;
    React.useEffect(() => {
      let active = true;
      const ready = () => {
        if (!active || !xtermRef) return;
        xtermRef.current = {
          write: mockXTermWrite,
          clear: mockXTermClear,
        };
        onReadyRef.current?.();
      };
      if (terminalLoading) {
        void terminalLoading.then(ready);
      } else {
        ready();
      }
      return () => {
        active = false;
      };
    }, [xtermRef]);
    return (
      <div data-testid="mock-log-viewer">
        {props.topActions}
        {props.showReconnectButton && (
          <button onClick={props.handleReconnect}>Reconnect test stream</button>
        )}
      </div>
    );
  },
}));

// Mock Icon to avoid undefined component error
vi.mock('@iconify/react', () => ({
  Icon: () => <span data-testid="icon" />,
}));

// Mock Tooltip components
vi.mock('../Tooltip', () => ({
  LightTooltip: ({ children }: any) => <div>{children}</div>,
}));

const deploymentData = {
  kind: 'Deployment',
  metadata: { name: 'test-deployment', namespace: 'default', uid: 'dep-123' },
  spec: {
    selector: { matchLabels: { app: 'test-app' } },
    template: {
      spec: {
        containers: [{ name: 'nginx', image: 'nginx', imagePullPolicy: 'Always' }],
        nodeName: '',
      },
    },
  },
  status: {},
};

const statefulSetData = {
  kind: 'StatefulSet',
  metadata: { name: 'test-ss', namespace: 'default', uid: 'ss-123' },
  spec: {
    selector: { matchLabels: { app: 'test-app' } },
    template: {
      spec: {
        containers: [{ name: 'nginx', image: 'nginx', imagePullPolicy: 'Always' }],
        nodeName: '',
      },
    },
  },
  status: {},
};

const jobData = {
  kind: 'Job',
  metadata: { name: 'test-job', namespace: 'default', uid: 'job-123' },
  spec: {
    selector: { matchLabels: { 'batch.kubernetes.io/controller-uid': 'job-123' } },
    template: {
      spec: {
        containers: [{ name: 'worker', image: 'busybox', imagePullPolicy: 'Always' }],
      },
    },
  },
  status: {},
};

const mockPodData = {
  kind: 'Pod',
  metadata: { name: 'test-pod-1', namespace: 'default', uid: 'pod-123' },
  spec: { containers: [{ name: 'nginx', image: 'nginx', imagePullPolicy: 'Always' }] },
  status: { phase: 'Running', containerStatuses: [{ name: 'nginx', restartCount: 0 }] },
};

describe('LogsButton', () => {
  let originalGetLogs: any;

  beforeEach(() => {
    originalGetLogs = Pod.prototype.getLogs;
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    Pod.prototype.getLogs = originalGetLogs;
    terminalLoading = undefined;
    localStorage.clear();
  });

  it('renders the logs button for a Deployment', () => {
    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    expect(screen.getByLabelText('Show logs')).toBeInTheDocument();
  });

  it('renders the logs button for a StatefulSet', () => {
    render(
      <TestContext>
        <LogsButton item={new StatefulSet(statefulSetData as any)} />
      </TestContext>
    );
    expect(screen.getByLabelText('Show logs')).toBeInTheDocument();
  });

  it('does not render the logs button without a loggable workload', () => {
    const { rerender } = render(
      <TestContext>
        <LogsButton item={null} />
      </TestContext>
    );

    expect(screen.queryByLabelText('Show logs')).not.toBeInTheDocument();

    const unknownItem = new MockKubeObject({ kind: 'Unknown', metadata: { name: 'unknown' } });
    rerender(
      <TestContext>
        <LogsButton item={unknownItem as any} />
      </TestContext>
    );

    expect(screen.queryByLabelText('Show logs')).not.toBeInTheDocument();
  });

  it('uses the Job spec.selector when launching logs for a Job', async () => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });

    render(
      <TestContext>
        <LogsButton item={new Job(jobData as any)} />
      </TestContext>
    );

    const button = screen.getByLabelText('Show logs');
    expect(button).toBeInTheDocument();
    fireEvent.click(button);

    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(
        mockClusterFetch.mock.calls.some(
          (args: any[]) =>
            typeof args[0] === 'string' &&
            args[0].includes(`labelSelector=${encodeURIComponent('app=test')}`)
        )
      ).toBe(true);
    });

    expect(vi.mocked(labelSelectorToQuery)).toHaveBeenCalledWith(jobData.spec.selector);
  });

  it('falls back to batch.kubernetes.io/job-name label when Job has no spec.selector', async () => {
    const jobWithoutSelector = {
      kind: 'Job',
      metadata: { name: 'test-job', namespace: 'default', uid: 'job-456' },
      spec: {
        template: {
          spec: {
            containers: [{ name: 'worker', image: 'busybox', imagePullPolicy: 'Always' }],
          },
        },
      },
      status: {},
    };

    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });

    render(
      <TestContext>
        <LogsButton item={new Job(jobWithoutSelector as any)} />
      </TestContext>
    );

    const button = screen.getByLabelText('Show logs');
    fireEvent.click(button);

    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(
        mockClusterFetch.mock.calls.some(
          (args: any[]) =>
            typeof args[0] === 'string' &&
            args[0].includes(
              `labelSelector=${encodeURIComponent('batch.kubernetes.io/job-name=test-job')}`
            )
        )
      ).toBe(true);
    });

    expect(vi.mocked(labelSelectorToQuery)).not.toHaveBeenCalled();
  });

  // Neither kind has a pod selector, so their pods are found by the label their
  // controllers set to the set's name.
  it.each([
    ['JobSet', JobSet, 'jobset.sigs.k8s.io/jobset-name=training'],
    ['LeaderWorkerSet', LeaderWorkerSet, 'leaderworkerset.sigs.k8s.io/name=training'],
  ])('lists the pods of a %s by its name label', async (kind, WorkloadClass, labelSelector) => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });

    render(
      <TestContext>
        <LogsButton
          item={
            new WorkloadClass({
              kind,
              metadata: { name: 'training', namespace: 'default', uid: `${kind}-123` },
              spec: {},
              status: {},
            } as any)
          }
        />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    render(<TestContext>{mockActivityLaunch.mock.calls[0][0].content}</TestContext>);

    await waitFor(() => {
      expect(mockClusterFetch).toHaveBeenCalledWith(
        expect.stringContaining(`labelSelector=${encodeURIComponent(labelSelector)}`),
        expect.anything()
      );
    });
    expect(vi.mocked(labelSelectorToQuery)).not.toHaveBeenCalled();
  });

  describe('with pods that run different containers', () => {
    // A leader worker set's leader and worker pods, like a job set's replicated jobs,
    // can run different containers.
    const leaderPod = {
      ...mockPodData,
      metadata: { name: 'leader', namespace: 'default', uid: 'leader' },
      spec: { containers: [{ name: 'leader', image: 'busybox' }] },
    };
    const workerPod = {
      ...mockPodData,
      metadata: { name: 'worker', namespace: 'default', uid: 'worker' },
      spec: { containers: [{ name: 'worker', image: 'busybox' }] },
    };
    let streams: Array<[string, string]>;
    let previousStreams: Array<[string, string]>;

    async function openLogs(pods: object[] = [leaderPod, workerPod]) {
      mockClusterFetch.mockResolvedValue({ json: async () => ({ items: pods }) });
      streams = [];
      previousStreams = [];
      Pod.prototype.getLogs = vi.fn(function (
        this: Pod,
        container: string,
        _onLogs: unknown,
        options: { showPrevious?: boolean }
      ) {
        (options.showPrevious ? previousStreams : streams).push([this.getName(), container]);
        return () => {};
      }) as any;

      render(
        <TestContext>
          <LogsButton
            item={
              new LeaderWorkerSet({
                kind: 'LeaderWorkerSet',
                metadata: { name: 'serving', namespace: 'default', uid: 'lws-123' },
                spec: {},
                status: {},
              } as any)
            }
          />
        </TestContext>
      );
      fireEvent.click(screen.getByLabelText('Show logs'));
      render(<TestContext>{mockActivityLaunch.mock.calls[0][0].content}</TestContext>);
      await waitFor(() => expect(streams.length).toBeGreaterThan(0));
    }

    it('streams all pods only from those that run the selected container', async () => {
      await openLogs();

      expect(streams).toEqual([['leader', 'leader']]);

      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Container' }));
      fireEvent.click(await screen.findByRole('option', { name: 'worker' }));

      await waitFor(() => expect(streams).toContainEqual(['worker', 'worker']));
      expect(streams).not.toContainEqual(['leader', 'worker']);
    });

    it('offers the previous logs of a container that a pod other than the first restarted', async () => {
      const restartedWorkerPod = {
        ...workerPod,
        metadata: { name: 'restarted-worker', namespace: 'default', uid: 'restarted-worker' },
        status: { phase: 'Running', containerStatuses: [{ name: 'worker', restartCount: 1 }] },
      };
      await openLogs([leaderPod, workerPod, restartedWorkerPod]);

      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Container' }));
      fireEvent.click(await screen.findByRole('option', { name: 'worker (Restarted)' }));
      const previousSwitch = await screen.findByRole('checkbox', { name: 'Show previous' });
      expect(previousSwitch).toBeEnabled();
      fireEvent.click(previousSwitch);

      await waitFor(() => expect(previousStreams).toContainEqual(['restarted-worker', 'worker']));
    });

    it("switches to the selected pod's container when it lacks the selected one", async () => {
      await openLogs();
      streams.length = 0;

      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Select Pod' }));
      fireEvent.click(await screen.findByRole('option', { name: 'worker' }));

      await waitFor(() => expect(streams).toEqual([['worker', 'worker']]));
    });
  });

  it('launches activity with correct metadata on click', () => {
    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    expect(mockActivityLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'logs-dep-123',
        title: 'Logs: test-deployment',
      })
    );
  });

  it('shows warning when no pods found', async () => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [] }) });
    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
        expect.stringMatching(/No pods found/i),
        expect.anything()
      );
    });
  });

  it('shows an error when the workload has no label selector', async () => {
    vi.mocked(labelSelectorToQuery).mockReturnValueOnce('');

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
        expect.stringMatching(/Failed to fetch pods/i),
        expect.objectContaining({ variant: 'error' })
      );
    });
    expect(mockClusterFetch).not.toHaveBeenCalled();
  });

  it('shows an error for an invalid pods response', async () => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({}) });

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
        expect.stringMatching(/Failed to fetch pods/i),
        expect.objectContaining({ variant: 'error' })
      );
    });
    expect(mockClusterFetch).toHaveBeenCalledOnce();
  });

  it('shows an error when fetching related pods fails', async () => {
    mockClusterFetch.mockRejectedValue(new Error('network unavailable'));

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
        expect.stringMatching(/Failed to fetch pods/i),
        expect.objectContaining({ variant: 'error' })
      );
    });
    expect(mockClusterFetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['malformed JSON', '{'],
    ['a non-array value', '"error"'],
    ['an empty array', '[]'],
    ['only unknown severities', '["verbose"]'],
  ])('falls back to all severities for %s in storage', async (_case, storedValue) => {
    localStorage.setItem('headlamp.logs.severityFilter', storedValue);
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => expect(screen.getByTestId('mock-log-viewer')).toBeInTheDocument());
    expect(document.querySelectorAll('.MuiSelect-select')[4]).toHaveTextContent('All');
  });

  it('restores valid severities from storage', async () => {
    localStorage.setItem('headlamp.logs.severityFilter', '["error","info","unknown"]');
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => expect(document.querySelectorAll('.MuiSelect-select')[4]).toBeTruthy());
    expect(document.querySelectorAll('.MuiSelect-select')[4]).toHaveTextContent('ERROR, INFO');
  });

  it('streams logs successfully', async () => {
    const streamedClusters: string[] = [];
    mockClusterFetch.mockResolvedValue({
      json: async () => ({ items: [mockPodData] }),
    });

    Pod.prototype.getLogs = vi.fn(function (this: Pod, ...args: any[]) {
      streamedClusters.push(this.cluster);
      const onLogs = args.find(arg => typeof arg === 'function');
      onLogs({ logs: ['log line 1\n'] });
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any, 'test-cluster')} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('log line 1'));
    });
    expect(streamedClusters).toEqual(['test-cluster']);
  });

  it('replays a selected pod batch when the terminal becomes ready without another update', async () => {
    const loading = Promise.withResolvers<void>();
    terminalLoading = loading.promise;
    localStorage.setItem('headlamp.logs.severityFilter', '["error"]');
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });
    const getLogs = vi.fn<Pod['getLogs']>(() => () => {});
    Pod.prototype.getLogs = getLogs;

    render(
      <TestContext>
        <WorkloadLogs item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(1));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Select Pod' }));
    fireEvent.click(await screen.findByRole('option', { name: 'test-pod-1' }));
    await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(2));

    const onLogs = getLogs.mock.calls[1][1];
    if (typeof onLogs !== 'function') throw new Error('Expected the selected pod log callback');
    act(() => onLogs({ logs: ['INFO hidden\n', 'ERROR pending batch\n'], hasJsonLogs: false }));
    expect(mockXTermWrite).not.toHaveBeenCalled();

    await act(async () => loading.resolve());

    expect(mockXTermWrite.mock.calls).toEqual([['ERROR pending batch\r\n']]);
  });

  it('replays the logs of all pods when the terminal becomes ready without another update', async () => {
    const loading = Promise.withResolvers<void>();
    terminalLoading = loading.promise;
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });
    const getLogs = vi.fn<Pod['getLogs']>(() => () => {});
    Pod.prototype.getLogs = getLogs;

    render(
      <TestContext>
        <WorkloadLogs item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(1));
    const onLogs = getLogs.mock.calls[0][1];
    if (typeof onLogs !== 'function') throw new Error('Expected the log callback');
    vi.useFakeTimers();
    act(() => onLogs({ logs: ['ERROR pending batch\n'], hasJsonLogs: false }));
    act(() => vi.advanceTimersByTime(250));
    vi.useRealTimers();
    expect(mockXTermWrite).not.toHaveBeenCalled();

    await act(async () => loading.resolve());

    expect(mockXTermWrite.mock.calls).toEqual([['[test-pod-1] ERROR pending batch\r\n']]);
  });

  it('streams a selected pod in chunks and ignores updates after unmount', async () => {
    const requestAnimationFrameSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(callback => {
        callback(0);
        return 1;
      });
    mockClusterFetch.mockResolvedValue({
      json: async () => ({ items: [mockPodData] }),
    });

    let onLogsCallback: any;
    Pod.prototype.getLogs = vi.fn((...args: any[]) => {
      onLogsCallback = args.find(arg => typeof arg === 'function');
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    const { unmount } = render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => expect(document.querySelectorAll('.MuiSelect-select')[0]).toBeTruthy());
    fireEvent.mouseDown(document.querySelectorAll('.MuiSelect-select')[0]);
    fireEvent.click(await screen.findByText('test-pod-1'));
    await waitFor(() => expect(onLogsCallback).toBeDefined());

    act(() => {
      onLogsCallback({ logs: Array.from({ length: 2500 }, (_, index) => `line ${index}\n`) });
    });
    expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('line 999'));
    expect(requestAnimationFrameSpy).toHaveBeenCalled();

    // A batch larger than the chunk size has to be drained completely, even if the
    // stream goes quiet right after it.
    expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('line 1000'));
    expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('line 2499'));

    mockXTermWrite.mockClear();
    unmount();
    act(() => onLogsCallback({ logs: ['after unmount\n'] }));
    expect(mockXTermWrite).not.toHaveBeenCalled();
    requestAnimationFrameSpy.mockRestore();
  });

  it.each(['all pods', 'selected pod'])(
    'restarts %s and clears the reconnect prompt',
    async mode => {
      mockClusterFetch.mockResolvedValue({
        json: async () => ({ items: [mockPodData] }),
      });

      let onReconnectStop: (() => void) | undefined;
      const cancels: Array<ReturnType<typeof vi.fn>> = [];
      const getLogs = vi.spyOn(Pod.prototype, 'getLogs').mockImplementation((...args) => {
        if (args.length === 3) {
          onReconnectStop = args[2].onReconnectStop;
        }
        const cancel = vi.fn();
        cancels.push(cancel);
        return cancel;
      });

      render(
        <TestContext>
          <LogsButton item={new Deployment(deploymentData as any)} />
        </TestContext>
      );
      fireEvent.click(screen.getByLabelText('Show logs'));
      const activityContent = mockActivityLaunch.mock.calls[0][0].content;
      render(<TestContext>{activityContent}</TestContext>);

      await waitFor(() => expect(getLogs).toHaveBeenCalled());
      if (mode === 'selected pod') {
        const callsBefore = getLogs.mock.calls.length;
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Select Pod' }));
        fireEvent.click(await screen.findByRole('option', { name: 'test-pod-1' }));
        await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(callsBefore + 1));
      }

      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Since' }));
      fireEvent.click(await screen.findByRole('option', { name: 'Last 15 minutes' }));
      await waitFor(() =>
        expect(getLogs).toHaveBeenLastCalledWith(
          'nginx',
          expect.any(Function),
          expect.objectContaining({ sinceSeconds: 900, follow: true })
        )
      );

      const callsBeforeReconnect = getLogs.mock.calls.length;
      const cancelPrevious = cancels[cancels.length - 1];
      expect(cancelPrevious).not.toHaveBeenCalled();
      mockXTermClear.mockClear();

      act(() => onReconnectStop?.());
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect test stream' }));

      await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(callsBeforeReconnect + 1));
      expect(cancelPrevious).toHaveBeenCalledTimes(1);
      expect(getLogs).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({ sinceSeconds: 900, follow: true })
      );
      expect(cancels[cancels.length - 1]).not.toHaveBeenCalled();
      expect(mockXTermClear).toHaveBeenCalled();
      expect(
        screen.queryByRole('button', { name: 'Reconnect test stream' })
      ).not.toBeInTheDocument();
    }
  );

  it('updates stream options for a restarted container', async () => {
    const restartedPod = {
      ...mockPodData,
      spec: {
        containers: [
          { name: 'nginx', image: 'nginx' },
          { name: 'sidecar', image: 'busybox' },
        ],
      },
      status: {
        ...mockPodData.status,
        containerStatuses: [
          { name: 'nginx', restartCount: 1 },
          { name: 'sidecar', restartCount: 0 },
        ],
      },
    };
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [restartedPod] }) });
    Pod.prototype.getLogs = vi.fn(() => () => {}) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    const previousSwitch = await screen.findByRole('checkbox', {
      name: 'Show previous',
    });
    expect(previousSwitch).toBeEnabled();
    fireEvent.click(previousSwitch);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Timestamps' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Follow' }));

    const selects = document.querySelectorAll('.MuiSelect-select');
    fireEvent.mouseDown(selects[2]);
    fireEvent.click(await screen.findByText('1000'));
    fireEvent.mouseDown(document.querySelectorAll('.MuiSelect-select')[1]);
    fireEvent.click(await screen.findByText('sidecar'));

    await waitFor(() => {
      expect(Pod.prototype.getLogs).toHaveBeenLastCalledWith(
        'sidecar',
        expect.any(Function),
        expect.objectContaining({
          tailLines: 1000,
          showPrevious: true,
          showTimestamps: false,
          follow: false,
        })
      );
    });
  });

  it('refetches a selected pod with the selected Since window', async () => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });
    Pod.prototype.getLogs = vi.fn(() => () => {}) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    const getLogsMock = vi.mocked(Pod.prototype.getLogs);
    await waitFor(() => expect(getLogsMock).toHaveBeenCalled());
    getLogsMock.mockClear();

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Select Pod' }));
    fireEvent.click(await screen.findByRole('option', { name: 'test-pod-1' }));
    await waitFor(() => {
      expect(getLogsMock).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({ sinceSeconds: undefined })
      );
    });
    getLogsMock.mockClear();

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Since' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Last 15 minutes' }));

    await waitFor(() => {
      expect(getLogsMock).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({ sinceSeconds: 900, follow: true, showPrevious: false })
      );
    });
  });

  it('refetches the selected Since window when logs are populated and Follow is off', async () => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });
    Pod.prototype.getLogs = vi.fn((...args: any[]) => {
      const onLogs = args.find(arg => typeof arg === 'function');
      onLogs({ logs: ['log line 1\n'] });
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('log line 1'));
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Follow' }));

    // With Follow off and logs already loaded, the stream is paused and not refetched.
    const callsBefore = vi.mocked(Pod.prototype.getLogs).mock.calls.length;
    fireEvent.mouseDown(document.querySelectorAll('.MuiSelect-select')[3]);
    fireEvent.click(await screen.findByText('Last 15 minutes'));

    await waitFor(() => {
      expect(Pod.prototype.getLogs).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Function),
        expect.objectContaining({ sinceSeconds: 900, follow: false })
      );
    });
    expect(vi.mocked(Pod.prototype.getLogs).mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('refetches when Lines, Show previous, or Timestamps change with populated logs and Follow off', async () => {
    const restartedPod = {
      ...mockPodData,
      status: {
        ...mockPodData.status,
        containerStatuses: [{ name: 'nginx', restartCount: 1 }],
      },
    };
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [restartedPod] }) });
    Pod.prototype.getLogs = vi.fn((...args: any[]) => {
      const onLogs = args.find(arg => typeof arg === 'function');
      onLogs({ logs: ['log line 1\n'] });
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => {
      expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('log line 1'));
    });

    fireEvent.click(screen.getByRole('checkbox', { name: 'Follow' }));

    const getLogsMock = vi.mocked(Pod.prototype.getLogs);
    const callsAfterPause = getLogsMock.mock.calls.length;

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Lines' }));
    fireEvent.click(await screen.findByRole('option', { name: '1000' }));

    await waitFor(() => {
      expect(getLogsMock.mock.calls.length).toBeGreaterThan(callsAfterPause);
      expect(getLogsMock).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({ tailLines: 1000, follow: false })
      );
    });

    const callsAfterLines = getLogsMock.mock.calls.length;
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show previous' }));

    await waitFor(() => {
      expect(getLogsMock.mock.calls.length).toBeGreaterThan(callsAfterLines);
      expect(getLogsMock).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({ tailLines: 1000, showPrevious: true, follow: false })
      );
    });

    const callsAfterPrevious = getLogsMock.mock.calls.length;
    fireEvent.click(screen.getByRole('checkbox', { name: 'Timestamps' }));

    await waitFor(() => {
      expect(getLogsMock.mock.calls.length).toBeGreaterThan(callsAfterPrevious);
      expect(getLogsMock).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({
          tailLines: 1000,
          showPrevious: true,
          showTimestamps: false,
          follow: false,
        })
      );
    });
  });

  it('debounces processAllLogs and batches multiple pod updates', async () => {
    vi.useFakeTimers();
    mockClusterFetch.mockResolvedValue({
      json: async () => ({
        items: [
          { ...mockPodData, metadata: { name: 'pod-1', uid: 'u1' } },
          { ...mockPodData, metadata: { name: 'pod-2', uid: 'u2' } },
        ],
      }),
    });

    let pod1Callback: any;
    let pod2Callback: any;

    Pod.prototype.getLogs = vi.fn(function (this: any, ...args: any[]) {
      const onLogs = args.find(arg => typeof arg === 'function');
      if (this.getName() === 'pod-1') pod1Callback = onLogs;
      if (this.getName() === 'pod-2') pod2Callback = onLogs;
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => expect(pod1Callback).toBeDefined());
    await waitFor(() => expect(pod2Callback).toBeDefined());

    // Send updates from both pods
    act(() => {
      pod1Callback({ logs: ['2023-01-01T00:00:01Z pod1 log\n'] });
      pod2Callback({ logs: ['2023-01-01T00:00:02Z pod2 log\n'] });
    });

    // Should not have updated terminal yet due to debounce
    expect(mockXTermWrite).not.toHaveBeenCalled();

    // Advance time by 250ms
    act(() => {
      vi.advanceTimersByTime(250);
    });

    // Now it should be called once with aggregated logs
    expect(mockXTermWrite).toHaveBeenCalledTimes(1);
    const written = mockXTermWrite.mock.calls[0][0];
    expect(written).toContain('[pod-1] 2023-01-01T00:00:01Z pod1 log');
    expect(written).toContain('[pod-2] 2023-01-01T00:00:02Z pod2 log');

    vi.useRealTimers();
  });

  it('orders entries of all pods within the same second', async () => {
    vi.useFakeTimers();
    mockClusterFetch.mockResolvedValue({
      json: async () => ({
        items: [
          { ...mockPodData, metadata: { name: 'pod-1', uid: 'u1' } },
          { ...mockPodData, metadata: { name: 'pod-2', uid: 'u2' } },
        ],
      }),
    });

    const callbacks: Record<string, (result: { logs: string[] }) => void> = {};

    Pod.prototype.getLogs = vi.fn(function (this: any, ...args: any[]) {
      callbacks[this.getName()] = args.find(arg => typeof arg === 'function');
      return () => {};
    }) as any;

    render(
      <TestContext>
        <WorkloadLogs item={new Deployment(deploymentData as any)} />
      </TestContext>
    );

    await waitFor(() => expect(Object.keys(callbacks)).toEqual(['pod-1', 'pod-2']));

    act(() => {
      callbacks['pod-1']({
        logs: ['2023-01-01T00:00:01.100000000Z first\n', '2023-01-01T00:00:01.300000000Z third\n'],
      });
      callbacks['pod-2']({
        logs: [
          '2023-01-01T00:00:01.200000000Z second\n',
          '2023-01-01T00:00:01.300000001Z fourth\n',
        ],
      });
    });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    const written: string = mockXTermWrite.mock.calls[0][0];
    expect(written.match(/first|second|third|fourth/g)).toEqual([
      'first',
      'second',
      'third',
      'fourth',
    ]);

    vi.useRealTimers();
  });

  it('cancels timer on unmount', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(global, 'clearTimeout');

    // Mock logs arrival to trigger timer
    mockClusterFetch.mockResolvedValue({
      json: async () => ({ items: [mockPodData] }),
    });

    let onLogsCallback: any;
    Pod.prototype.getLogs = vi.fn((...args: any[]) => {
      const onLogs = args.find(arg => typeof arg === 'function');
      onLogsCallback = onLogs;
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    const { unmount } = render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => expect(onLogsCallback).toBeDefined());

    // Trigger logs arrival which starts the debounce timer
    act(() => {
      onLogsCallback({ logs: ['some logs\n'] });
    });

    unmount();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    vi.useRealTimers();
  });

  it('launchWorkloadLogs opens Activity programmatically without a click', () => {
    const dispatchMock = vi.fn();
    launchWorkloadLogs(new Deployment(deploymentData as any) as any, dispatchMock);

    expect(mockActivityLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'logs-dep-123',
        title: 'Logs: test-deployment',
        location: 'full',
      })
    );

    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'headlamp.logs',
      data: {
        status: 'open',
      },
    });
  });

  it('renders workload logs inline without launching an Activity', async () => {
    mockClusterFetch.mockResolvedValue({ json: async () => ({ items: [mockPodData] }) });

    render(
      <TestContext>
        <WorkloadLogs item={new Deployment(deploymentData as any)} />
      </TestContext>
    );

    await waitFor(() => expect(mockClusterFetch).toHaveBeenCalled());
    expect(screen.getByTestId('mock-log-viewer')).toBeInTheDocument();
    expect(mockActivityLaunch).not.toHaveBeenCalled();
  });

  it('launchWorkloadLogs ignores non-loggable workloads safely (cross-bundle check)', () => {
    class UnknownWorkload extends MockKubeObject {
      static kind = 'Unknown';
    }
    const unknownItem = new UnknownWorkload({
      metadata: { name: 'unknown', uid: 'u-123' },
    });
    const dispatchMock = vi.fn();
    launchWorkloadLogs(unknownItem as any, dispatchMock);

    expect(mockActivityLaunch).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('launchWorkloadLogs works for foreign workloads with loggable kinds (cross-bundle compatibility)', () => {
    class ForeignDeployment extends MockKubeObject {
      static kind = 'Deployment'; // Same kind as a real loggable workload
    }
    const foreignItem = new ForeignDeployment({
      kind: 'Deployment',
      metadata: { name: 'foreign-dep', namespace: 'default', uid: 'foreign-123' },
    });

    const dispatchMock = vi.fn();
    launchWorkloadLogs(foreignItem as any, dispatchMock);

    expect(mockActivityLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'logs-foreign-123',
        title: 'Logs: foreign-dep',
      })
    );
    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'headlamp.logs',
      })
    );
  });

  it('filters logs by severity and updates xterm without restarting stream', async () => {
    mockClusterFetch.mockResolvedValue({
      json: async () => ({ items: [mockPodData] }),
    });

    let getLogsCallCount = 0;
    let onLogsCallback: any;

    Pod.prototype.getLogs = vi.fn((...args: any[]) => {
      getLogsCallCount++;
      const onLogs = args.find(arg => typeof arg === 'function');
      onLogsCallback = onLogs;
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );

    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    await waitFor(() => expect(onLogsCallback).toBeDefined());
    expect(getLogsCallCount).toBe(1);

    // Initial logs
    act(() => {
      onLogsCallback({
        logs: ['[ERROR] failed\n', '[INFO] started\n'],
      });
    });

    await waitFor(() => {
      expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('[ERROR] failed'));
      expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('[INFO] started'));
    });

    mockXTermWrite.mockClear();
    mockXTermClear.mockClear();

    // Now change severity filter by directly clicking the button
    const selects = document.querySelectorAll('.MuiSelect-select');
    const severitySelect = selects[4];
    fireEvent.mouseDown(severitySelect);

    await waitFor(() => {
      expect(document.querySelector('.MuiList-root')).toBeInTheDocument();
    });

    const infoOption = Array.from(document.querySelectorAll('.MuiMenuItem-root')).find(
      el => el.textContent === 'INFO'
    );
    fireEvent.click(infoOption!);

    // Close the dropdown
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

    // It should clear and write the filtered logs
    await waitFor(() => {
      expect(mockXTermClear).toHaveBeenCalled();
    });

    expect(mockXTermWrite).toHaveBeenCalledWith(expect.stringContaining('[ERROR] failed'));
    expect(mockXTermWrite).not.toHaveBeenCalledWith(expect.stringContaining('[INFO] started'));

    // Verify stream was not restarted
    expect(getLogsCallCount).toBe(1);
  });
  // A severity change repaints the terminal from the logs kept in state. Only the entries
  // already drained are on screen, so repainting the whole batch would let the frames that
  // are still queued append their entries a second time.
  it('does not duplicate the queued tail when the severity changes mid-drain', async () => {
    const frames: FrameRequestCallback[] = [];
    const requestAnimationFrameSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(callback => {
        frames.push(callback);
        return frames.length;
      });
    mockClusterFetch.mockResolvedValue({
      json: async () => ({ items: [mockPodData] }),
    });

    let onLogsCallback: any;
    Pod.prototype.getLogs = vi.fn((...args: any[]) => {
      onLogsCallback = args.find(arg => typeof arg === 'function');
      return () => {};
    }) as any;

    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    fireEvent.click(screen.getByLabelText('Show logs'));
    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    // The drain only runs for a single selected pod; "All pods" repaints wholesale.
    await waitFor(() => expect(document.querySelectorAll('.MuiSelect-select')[0]).toBeTruthy());
    fireEvent.mouseDown(document.querySelectorAll('.MuiSelect-select')[0]);
    fireEvent.click(await screen.findByText('test-pod-1'));
    await waitFor(() => expect(onLogsCallback).toBeDefined());

    // Two chunks worth of entries, so the second one is left queued on a frame.
    const newLogs = Array.from({ length: 1500 }, (_, index) => `[ERROR] line ${index}\n`);
    act(() => onLogsCallback({ logs: newLogs }));
    expect(frames).toHaveLength(1);

    // Repaint under a narrowed severity while that frame is still pending. Clicking INFO
    // deselects it, so the ERROR entries above stay on screen.
    mockXTermWrite.mockClear();
    const severitySelect = document.querySelectorAll('.MuiSelect-select')[4];
    fireEvent.mouseDown(severitySelect);
    await waitFor(() => expect(document.querySelector('.MuiList-root')).toBeInTheDocument());
    const infoOption = Array.from(document.querySelectorAll('.MuiMenuItem-root')).find(
      el => el.textContent === 'INFO'
    );
    fireEvent.click(infoOption!);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(mockXTermClear).toHaveBeenCalled());

    // The repaint owes the terminal only what had been drained, so the frame that is still
    // queued can append the rest without any entry reaching the terminal twice.
    const repainted = mockXTermWrite.mock.calls.map(call => call[0]).join('');
    expect(repainted).toContain('line 999');
    expect(repainted).not.toContain('line 1000');

    act(() => frames[0](0));

    const written = mockXTermWrite.mock.calls.map(call => call[0]).join('');
    const timesWritten = (index: number) => written.split(`line ${index}\r\n`).length - 1;
    expect(timesWritten(999)).toBe(1);
    expect(timesWritten(1000)).toBe(1);
    expect(timesWritten(1499)).toBe(1);

    requestAnimationFrameSpy.mockRestore();
  });

  it('broadcasts severity updates to other hook instances', async () => {
    const getLogsMock = vi.fn(() => {
      return () => {};
    });
    Pod.prototype.getLogs = getLogsMock;

    // 1. Render a consumer hook
    const { result } = renderHook(() =>
      useLocalStorageState<string[]>('headlamp.logs.severityFilter', ['error', 'warn', 'info'])
    );

    mockClusterFetch.mockResolvedValue({
      json: async () => ({ items: [mockPodData] }),
    });

    mockActivityLaunch.mockClear();

    // 2. Render the component and trigger log fetching
    render(
      <TestContext>
        <LogsButton item={new Deployment(deploymentData as any)} />
      </TestContext>
    );
    const button = screen.getByRole('button', { name: 'Show logs' });
    fireEvent.click(button);

    const activityContent = mockActivityLaunch.mock.calls[0][0].content;
    render(<TestContext>{activityContent}</TestContext>);

    // 3. Wait for the popup to open and mock the log response
    await waitFor(() => {
      expect(getLogsMock).toHaveBeenCalled();
    });

    // 4. Change severity filter directly in the UI
    const selects = document.querySelectorAll('.MuiSelect-select');
    const severitySelect = selects[4];
    fireEvent.mouseDown(severitySelect);

    await waitFor(() => {
      expect(document.querySelector('.MuiList-root')).toBeInTheDocument();
    });

    const infoOption = Array.from(document.querySelectorAll('.MuiMenuItem-root')).find(
      el => el.textContent === 'INFO'
    );
    // Uncheck INFO
    fireEvent.click(infoOption!);

    // 5. Verify the hook state reflects the unchecked INFO severity
    // (default was ['error', 'warn', 'info'], so unchecking INFO leaves ['error', 'warn'])
    expect(result.current[0]).toEqual(['error', 'warn']);
  });
});
