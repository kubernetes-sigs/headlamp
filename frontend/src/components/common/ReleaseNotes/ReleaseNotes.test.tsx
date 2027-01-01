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

import { act, render, screen, waitFor, within } from '@testing-library/react';
import ReleaseNotes from './ReleaseNotes';

function mockDesktopApi(config: {
  appVersion: string;
  checkForUpdates: boolean;
  releaseRepository?: string;
}) {
  (window as any).desktopApi = {
    receive: (_channel: string, cb: (cfg: typeof config) => void) => cb(config),
    send: vi.fn(),
  };
}

describe('ReleaseNotes', () => {
  afterEach(() => {
    delete (window as any).desktopApi;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  // Regression test for https://github.com/kubernetes-sigs/headlamp/issues/6966:
  // the desktop e2e suite seeds localStorage['disable_update_check'] = 'true'
  // (see app/e2e-tests/tests/releaseNotesTestUtils.ts) specifically so this
  // modal never opens and blocks clicks on the page underneath. If this
  // check regresses, the update flow would run unconditionally again.
  it('does not check for updates when disable_update_check is set', async () => {
    localStorage.setItem('disable_update_check', 'true');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    // Let any microtask/effect that would have kicked off a fetch run.
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not check for updates when checkForUpdates is false', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: false });

    render(<ReleaseNotes />);

    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks for updates when neither is disabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          name: '1.9.9',
          tag_name: 'v1.9.9',
          prerelease: false,
          html_url: 'https://example.com',
          body: 'notes',
        },
      ],
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('prefers the highest stable version over newer prereleases and backports', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          name: '2.0.0-rc.1',
          tag_name: 'v2.0.0-rc.1',
          prerelease: true,
          html_url: 'https://example.com/rc',
          body: '',
        },
        {
          name: '1.9.1',
          tag_name: 'v1.9.1',
          prerelease: false,
          html_url: 'https://example.com/backport',
          body: '',
        },
        {
          name: '1.9.9',
          tag_name: 'v1.9.9',
          prerelease: false,
          html_url: 'https://example.com/stable',
          body: '',
        },
      ],
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.0', checkForUpdates: true });

    render(<ReleaseNotes />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(await screen.findByRole('status')).toHaveTextContent(/update is available/i);
    expect(screen.getByRole('status')).toHaveTextContent(
      'You have 1.9.0. The latest version is 1.9.9.'
    );
    act(() => screen.getByRole('button', { name: /read more/i }).click());
    expect(open).toHaveBeenCalledWith(
      'https://example.com/stable',
      '_blank',
      'noopener,noreferrer'
    );
  });

  it.each([
    { releaseRepository: undefined, repository: 'kinvolk/headlamp' },
    { releaseRepository: 'example/desktop', repository: 'example/desktop' },
  ])(
    'reads updates and release notes from $repository when releaseRepository is $releaseRepository',
    async ({ releaseRepository, repository }) => {
      localStorage.setItem('app_version', '1.0.0');
      const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
        ok: true,
        json: async () =>
          url.endsWith('/releases')
            ? [{ name: 'v2.0.0', tag_name: 'v2.0.0', html_url: 'https://example.com', body: '' }]
            : { body: 'Fixes #1234.' },
      }));
      vi.stubGlobal('fetch', fetchMock);
      mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true, releaseRepository });

      render(<ReleaseNotes />);

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `https://api.github.com/repos/${repository}/releases`,
        `https://api.github.com/repos/${repository}/releases/tags/v1.9.9`,
      ]);
      expect(
        await screen.findByRole('link', { name: '#1234' }, { timeout: 10_000 })
      ).toHaveAttribute(
        'href',
        `https://github.com/${releaseRepository ?? 'kubernetes-sigs/headlamp'}/issues/1234`
      );
    },
    15_000
  );

  // Complements app/e2e-tests/tests/releaseNotes.spec.ts, which only covers
  // the dismissed side end-to-end: mocking the GitHub API from an Electron
  // e2e test doesn't work (a route.fulfill() response to a cross-origin
  // fetch from a file:// page comes back as an opaque, `ok: false` response
  // no matter what headers it carries), so the "storage is wiped, the real
  // modal renders" path is covered here instead, where fetch is trivial to
  // mock directly.
  it('renders the fetched release notes when app_version is stale', async () => {
    localStorage.setItem('app_version', '1.0.0');
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/releases')) {
        return {
          ok: true,
          json: async () => [{ name: 'v1.9.9', html_url: 'https://example.com', body: '' }],
        };
      }
      if (url.endsWith('/releases/tags/v1.9.9')) {
        return {
          ok: true,
          json: async () => ({
            body: '## Test release\n\nSomething worth mentioning changed.<!-- end-release-notes -->',
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    expect(await screen.findByRole('dialog', {}, { timeout: 30_000 })).toBeInTheDocument();
    expect(screen.getByText(/Release Notes/)).toBeInTheDocument();
    expect(screen.getByText(/Something worth mentioning changed/)).toBeInTheDocument();
  }, 40_000);

  // Regression test: releaseDownloadURL (UpdatePopup's "update available"
  // Snackbar) and releaseNotes (the ReleaseNotesModal dialog) can both be set
  // from the same fetch. MUI's default z-index puts Snackbars (1400) above
  // Dialogs (1300), so without suppressing the Snackbar, it would render on
  // top of — and remain mouse-clickable through — a dialog that's supposed
  // to be exclusive.
  it('does not show the update Snackbar while the release notes dialog is open', async () => {
    localStorage.setItem('app_version', '1.0.0');
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/releases')) {
        return {
          ok: true,
          json: async () => [{ name: 'v2.0.0', html_url: 'https://example.com', body: '' }],
        };
      }
      if (url.endsWith('/releases/tags/v1.9.9')) {
        return { ok: true, json: async () => ({ body: '## Test release\n\nSomething new.' }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    expect(await screen.findByRole('dialog', {}, { timeout: 10_000 })).toBeInTheDocument();
    // 'alert' covers the Snackbar's default role; 'status' covers the
    // update-available variant's role="status" override.
    expect(
      screen
        .queryAllByRole('alert', { hidden: true })
        .filter(element => /update is available/i.test(element.textContent ?? ''))
    ).toHaveLength(0);
    expect(
      screen
        .queryAllByRole('status', { hidden: true })
        .filter(element => /update is available/i.test(element.textContent ?? ''))
    ).toHaveLength(0);
  }, 15_000);

  // Regression test: skipUpdateHandler used to call setSkipFetch(false)
  // instead of setSkipFetch(true) — a no-op, since skipFetch already
  // defaults to false. Clicking "Skip" would abort the in-flight fetch via
  // setFetchingRelease(false), which re-triggers the effect (fetchingRelease
  // is in its dependency array), and since skipFetch was never actually set,
  // the guard would immediately let a new fetchRelease() through — silently
  // restarting the exact thing the user just tried to stop.
  it('actually stops the update check when Skip is clicked', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn().mockReturnValue(new Promise(() => {})); // never resolves
      vi.stubGlobal('fetch', fetchMock);
      mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

      render(<ReleaseNotes />);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // fetchingRelease only flips true after 5s, which is when the "Skip"
      // action becomes visible. The extra 300ms lets the Snackbar's Grow
      // transition settle so it doesn't warn about an unflushed update.
      await vi.advanceTimersByTimeAsync(5300);
      const skipButton = screen.getByRole('button', { name: /skip/i });

      act(() => {
        skipButton.click();
      });
      await vi.advanceTimersByTimeAsync(300);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression test: `const controller = new AbortController()` used to be
  // created directly in the component body, so it was re-created every
  // render. By the time a user actually clicks Skip (after the 5s timeout
  // has already triggered a re-render), skipUpdateHandler's `controller`
  // closure pointed at a controller that was never passed to fetch() at
  // all — abort() on it silently did nothing to the real in-flight
  // request's signal.
  it('actually aborts the in-flight fetch when Skip is clicked', async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

      render(<ReleaseNotes />);
      expect(capturedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(5300);
      const skipButton = screen.getByRole('button', { name: /skip/i });

      act(() => {
        skipButton.click();
      });
      await vi.advanceTimersByTimeAsync(300);

      expect(capturedSignal?.aborted).toBe(true);
      // Regression: an aborted fetch used to be treated the same as a real
      // failure, so clicking Skip replaced the progress Snackbar with
      // "Failed to fetch release information" instead of just dismissing it.
      expect(screen.queryByText(/Failed to fetch release information/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mark release notes as seen when their fetch is aborted', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('app_version', '1.0.0');
      let notesSignal: AbortSignal | undefined;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ name: 'v1.9.9', html_url: 'https://example.com', body: '' }],
        })
        .mockImplementationOnce((_url: string, init?: RequestInit) => {
          notesSignal = init?.signal ?? undefined;
          return new Promise((_resolve, reject) => {
            notesSignal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        });
      vi.stubGlobal('fetch', fetchMock);
      mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

      render(<ReleaseNotes />);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(5300);
      act(() => {
        screen.getByRole('button', { name: /skip/i }).click();
      });
      await vi.advanceTimersByTimeAsync(300);

      expect(notesSignal?.aborted).toBe(true);
      expect(localStorage.getItem('app_version')).toBe('1.0.0');
      expect(screen.queryByText(/Failed to fetch release information/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression test: ReleaseNotesModal previously tracked its own open/
  // closed state with no way to tell its parent. Closing the dialog (via
  // the close button, Escape, or backdrop) only flipped that internal
  // state, so ReleaseNotes.tsx's `releaseNotes` stayed truthy forever and
  // the update-available Snackbar (suppressed while the dialog is open)
  // never came back for the rest of the session.
  it('lets the update Snackbar show again after the dialog is closed', async () => {
    localStorage.setItem('app_version', '1.0.0');
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/releases')) {
        return {
          ok: true,
          json: async () => [{ name: 'v2.0.0', html_url: 'https://example.com', body: '' }],
        };
      }
      if (url.endsWith('/releases/tags/v1.9.9')) {
        return { ok: true, json: async () => ({ body: '## Test release\n\nSomething new.' }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    const dialog = await screen.findByRole('dialog', {}, { timeout: 10_000 });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    const closeButton = within(dialog).getByRole('button', { name: /close/i });
    await act(async () => {
      closeButton.click();
    });

    expect(await screen.findByRole('status')).toBeInTheDocument();
  }, 15_000);

  it('falls back to checking for updates when disable_update_check has invalid JSON', async () => {
    localStorage.setItem('disable_update_check', 'not-valid-json');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ name: 'v1.9.9', html_url: 'https://example.com', body: 'notes' }],
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to read disable_update_check from localStorage:',
      expect.any(SyntaxError)
    );
  });

  it('checks for updates when reading disable_update_check or app_version from localStorage throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('Access is denied for this document.', 'SecurityError');
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ name: 'v1.9.9', html_url: 'https://example.com', body: 'notes' }],
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to read app_version from localStorage:',
        expect.any(DOMException)
      )
    );
    expect(screen.queryByText(/Failed to fetch release information/)).not.toBeInTheDocument();
  });

  it('still displays fetched release notes when localStorage.setItem throws', async () => {
    localStorage.setItem('app_version', '1.0.0');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/releases')) {
        return {
          ok: true,
          json: async () => [{ name: 'v1.9.9', html_url: 'https://example.com', body: '' }],
        };
      }
      if (url.endsWith('/releases/tags/v1.9.9')) {
        return {
          ok: true,
          json: async () => ({
            body: '## Test release\n\nStill shows despite storage failure.',
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    mockDesktopApi({ appVersion: '1.9.9', checkForUpdates: true });

    render(<ReleaseNotes />);

    const dialog = await screen.findByRole('dialog', {}, { timeout: 10_000 });
    expect(within(dialog).getByText(/Release Notes \(1\.9\.9\)/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Still shows despite storage failure/)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch release information/)).not.toBeInTheDocument();
    expect(warnSpy).toHaveBeenCalled();
  }, 15_000);
});
