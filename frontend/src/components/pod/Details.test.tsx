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

import { act, render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { SnackbarProvider } from 'notistack';
import { Provider } from 'react-redux';
import { Route, Router } from 'react-router-dom';
import defaultStore from '../../redux/stores/store';
import { TestContext } from '../../test';

const { mockActivityLaunch, mockDispatchHeadlampEvent } = vi.hoisted(() => ({
  mockActivityLaunch: vi.fn(),
  mockDispatchHeadlampEvent: vi.fn(),
}));

vi.mock('../activity/Activity', () => ({
  Activity: {
    launch: (...args: any[]) => mockActivityLaunch(...args),
    close: vi.fn(),
  },
}));

vi.mock('../../redux/headlampEventSlice', async () => {
  const actual = await vi.importActual<typeof import('../../redux/headlampEventSlice')>(
    '../../redux/headlampEventSlice'
  );

  return {
    ...actual,
    useEventCallback: () => mockDispatchHeadlampEvent,
  };
});
let capturedOnResourceUpdate: ((item: any, error?: any) => void) | undefined;
let capturedExtraInfo: ((item: any) => any[]) | undefined;
let capturedExtraSections: ((item: any, context: any) => any[]) | undefined;

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    capturedOnResourceUpdate = props.onResourceUpdate;
    capturedExtraInfo = props.extraInfo;
    capturedExtraSections = props.extraSections;
    return <div data-testid="details-grid" />;
  },
  ConditionsSection: () => null,
  ContainersSection: () => null,
  VolumeSection: () => null,
  MetadataDictGrid: () => null,
}));

vi.mock('../common/Terminal', () => ({
  default: () => <div data-testid="mock-terminal" />,
}));

vi.mock('../common/LogViewer', () => ({
  LogViewer: () => <div data-testid="mock-log-viewer" />,
}));

vi.mock('../common/ActionButton', () => ({
  default: () => null,
}));

vi.mock('../common/Link', () => ({
  default: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('../common/SectionBox', () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('../common/SimpleTable', () => ({
  default: () => null,
}));

vi.mock('../common/Tooltip/TooltipLight', () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('../common/Resource/AuthVisible', () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('../diagnostics/Diagnostics', () => ({
  PodDiagnosticsSection: () => null,
}));

vi.mock('../../lib/k8s', () => ({}));

vi.mock('../../lib/k8s/pod', () => {
  const Pod = vi.fn();
  return { default: Pod, __esModule: true };
});

vi.mock('../../lib/k8s/cluster', () => ({}));

vi.mock('./List', () => ({
  makePodStatusLabel: () => 'Running',
}));

vi.mock('./PodDebugAction', () => ({
  PodDebugAction: () => null,
}));

vi.mock('../globalSearch/useLocalStorageState', () => ({
  useLocalStorageState: () => [false, vi.fn()],
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(),
}));

// Must import after mocks are set up
const { default: PodDetails, getPodResourceRows } = await import('./Details');

const mockPod = {
  metadata: {
    name: 'test-pod',
    namespace: 'default',
    uid: 'pod-uid-123',
    creationTimestamp: '2024-01-01T00:00:00Z',
    resourceVersion: '1',
  },
  spec: {
    containers: [{ name: 'nginx', image: 'nginx:latest' }],
    nodeName: 'test-node',
  },
  status: {
    phase: 'Running',
    conditions: [],
    containerStatuses: [
      {
        name: 'nginx',
        state: { running: { startedAt: '2024-01-01T00:00:00Z' } },
        ready: true,
        restartCount: 0,
        image: 'nginx:latest',
        imageID: 'nginx@sha256:abc',
        containerID: 'containerd://abc',
      },
    ],
    hostIP: '10.0.0.1',
    podIP: '10.0.0.2',
  },
  cluster: 'main',
  resourceClaims: [],
};

function simulatePodLoad() {
  if (capturedOnResourceUpdate) {
    capturedOnResourceUpdate(mockPod);
  }
}

function renderPodDetailsWithHistory(initialUrl: string) {
  const history = createMemoryHistory({ initialEntries: [initialUrl] });
  render(
    <Provider store={defaultStore}>
      <SnackbarProvider>
        <Router history={history}>
          <Route path="/c/main/pods/:namespace/:name">
            <PodDetails name="test-pod" namespace="default" />
          </Route>
        </Router>
      </SnackbarProvider>
    </Provider>
  );
  return history;
}

describe('PodDetails auto-launch views', () => {
  beforeEach(() => {
    mockActivityLaunch.mockReset();
    mockDispatchHeadlampEvent.mockReset();
    capturedOnResourceUpdate = undefined;
  });

  it('does not auto-launch anything when no view param is present', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }} urlPrefix="/c/main/pods">
        <PodDetails name="test-pod" namespace="default" />
      </TestContext>
    );

    act(() => {
      simulatePodLoad();
    });

    expect(mockActivityLaunch).not.toHaveBeenCalled();
  });

  it('does not auto-launch when view param is something else', () => {
    render(
      <TestContext
        routerMap={{ namespace: 'default', name: 'test-pod' }}
        urlPrefix="/c/main/pods"
        urlSearchParams={{ view: 'other' }}
      >
        <PodDetails name="test-pod" namespace="default" />
      </TestContext>
    );

    act(() => {
      simulatePodLoad();
    });

    expect(mockActivityLaunch).not.toHaveBeenCalled();
  });

  describe('?view=logs', () => {
    it('auto-launches logs', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'logs' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      expect(mockActivityLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'logs-pod-uid-123',
        })
      );
    });

    it('does not re-launch on subsequent renders for the same pod', () => {
      const { rerender } = render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'logs' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });
      act(() => {
        rerender(
          <TestContext
            routerMap={{ namespace: 'default', name: 'test-pod' }}
            urlPrefix="/c/main/pods"
            urlSearchParams={{ view: 'logs' }}
          >
            <PodDetails name="test-pod" namespace="default" />
          </TestContext>
        );
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
    });

    it('re-launches when ?container changes for the same pod', () => {
      const history = renderPodDetailsWithHistory(
        '/c/main/pods/default/test-pod?view=logs&container=nginx'
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      expect(mockActivityLaunch.mock.calls[0][0].content.props.initialContainer).toBe('nginx');

      act(() => {
        history.push('/c/main/pods/default/test-pod?view=logs&container=sidecar');
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(2);
      expect(mockActivityLaunch.mock.calls[1][0].content.props.initialContainer).toBe('sidecar');
    });

    it('passes ?container as initialContainer', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'logs', container: 'nginx' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      const launchArg = mockActivityLaunch.mock.calls[0][0];
      expect(launchArg.content.props.initialContainer).toBe('nginx');
    });

    it('passes undefined initialContainer when ?container is absent', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'logs' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      const launchArg = mockActivityLaunch.mock.calls[0][0];
      expect(launchArg.content.props.initialContainer).toBeUndefined();
    });
  });

  describe('?view=exec', () => {
    it('auto-launches terminal', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'exec' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      expect(mockActivityLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'terminal-pod-uid-123',
          title: 'test-pod',
        })
      );
    });

    it('does not re-launch on subsequent renders for the same pod', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'exec' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });
      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
    });

    it('re-launches when ?container changes for the same pod', () => {
      const history = renderPodDetailsWithHistory(
        '/c/main/pods/default/test-pod?view=exec&container=nginx'
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      expect(mockActivityLaunch.mock.calls[0][0].content.props.initialContainer).toBe('nginx');

      act(() => {
        history.push('/c/main/pods/default/test-pod?view=exec&container=sidecar');
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(2);
      expect(mockActivityLaunch.mock.calls[1][0].content.props.initialContainer).toBe('sidecar');
    });

    it('passes ?container as initialContainer', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'exec', container: 'nginx' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      const launchArg = mockActivityLaunch.mock.calls[0][0];
      expect(launchArg.content.props.initialContainer).toBe('nginx');
    });

    it('passes undefined initialContainer when ?container is absent', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'exec' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
      const launchArg = mockActivityLaunch.mock.calls[0][0];
      expect(launchArg.content.props.initialContainer).toBeUndefined();
    });

    it('dispatches TERMINAL event with OPENED status', () => {
      render(
        <TestContext
          routerMap={{ namespace: 'default', name: 'test-pod' }}
          urlPrefix="/c/main/pods"
          urlSearchParams={{ view: 'exec' }}
        >
          <PodDetails name="test-pod" namespace="default" />
        </TestContext>
      );

      act(() => {
        simulatePodLoad();
      });

      expect(mockDispatchHeadlampEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'headlamp.terminal',
          data: expect.objectContaining({
            status: 'open',
          }),
        })
      );
    });
  });
});

describe('PodDetails Pod Group row', () => {
  beforeEach(() => {
    capturedExtraInfo = undefined;
  });

  function getPodGroupRow(schedulingGroup?: { podGroupName: string }) {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }} urlPrefix="/c/main/pods">
        <PodDetails name="test-pod" namespace="default" />
      </TestContext>
    );

    const rows = capturedExtraInfo!({
      ...mockPod,
      spec: { ...mockPod.spec, schedulingGroup },
    });

    return rows.find(row => row.name === 'Pod Group');
  }

  it('links to the pod group the pod was scheduled with', () => {
    const row = getPodGroupRow({ podGroupName: 'training-job-workers' });

    expect(row.hide).toBe(false);
    expect(row.value.props.routeName).toBe('PodGroup');
    expect(row.value.props.params).toEqual({
      namespace: 'default',
      name: 'training-job-workers',
    });

    const { getByText } = render(row.value);
    expect(getByText('training-job-workers')).toBeInTheDocument();
  });

  it('hides the row when the pod has no scheduling group', () => {
    expect(getPodGroupRow().hide).toBe(true);
  });
});

describe('PodDetails volumes section', () => {
  it("passes the pod's cluster so volume links open in that cluster", () => {
    capturedExtraSections = undefined;
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }} urlPrefix="/c/main/pods">
        <PodDetails name="test-pod" namespace="default" />
      </TestContext>
    );

    const sections = capturedExtraSections!({ ...mockPod, cluster: 'cluster-b' }, { events: [] });
    const volumes = sections.find(section => section.id === 'headlamp.pod-volumes');

    expect(volumes.section.props.cluster).toBe('cluster-b');
  });
});

describe('PodDetails resources', () => {
  it('combines pod-level requests and limits in resource-name order', () => {
    expect(
      getPodResourceRows({
        requests: { memory: '1Gi', cpu: '500m', 'hugepages-2Mi': '64Mi' },
        limits: { memory: '2Gi', cpu: '1', 'ephemeral-storage': '4Gi' },
      })
    ).toEqual([
      { name: 'cpu', request: '500m', limit: '1' },
      { name: 'ephemeral-storage', request: '', limit: '4Gi' },
      { name: 'hugepages-2Mi', request: '64Mi', limit: '' },
      { name: 'memory', request: '1Gi', limit: '2Gi' },
    ]);
  });

  it('adds the resources section only when the pod-level field is present', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }} urlPrefix="/c/main/pods">
        <PodDetails name="test-pod" namespace="default" />
      </TestContext>
    );

    const withoutResources = capturedExtraSections!(mockPod, { events: [] });
    expect(withoutResources).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'headlamp.pod-resources' })])
    );

    const withResources = capturedExtraSections!(
      { ...mockPod, spec: { ...mockPod.spec, resources: { requests: { cpu: '500m' } } } },
      { events: [] }
    );
    expect(withResources).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'headlamp.pod-resources' })])
    );

    const withEmptyResources = capturedExtraSections!(
      { ...mockPod, spec: { ...mockPod.spec, resources: {} } },
      { events: [] }
    );
    expect(withEmptyResources).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'headlamp.pod-resources' })])
    );
  });
});

describe('PodLogViewer prettifyLogs persistence', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('passes prettifyLogs: true to getLogs when localStorage has true stored', async () => {
    localStorage.setItem('headlamp.logs.prettifyLogs', JSON.stringify(true));

    vi.resetModules();
    vi.doMock('../globalSearch/useLocalStorageState', () => ({
      useLocalStorageState: (key: string, defaultValue: any) => {
        const stored = localStorage.getItem(key);
        const value = stored !== null ? JSON.parse(stored) : defaultValue;
        return [value, vi.fn()];
      },
    }));

    const { PodLogViewer } = await import('./Details');

    const mockItem = {
      getName: () => 'test-pod',
      spec: {
        containers: [{ name: 'nginx' }],
        initContainers: [],
        ephemeralContainers: [],
      },
      status: { containerStatuses: [] },
      getLogs: vi.fn(() => () => {}),
    };

    await act(async () => {
      render(
        <TestContext routerMap={{}} urlPrefix="">
          <PodLogViewer open item={mockItem as any} onClose={() => {}} />
        </TestContext>
      );
    });

    expect(mockItem.getLogs).toHaveBeenCalled();
    const callWithPrettify = mockItem.getLogs.mock.calls.find(
      (args: any[]) => args[2]?.prettifyLogs === true
    );
    expect(callWithPrettify).toBeDefined();
  });

  it('passes prettifyLogs: false to getLogs when localStorage has no stored value', async () => {
    vi.resetModules();
    vi.doMock('../globalSearch/useLocalStorageState', () => ({
      useLocalStorageState: (key: string, defaultValue: any) => {
        const stored = localStorage.getItem(key);
        const value = stored !== null ? JSON.parse(stored) : defaultValue;
        return [value, vi.fn()];
      },
    }));

    const { PodLogViewer } = await import('./Details');

    const mockItem = {
      getName: () => 'test-pod',
      spec: {
        containers: [{ name: 'nginx' }],
        initContainers: [],
        ephemeralContainers: [],
      },
      status: { containerStatuses: [] },
      getLogs: vi.fn(() => () => {}),
    };

    await act(async () => {
      render(
        <TestContext routerMap={{}} urlPrefix="">
          <PodLogViewer open item={mockItem as any} onClose={() => {}} />
        </TestContext>
      );
    });

    expect(mockItem.getLogs).toHaveBeenCalled();
    const anyWithPrettify = mockItem.getLogs.mock.calls.some(
      (args: any[]) => args[2]?.prettifyLogs === true
    );
    expect(anyWithPrettify).toBe(false);
  });

  it('colorizes before unescaping when both Prettify and Format are enabled', async () => {
    localStorage.setItem('headlamp.logs.prettifyLogs', JSON.stringify(true));

    const write = vi.fn();
    const clear = vi.fn();
    let capturedOnLogs: ((payload: { logs: string[]; hasJsonLogs: boolean }) => void) | undefined;
    let capturedDownloadLogs: string[] = [];

    vi.resetModules();
    vi.doMock('../globalSearch/useLocalStorageState', () => ({
      useLocalStorageState: (key: string, defaultValue: any) => {
        const stored = localStorage.getItem(key);
        const value = stored !== null ? JSON.parse(stored) : defaultValue;
        return [value, vi.fn()];
      },
    }));
    vi.doMock('../common/LogViewer', () => ({
      LogViewer: ({ xtermRef, topActions, logs }: any) => {
        capturedDownloadLogs = logs ?? [];
        if (xtermRef) {
          xtermRef.current = { write, clear };
        }
        return (
          <div data-testid="mock-log-viewer">
            {topActions?.map((action: any, idx: number) => (
              <div key={idx}>{action}</div>
            ))}
          </div>
        );
      },
    }));

    const { PodLogViewer } = await import('./Details');
    const { ANSI_BLUE, ANSI_GREEN, ANSI_RESET } = await import('./jsonHandling');

    const mockItem = {
      getName: () => 'test-pod',
      spec: {
        containers: [{ name: 'nginx' }],
        initContainers: [],
        ephemeralContainers: [],
      },
      status: { containerStatuses: [] },
      getLogs: vi.fn((...args: any[]) => {
        capturedOnLogs = args[1];
        return () => {};
      }),
    };

    const { container } = render(
      <TestContext routerMap={{}} urlPrefix="">
        <PodLogViewer open item={mockItem as any} onClose={() => {}} />
      </TestContext>
    );

    const prettyJson = `${JSON.stringify({ path: 'C:\\Users\\', next: 'ok' }, null, 2)}\n`;
    const plainLine = 'C:\\temp\\new\n';
    await act(async () => {
      capturedOnLogs?.({ logs: [prettyJson, plainLine], hasJsonLogs: true });
    });

    const formatCheckbox = container.querySelector(
      'input[name="formatJsonValues"]'
    ) as HTMLInputElement;
    expect(formatCheckbox).not.toBeNull();

    write.mockClear();
    await act(async () => {
      formatCheckbox.click();
    });

    // Latest getLogs call must request formatJsonValues: false so colorization runs before unescaping
    const lastCallOptions = mockItem.getLogs.mock.calls.at(-1)?.[2];
    expect(lastCallOptions?.prettifyLogs).toBe(true);
    expect(lastCallOptions?.formatJsonValues).toBe(false);

    await act(async () => {
      capturedOnLogs?.({ logs: [prettyJson, plainLine], hasJsonLogs: true });
    });

    const written = write.mock.calls.map(call => call[0]).join('');
    expect(written).toContain(
      `${ANSI_BLUE}"path"${ANSI_RESET}: ${ANSI_GREEN}"C:\\Users\\"${ANSI_RESET}`
    );
    expect(written).toContain(`${ANSI_BLUE}"next"${ANSI_RESET}: ${ANSI_GREEN}"ok"${ANSI_RESET}`);
    expect(written).toContain('C:\\temp\\new\r\n');
    expect(capturedDownloadLogs).toEqual([
      '{\n  "path": "C:\\Users\\",\n  "next": "ok"\n}\n',
      plainLine,
    ]);
  });
});
