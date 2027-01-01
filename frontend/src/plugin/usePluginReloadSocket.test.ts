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

import { renderHook } from '@testing-library/react';
import { usePluginReloadSocket } from './usePluginReloadSocket';

const { mockIsDevMode, mockIsElectron } = vi.hoisted(() => ({
  mockIsDevMode: vi.fn(),
  mockIsElectron: vi.fn(),
}));

vi.mock('../helpers/isDevMode', () => ({ isDevMode: mockIsDevMode }));
vi.mock('../helpers/isElectron', () => ({ isElectron: mockIsElectron }));
vi.mock('../helpers/getAppUrl', () => ({ getAppUrl: () => 'http://localhost:4466/base/' }));

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  close = vi.fn(() => this.onclose?.());

  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
}

const reload = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  reload.mockClear();
  mockIsDevMode.mockReturnValue(true);
  mockIsElectron.mockReturnValue(false);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('location', { ...window.location, reload });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('usePluginReloadSocket', () => {
  it.each([
    ['dev mode', true, false],
    ['the app', false, true],
  ])('reloads the page when the backend asks for it in %s', (_, dev, electron) => {
    mockIsDevMode.mockReturnValue(dev);
    mockIsElectron.mockReturnValue(electron);
    renderHook(() => usePluginReloadSocket());

    expect(FakeSocket.all.map(socket => socket.url)).toEqual([
      'ws://localhost:4466/base/wsPluginReload',
    ]);

    FakeSocket.all[0].onmessage?.({ data: 'something else' });
    expect(reload).not.toHaveBeenCalled();

    FakeSocket.all[0].onmessage?.({ data: 'reload' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not connect outside the app and dev mode', () => {
    mockIsDevMode.mockReturnValue(false);
    renderHook(() => usePluginReloadSocket());

    expect(FakeSocket.all).toHaveLength(0);
  });

  it('reconnects after losing the connection, waiting longer each time', () => {
    renderHook(() => usePluginReloadSocket());

    FakeSocket.all[0].onclose?.();
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(2);

    FakeSocket.all[1].onclose?.();
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it.each([
    ['reloads when plugins changed while it was disconnected', '3', 1],
    ['does not reload when nothing changed', '2', 0],
    ['does not reload when the backend restarted', '0', 0],
  ])('after reconnecting, %s', (_, version, reloads) => {
    renderHook(() => usePluginReloadSocket());
    FakeSocket.all[0].onmessage?.({ data: '2' });
    expect(reload).not.toHaveBeenCalled();

    FakeSocket.all[0].onclose?.();
    vi.advanceTimersByTime(1000);
    FakeSocket.all[1].onmessage?.({ data: version });
    expect(reload).toHaveBeenCalledTimes(reloads);
  });

  it('closes the connection and stops reconnecting on unmount', () => {
    const { unmount } = renderHook(() => usePluginReloadSocket());
    unmount();

    expect(FakeSocket.all[0].close).toHaveBeenCalled();
    vi.advanceTimersByTime(60000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});
