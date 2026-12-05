/*
 * Copyright 2026 The Kubernetes Authors.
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

import { createTheme, ThemeProvider } from '@mui/material/styles';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ClusterTerminal, { buildClusterTerminalWSUrl } from './ClusterTerminal';

const mocks = vi.hoisted(() => ({
  terminals: [] as Array<{
    cols: number;
    rows: number;
    dispose: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    loadAddon: ReturnType<typeof vi.fn>;
    onData: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    options: Record<string, unknown>;
    write: ReturnType<typeof vi.fn>;
  }>,
  sockets: [] as MockWebSocket[],
  pluginToken: null as string | null,
  statelessClusters: {} as Record<string, unknown>,
  clusterTerminalEnabled: true,
  terminalEnabled: true,
  capabilityInClusters: false,
  requiresDesktop: false,
  electron: false,
}));

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  binaryType = '';
  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
  });

  constructor(readonly url: string, readonly protocols: string[]) {
    mocks.sockets.push(this);
  }

  send = vi.fn();
}

vi.mock('../../helpers/getAppUrl', () => ({
  getAppUrl: () => 'https://headlamp.example/base/',
}));
vi.mock('../../helpers/getHeadlampAPIHeaders', () => ({
  getHeadlampWebSocketProtocol: () => 'headlamp-backend-token',
}));
vi.mock('../../helpers/isElectron', () => ({
  isElectron: () => mocks.electron,
}));
vi.mock('../../lib/cluster', () => ({
  getCluster: () => 'prod-cluster',
}));
vi.mock('../../lib/auth', () => ({
  getToken: () => mocks.pluginToken,
}));
vi.mock('../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: () => 'stateless-user-id',
}));
vi.mock('react-redux', async importOriginal => {
  const useSelector = (selector: (state: unknown) => unknown) => {
    const capability = {
      'prod-cluster': {
        terminal_enabled: mocks.terminalEnabled,
        terminal_requires_desktop: mocks.requiresDesktop,
      },
    };

    return selector({
      config: {
        statelessClusters: mocks.statelessClusters,
        clusterTerminalEnabled: mocks.clusterTerminalEnabled,
        allClusters: mocks.capabilityInClusters ? null : capability,
        clusters: mocks.capabilityInClusters ? capability : null,
      },
    });
  };
  useSelector.withTypes = () => useSelector;

  return {
    ...(await importOriginal<typeof import('react-redux')>()),
    useSelector,
  };
});
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    dispose = vi.fn();
    focus = vi.fn();
    loadAddon = vi.fn();
    open = vi.fn();
    options: Record<string, unknown>;
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));

    constructor(options: Record<string, unknown>) {
      this.options = options;
      mocks.terminals.push(this);
    }
  },
}));

beforeEach(() => {
  mocks.terminals.length = 0;
  mocks.sockets.length = 0;
  mocks.pluginToken = null;
  mocks.statelessClusters = {};
  mocks.clusterTerminalEnabled = true;
  mocks.terminalEnabled = true;
  mocks.capabilityInClusters = false;
  mocks.requiresDesktop = false;
  mocks.electron = false;
  vi.stubGlobal('WebSocket', MockWebSocket);
});

describe('buildClusterTerminalWSUrl', () => {
  it('builds a wss cluster-scoped terminal URL', () => {
    expect(buildClusterTerminalWSUrl('prod-cluster')).toBe(
      'wss://headlamp.example/base/clusters/prod-cluster/wsTerminal'
    );
  });

  it('keeps a base path and encodes the cluster name', () => {
    expect(buildClusterTerminalWSUrl('prod east')).toBe(
      'wss://headlamp.example/base/clusters/prod%20east/wsTerminal'
    );
  });

  it('keeps slash-containing cluster names aligned with cookie paths', () => {
    expect(buildClusterTerminalWSUrl('team/cluster')).toBe(
      'wss://headlamp.example/base/clusters/team%2Fcluster/wsTerminal'
    );
  });

  it('does not normalize dot-segments in cluster names', () => {
    expect(buildClusterTerminalWSUrl('team/../prod')).toBe(
      'wss://headlamp.example/base/clusters/team%2F..%2Fprod/wsTerminal'
    );
    expect(buildClusterTerminalWSUrl('..')).toBe(
      'wss://headlamp.example/base/clusters/~hl-v1-Li4/wsTerminal'
    );
    expect(buildClusterTerminalWSUrl('%2E')).toBe(
      'wss://headlamp.example/base/clusters/%252E/wsTerminal'
    );
    expect(buildClusterTerminalWSUrl('~hl-Lg')).toBe(
      'wss://headlamp.example/base/clusters/~hl-v1-fmhsLUxn/wsTerminal'
    );
  });

  it('escapes query and fragment delimiters as path data', () => {
    expect(buildClusterTerminalWSUrl('prod?east#1')).toBe(
      'wss://headlamp.example/base/clusters/prod%3Feast%231/wsTerminal'
    );
  });

  it('streams split UTF-8 bytes directly to xterm and keeps the session on theme changes', () => {
    mocks.pluginToken = 'plugin-token';
    const firstTheme = createTheme({ palette: { mode: 'light' } });
    const secondTheme = createTheme({ palette: { mode: 'dark' } });
    let currentTheme = firstTheme;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ThemeProvider theme={currentTheme}>{children}</ThemeProvider>
    );
    const { rerender } = render(<ClusterTerminal />, { wrapper });

    expect(mocks.terminals).toHaveLength(1);
    expect(mocks.terminals[0].options.theme).toBeDefined();
    expect(mocks.terminals[0].options.screenReaderMode).toBe(true);
    expect(mocks.sockets).toHaveLength(1);
    const socket = mocks.sockets[0];
    expect(socket.protocols).toEqual([
      'base64url.headlamp.authorization.k8s.io.stateless-user-id',
      'base64url.headlamp.connection.k8s.io.configured',
      'headlamp-backend-token',
      'base64url.bearer.authorization.k8s.io.cGx1Z2luLXRva2Vu',
    ]);
    const firstByte = new Uint8Array([0, 0xe2]);
    const remainingBytes = new Uint8Array([0, 0x82, 0xac]);

    act(() => {
      socket.onmessage?.({ data: firstByte.buffer });
      socket.onmessage?.({ data: remainingBytes.buffer });
    });
    expect(mocks.terminals[0].write.mock.calls[0][0]).toEqual(Uint8Array.from([0xe2]));
    expect(mocks.terminals[0].write.mock.calls[1][0]).toEqual(Uint8Array.from([0x82, 0xac]));

    currentTheme = secondTheme;
    rerender(<ClusterTerminal />);

    expect(mocks.terminals).toHaveLength(1);
    expect(mocks.sockets).toHaveLength(1);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('does not open terminal sessions for stateless clusters', () => {
    mocks.statelessClusters = { 'prod-cluster': {} };

    render(<ClusterTerminal />, {
      wrapper: ({ children }) => <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>,
    });

    expect(mocks.sockets).toHaveLength(0);
    expect(
      screen.getByText('Cluster terminal is unavailable for this cluster')
    ).toBeInTheDocument();
  });

  it('does not open terminal sessions for remote or inventory clusters', () => {
    mocks.terminalEnabled = false;

    render(<ClusterTerminal />, {
      wrapper: ({ children }) => <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>,
    });

    expect(mocks.sockets).toHaveLength(0);
    expect(
      screen.getByText('Cluster terminal is unavailable for this cluster')
    ).toBeInTheDocument();
  });

  it('uses the configured-cluster capability when allClusters is not populated', () => {
    mocks.capabilityInClusters = true;

    render(<ClusterTerminal />, {
      wrapper: ({ children }) => <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>,
    });

    expect(mocks.sockets).toHaveLength(1);
  });

  it('hides desktop-only local terminals from standalone browsers', () => {
    mocks.requiresDesktop = true;

    render(<ClusterTerminal />, {
      wrapper: ({ children }) => <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>,
    });

    expect(mocks.sockets).toHaveLength(0);
    expect(
      screen.getByText('Cluster terminal is unavailable for this cluster')
    ).toBeInTheDocument();
  });

  it('preserves an error status when the failed socket closes', () => {
    render(<ClusterTerminal />, {
      wrapper: ({ children }) => <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>,
    });
    const socket = mocks.sockets[0];

    act(() => {
      socket.onerror?.();
      socket.onclose?.({ code: 1006, reason: '' });
    });

    expect(screen.getByText(/Cluster Terminal: prod-cluster \(Error\)/)).toBeInTheDocument();
  });

  it('shows the backend reason for abnormal terminal closure', () => {
    render(<ClusterTerminal />, {
      wrapper: ({ children }) => <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>,
    });
    const socket = mocks.sockets[0];

    act(() => {
      socket.onclose?.({ code: 1011, reason: 'terminal pod creation denied' });
    });

    expect(screen.getByRole('alert')).toHaveTextContent('terminal pod creation denied');
    expect(screen.getByText(/Cluster Terminal: prod-cluster \(Error\)/)).toBeInTheDocument();
  });

  it('chunks large input and detaches stale socket callbacks during cleanup', () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>
    );
    const { unmount } = render(<ClusterTerminal />, { wrapper });
    const socket = mocks.sockets[0];
    socket.readyState = MockWebSocket.OPEN;

    const handleData = mocks.terminals[0].onData.mock.calls[0][0] as (data: string) => void;
    handleData('a'.repeat(70_000));

    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(socket.send.mock.calls[0][0]).toHaveLength(64 * 1024);
    expect(socket.send.mock.calls[1][0]).toHaveLength(70_000 - (64 * 1024 - 1) + 1);

    unmount();

    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
  });

  it('refits when the terminal container width changes', () => {
    const disconnect = vi.fn();
    const observe = vi.fn();
    let resize: ResizeObserverCallback | undefined;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }

      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ThemeProvider theme={createTheme()}>{children}</ThemeProvider>
    );
    const { unmount } = render(<ClusterTerminal />, { wrapper });

    expect(observe).toHaveBeenCalled();
    resize?.([], {} as ResizeObserver);

    unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
