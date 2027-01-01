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

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Base64 } from 'js-base64';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import Event from '../../lib/k8s/event';
import Secret from '../../lib/k8s/secret';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import SecretDetails from './Details';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

/** Updates queued by Save. The app runs them after the delay in which they can be cancelled. */
const queuedSaves = vi.hoisted(() => [] as Array<() => Promise<unknown>>);
/** Cancels the last queued save: it is not run, and what the app does on cancelling runs. */
const cancel = vi.hoisted(() => ({ last: () => {} }));

vi.mock('../../redux/clusterActionSlice', async importOriginal => ({
  ...(await importOriginal<typeof import('../../redux/clusterActionSlice')>()),
  clusterAction: (callback: () => Promise<unknown>, options: { onCancelled: () => void }) => {
    queuedSaves.push(callback);
    cancel.last = () => {
      const index = queuedSaves.indexOf(callback);
      if (index >= 0) {
        queuedSaves.splice(index, 1);
      }
      options.onCancelled();
    };
    return { type: 'test/save' };
  },
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });
let queryClient: QueryClient;
const update = vi.fn();
let secret: Secret;

function makeSecret(
  resourceVersion: string,
  values: Record<string, string>,
  uid: string = 'first-uid',
  cluster: string = 'first-cluster'
) {
  const data = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, Base64.encode(value)])
  );
  return new Secret(
    {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: {
        name: uid,
        namespace: 'default',
        uid,
        resourceVersion,
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      data,
    },
    cluster
  );
}

function page() {
  return (
    <QueryClientProvider client={queryClient}>
      <TestContext>
        <ThemeProvider theme={theme}>
          <SecretDetails name="demo" namespace="default" />
        </ThemeProvider>
      </TestContext>
    </QueryClientProvider>
  );
}

async function renderPage() {
  const view = render(page());
  await act(async () => {});
  return {
    /** Delivers a new version of the Secret, as the watch does. */
    async show(next: Secret) {
      secret = next;
      view.rerender(page());
      await act(async () => {});
    },
  };
}

function field(key: string) {
  const selector = `[aria-labelledby="${key}"] :is(input, textarea:not([aria-hidden]))`;
  return document.querySelector<HTMLInputElement>(selector)!;
}

function reveal(row: number) {
  fireEvent.click(screen.getAllByRole('button', { name: 'toggle field visibility' })[row]);
}

function type(key: string, value: string) {
  fireEvent.change(field(key), { target: { value } });
}

function clickSave() {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}

async function runQueuedSave() {
  await act(async () => {
    await queuedSaves.shift()!().catch(() => {});
  });
}

function sentSecret() {
  const sent = update.mock.lastCall![0];
  return {
    resourceVersion: sent.metadata.resourceVersion,
    data: Object.fromEntries(
      Object.entries(sent.data as Record<string, string>).map(([key, value]) => [
        key,
        Base64.decode(value),
      ])
    ),
  };
}

describe('editing a Secret on its details page', () => {
  beforeEach(() => {
    queuedSaves.length = 0;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    update.mockReset().mockResolvedValue({});
    secret = makeSecret('1', { password: 'old-pass', token: 'token-v1' });
    vi.spyOn(Secret, 'useGet').mockImplementation((() => [secret, null]) as any);
    vi.spyOn(Secret.prototype, 'update').mockImplementation(update);
    vi.spyOn(Event, 'objectEvents').mockResolvedValue([]);
    // The edit and delete buttons ask the API server what the user may do.
    vi.spyOn(Secret.prototype, 'getAuthorization').mockResolvedValue({
      status: { allowed: false },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps an unsaved edit when the Secret is updated', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');

    await view.show(makeSecret('2', { password: 'old-pass', token: 'token-v2' }));

    expect(field('password').value).toBe('new-pass');
  });

  it('saves the edit on top of the latest values', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    await view.show(makeSecret('2', { password: 'old-pass', token: 'token-v2' }));

    clickSave();
    await runQueuedSave();

    expect(sentSecret()).toEqual({
      resourceVersion: '2',
      data: { password: 'new-pass', token: 'token-v2' },
    });
  });

  it('keeps the edit while the save is queued and after it fails', async () => {
    update.mockRejectedValue(new Error('conflict'));
    await renderPage();
    reveal(0);
    type('password', 'new-pass');

    clickSave();
    expect(field('password').value).toBe('new-pass');
    await runQueuedSave();

    expect(field('password').value).toBe('new-pass');
  });

  it('follows the Secret again once the edit is saved', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    await runQueuedSave();

    await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));

    expect(field('password').value).toBe('changed-elsewhere');
  });

  it('keeps a value typed after Save was clicked', async () => {
    await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    type('password', 'newer-pass');

    await runQueuedSave();

    expect(field('password').value).toBe('newer-pass');
  });

  it('does not save a value that was typed back to what the Secret holds', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    type('password', 'old-pass');

    await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));
    clickSave();
    await runQueuedSave();

    expect(sentSecret().data.password).toBe('changed-elsewhere');
  });

  it('does not carry an edit over to another Secret', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');

    await view.show(makeSecret('1', { password: 'other-pass' }, 'second-uid'));
    clickSave();
    await runQueuedSave();

    expect(sentSecret().data).toEqual({ password: 'other-pass' });
  });

  it('does not carry an edit over to a Secret with the same UID in another cluster', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');

    await view.show(makeSecret('1', { password: 'other-pass' }, 'first-uid', 'second-cluster'));
    clickSave();
    await runQueuedSave();

    expect(sentSecret().data).toEqual({ password: 'other-pass' });
  });

  it('warns before overwriting a key that changed while it was edited', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');

    await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Changed elsewhere while you were editing: password.'
    );
    expect(field('password').value).toBe('new-pass');

    // Taking the new value resolves it.
    type('password', 'changed-elsewhere');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not warn when only other keys change, or when its own save arrives', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    await view.show(makeSecret('2', { password: 'old-pass', token: 'token-v2' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    clickSave();
    type('password', 'newer-pass');
    await runQueuedSave();
    await view.show(makeSecret('3', { password: 'new-pass', token: 'token-v2' }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(field('password').value).toBe('newer-pass');
  });

  it('does not reveal a different key when keys are added', async () => {
    const view = await renderPage();
    reveal(0);

    await view.show(
      makeSecret('2', { added: 'added-value', password: 'old-pass', token: 'token-v1' })
    );

    // "added" now sits in the row that was revealed.
    expect(field('added').value).toBe('••••••••');
  });

  it('keeps going back to the old value while a save is queued', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    type('password', 'old-pass');

    await runQueuedSave();
    await view.show(makeSecret('2', { password: 'new-pass', token: 'token-v1' }));

    expect(field('password').value).toBe('old-pass');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    clickSave();
    await runQueuedSave();
    expect(sentSecret().data.password).toBe('old-pass');
  });

  it.each(['cancelled', 'failed'])(
    'follows the Secret again after going back and the save is %s',
    async outcome => {
      update.mockRejectedValue(new Error('conflict'));
      const view = await renderPage();
      reveal(0);
      type('password', 'new-pass');
      clickSave();
      type('password', 'old-pass');

      if (outcome === 'cancelled') {
        act(() => cancel.last());
      } else {
        await runQueuedSave();
      }
      await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));

      expect(field('password').value).toBe('changed-elsewhere');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }
  );

  it.each(['cancelled', 'failed'])(
    'keeps typing the old value over a change made elsewhere when the save is %s',
    async outcome => {
      update.mockRejectedValue(new Error('conflict'));
      const view = await renderPage();
      reveal(0);
      type('password', 'new-pass');
      await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));
      type('password', 'old-pass');
      clickSave();

      if (outcome === 'cancelled') {
        act(() => cancel.last());
      } else {
        await runQueuedSave();
      }

      expect(field('password').value).toBe('old-pass');
      expect(screen.getByRole('alert')).toHaveTextContent('password');
    }
  );

  it('keeps going back to the first of two saves while the second is queued', async () => {
    let respond = () => {};
    update.mockImplementationOnce(() => new Promise<void>(resolve => (respond = resolve)));
    const view = await renderPage();
    reveal(0);
    type('password', 'first-pass');
    clickSave();
    let firstSave!: Promise<unknown>;
    act(() => {
      firstSave = queuedSaves.shift()!();
    });
    // The watch reports the first save before its request returns.
    await view.show(makeSecret('2', { password: 'first-pass', token: 'token-v1' }));
    type('password', 'second-pass');
    clickSave();
    type('password', 'first-pass');

    await act(async () => {
      respond();
      await firstSave;
    });
    expect(field('password').value).toBe('first-pass');

    await runQueuedSave();
    await view.show(makeSecret('3', { password: 'second-pass', token: 'token-v1' }));
    expect(field('password').value).toBe('first-pass');
    clickSave();
    await runQueuedSave();
    expect(sentSecret().data.password).toBe('first-pass');
  });

  /** Sends the next queued save, and leaves it unanswered until respond() is called. */
  function sendQueuedSave() {
    let answer = () => {};
    update.mockImplementationOnce(() => new Promise<void>(resolve => (answer = resolve)));
    let sent!: Promise<unknown>;
    act(() => {
      sent = queuedSaves.shift()!();
    });
    return async () => {
      await act(async () => {
        answer();
        await sent;
      });
    };
  }

  it('drops a value typed back when the save that would replace it is cancelled', async () => {
    const view = await renderPage();
    reveal(0);
    reveal(1);
    type('password', 'new-pass');
    clickSave();
    type('token', 'token-edited');
    clickSave();
    type('token', 'token-v1');

    // The first save is still queued.
    act(() => cancel.last());
    await view.show(makeSecret('2', { password: 'old-pass', token: 'changed-elsewhere' }));

    expect(field('token').value).toBe('changed-elsewhere');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps what a later save saved when an earlier one is answered last', async () => {
    const view = await renderPage();
    reveal(0);
    reveal(1);
    type('password', 'new-pass');
    clickSave();
    const respond = sendQueuedSave();
    await view.show(makeSecret('2', { password: 'new-pass', token: 'token-v1' }));
    type('token', 'token-v2');
    clickSave();
    await runQueuedSave();

    await respond();

    expect(field('token').value).toBe('token-v2');
    expect(field('password').value).toBe('new-pass');
  });

  it('does not warn when its own save arrives before the response', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    type('password', 'newer-pass');
    const respond = sendQueuedSave();

    await view.show(makeSecret('2', { password: 'new-pass', token: 'token-v1' }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await respond();
    expect(field('password').value).toBe('newer-pass');
  });

  it('does not let a save settle a new draft that holds the value it saved', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    const respond = sendQueuedSave();
    await view.show(makeSecret('2', { password: 'new-pass', token: 'token-v1' }));

    // The draft is dropped by typing back to what the Secret holds. Another change arrives, and
    // a new draft is started, with the value the save is about to answer for.
    type('password', 'other');
    type('password', 'new-pass');
    await view.show(makeSecret('3', { password: 'changed-elsewhere', token: 'token-v1' }));
    type('password', 'new-pass');

    await respond();

    expect(field('password').value).toBe('new-pass');
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('drops a draft that matches the Secret after a delayed save response', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    const respond = sendQueuedSave();

    // The watch reports the save, then another change, before the response.
    await view.show(makeSecret('2', { password: 'new-pass', token: 'token-v1' }));
    await view.show(makeSecret('3', { password: 'changed-elsewhere', token: 'token-v1' }));
    type('password', 'changed-elsewhere');

    await respond();

    expect(field('password').value).toBe('changed-elsewhere');
    await view.show(makeSecret('4', { password: 'later-elsewhere', token: 'token-v1' }));
    expect(field('password').value).toBe('later-elsewhere');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('follows a later Secret update when the saved draft was left unchanged', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();
    const respond = sendQueuedSave();

    // The watch reports the save, then another change, before the response.
    // The user does not type again, so the draft still holds the saved value.
    await view.show(makeSecret('2', { password: 'new-pass', token: 'token-v1' }));
    await view.show(makeSecret('3', { password: 'changed-elsewhere', token: 'token-v1' }));

    await respond();

    expect(field('password').value).toBe('changed-elsewhere');
    await view.show(makeSecret('4', { password: 'later-elsewhere', token: 'token-v1' }));
    expect(field('password').value).toBe('later-elsewhere');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    clickSave();
    await runQueuedSave();
    expect(sentSecret().data.password).toBe('later-elsewhere');
  });

  it('shows the saved value until the Secret is updated', async () => {
    const view = await renderPage();
    reveal(0);
    type('password', 'new-pass');
    clickSave();

    await runQueuedSave();

    expect(field('password').value).toBe('new-pass');
    await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));
    expect(field('password').value).toBe('changed-elsewhere');
  });

  it.each(['constructor', 'toString'])('treats a key named %s like any other', async key => {
    secret = makeSecret('1', { [key]: 'old-value', other: 'other-v1' });
    await renderPage();
    reveal(0);
    reveal(1);
    type('other', 'other-v2');
    clickSave();
    type(key, 'new-value');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await runQueuedSave();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(field(key).value).toBe('new-value');
  });

  describe.each(['constructor', 'prototype', '__proto__'])('with a key named %s', key => {
    it.each(['cancelled', 'failed'])('keeps its draft when a save is %s', async outcome => {
      update.mockRejectedValue(new Error('conflict'));
      secret = makeSecret('1', { [key]: 'old-value' });
      await renderPage();
      reveal(0);
      type(key, 'new-value');
      clickSave();

      if (outcome === 'cancelled') {
        act(() => cancel.last());
      } else {
        await runQueuedSave();
      }

      expect(field(key).value).toBe('new-value');
      // A cancelled save must not be what runs when the user saves again.
      type(key, 'retried-value');
      clickSave();
      update.mockResolvedValue({});
      await runQueuedSave();
      expect(Object.entries(sentSecret().data)).toEqual([[key, 'retried-value']]);
    });
  });

  it.each(['fails', 'is cancelled', 'is older'])(
    'keeps a newer draft when two saves finish in one render and one %s',
    async outcome => {
      let succeed = () => {};
      let fail = () => {};
      const respondTo = () =>
        update.mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              succeed = resolve;
              fail = () => reject(new Error('conflict'));
            })
        );
      const send = () => {
        let sent!: Promise<unknown>;
        act(() => {
          sent = queuedSaves.shift()!().catch(() => {});
        });
        return sent;
      };
      const view = await renderPage();
      reveal(0);
      type('password', 'new-pass');
      clickSave();
      respondTo();
      const first = send();
      const succeedFirst = succeed;
      type('password', 'second-pass');
      clickSave();
      // Back to what the Secret held before either save.
      type('password', 'old-pass');

      if (outcome === 'is cancelled') {
        await act(async () => {
          succeedFirst();
          await first;
          cancel.last();
        });
      } else {
        respondTo();
        const second = send();
        await act(async () => {
          if (outcome === 'fails') {
            succeedFirst();
            await first;
            fail();
            await second;
          } else {
            succeed();
            await second;
            succeedFirst();
            await first;
          }
        });
      }

      expect(field('password').value).toBe('old-pass');
      await view.show(makeSecret('2', { password: 'changed-elsewhere', token: 'token-v1' }));
      expect(field('password').value).toBe('old-pass');
    }
  );
});
