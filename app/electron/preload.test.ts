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

const electronMocks = rstest.hoisted(() => ({
  exposeInMainWorld: testRunner.fn(),
  invoke: testRunner.fn(),
  on: testRunner.fn(),
  removeListener: testRunner.fn(),
  send: testRunner.fn(),
}));

rstest.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: electronMocks.exposeInMainWorld,
  },
  ipcRenderer: {
    invoke: electronMocks.invoke,
    on: electronMocks.on,
    removeListener: electronMocks.removeListener,
    send: electronMocks.send,
  },
}));

let desktopApi: any;

beforeAll(async () => {
  const originalElectronDev = process.env.ELECTRON_DEV;
  process.env.ELECTRON_DEV = 'true';
  try {
    await import('./preload');
    desktopApi = electronMocks.exposeInMainWorld.mock.calls[0][1];
  } finally {
    if (originalElectronDev === undefined) {
      delete process.env.ELECTRON_DEV;
    } else {
      process.env.ELECTRON_DEV = originalElectronDev;
    }
  }
});

describe('desktop preload API', () => {
  beforeEach(() => {
    electronMocks.invoke.mockReset();
    electronMocks.on.mockReset();
    electronMocks.removeListener.mockReset();
    electronMocks.send.mockReset();
  });

  it('exposes the host platform', () => {
    expect(desktopApi.platform).toBe(process.platform);
  });

  it('registers an AKS cluster through a dedicated IPC request', async () => {
    electronMocks.invoke.mockResolvedValue({ success: true, message: 'registered' });

    await expect(
      desktopApi.registerCluster(
        'azure',
        {
          subscriptionId: 'subscription',
          resourceGroup: 'resource-group',
          clusterName: 'cluster',
          isAzureRBACEnabled: false,
        },
        '0123456789abcdef0123456789abcdef'
      )
    ).resolves.toEqual({ success: true, message: 'registered' });
    expect(electronMocks.invoke).toHaveBeenCalledWith('register-cluster', {
      provider: 'azure',
      options: {
        subscriptionId: 'subscription',
        resourceGroup: 'resource-group',
        clusterName: 'cluster',
        isAzureRBACEnabled: false,
      },
      capabilitySecret: '0123456789abcdef0123456789abcdef',
    });
  });

  it('requires the renderer to provide the scoped cluster proxy capability', async () => {
    electronMocks.invoke.mockResolvedValue({ success: true });
    const target = {
      cluster: 'cluster-a',
      subscriptionId: '00000000-0000-0000-0000-000000000000',
      resourceGroup: 'valid-rg',
    };

    await expect(
      desktopApi.startClusterProxy(target, '0123456789abcdef0123456789abcdef')
    ).resolves.toEqual({ success: true });
    expect(electronMocks.invoke).toHaveBeenCalledWith('start-cluster-proxy', {
      ...target,
      capabilitySecret: '0123456789abcdef0123456789abcdef',
    });
  });

  it('exposes Electron development mode to a built renderer', () => {
    expect(desktopApi.isDevelopment).toBe(true);
  });

  it('sends messages only on allowed channels', () => {
    desktopApi.send('locale', 'en');
    desktopApi.send('not-allowed', 'ignored');

    expect(electronMocks.send).toHaveBeenCalledOnce();
    expect(electronMocks.send).toHaveBeenCalledWith('locale', 'en');
  });

  it('receives messages only on allowed channels and strips the event', () => {
    const listener = testRunner.fn();
    const unsubscribe = desktopApi.receive('locale', listener);
    const wrappedListener = electronMocks.on.mock.calls[0][1];

    wrappedListener({ sender: 'private' }, 'fr');
    expect(listener).toHaveBeenCalledWith('fr');
    expect(desktopApi.receive('not-allowed', listener)).toBeUndefined();

    unsubscribe();
    expect(electronMocks.removeListener).toHaveBeenCalledWith('locale', wrappedListener);
  });

  it('removes the wrapped listener registered for a channel', () => {
    const listener = testRunner.fn();
    desktopApi.receive('locale', listener);
    const wrappedListener = electronMocks.on.mock.calls[0][1];

    desktopApi.removeListener('locale', listener);

    expect(electronMocks.removeListener).toHaveBeenCalledWith('locale', wrappedListener);
  });

  it('exposes only capability-bound GitHub OAuth requests', async () => {
    electronMocks.invoke.mockResolvedValue({ success: true });
    const capability = 'a'.repeat(64);

    await expect(desktopApi.githubOAuth.start(capability)).resolves.toEqual({ success: true });
    await desktopApi.githubOAuth.refresh(capability, 'ghr_token');

    expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, 'github-oauth-start', capability);
    expect(electronMocks.invoke).toHaveBeenNthCalledWith(2, 'github-oauth-refresh', {
      capability,
      refreshToken: 'ghr_token',
    });
    expect(desktopApi).not.toHaveProperty('startGitHubOAuth');
    expect(desktopApi).not.toHaveProperty('onGitHubOAuthCallback');
    expect(desktopApi).not.toHaveProperty('refreshGitHubOAuth');
    expect(electronMocks.on).not.toHaveBeenCalled();
  });

  it('falls back to removing the provided listener', () => {
    const listener = testRunner.fn();
    desktopApi.receive('locale', listener);

    desktopApi.removeListener('currentMenu', listener);
    desktopApi.removeListener('locale', testRunner.fn());

    expect(electronMocks.removeListener).toHaveBeenNthCalledWith(1, 'currentMenu', listener);
    expect(electronMocks.removeListener).toHaveBeenNthCalledWith(2, 'locale', expect.any(Function));
  });
});
