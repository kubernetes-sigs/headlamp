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

import { act, fireEvent, render, screen } from '@testing-library/react';
import { Base64 } from 'js-base64';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Secret, { KubeSecret } from '../../lib/k8s/secret';
import { TestContext } from '../../test';
import { DetailsViewSection } from '../DetailsViewSection/detailsViewSectionSlice';
import SecretDetails from './Details';

interface MockDetailsGridProps {
  extraSections?: (item: Secret) => Array<DetailsViewSection | React.ReactNode>;
}

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn<(props: MockDetailsGridProps) => void>(),
}));

vi.mock('../../redux/clusterActionSlice', async () => {
  const actual = await vi.importActual<typeof import('../../redux/clusterActionSlice')>(
    '../../redux/clusterActionSlice'
  );
  return {
    ...actual,
    clusterAction: (
      callback: () => Promise<unknown>,
      options: { onSuccess?: () => void; onError?: (err: unknown) => void } = {}
    ) => {
      return async () => {
        try {
          await Promise.resolve(callback());
          options.onSuccess?.();
        } catch (err) {
          options.onError?.(err);
        }
      };
    },
  };
});

vi.mock('../common/SectionBox', () => ({
  SectionBox: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../common/SimpleTable', () => ({
  NameValueTable: ({ rows }: { rows: Array<{ name: string; value: React.ReactNode }> }) => (
    <div>
      {rows.map(row => (
        <div key={row.name}>
          <span>{row.name}</span>
          {row.value}
        </div>
      ))}
    </div>
  ),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: MockDetailsGridProps) => {
    mockDetailsGrid(props);
    return null;
  },
  SecretField: ({
    value,
    nameID,
    onChange,
  }: {
    value: string;
    nameID: string;
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  }) => <input aria-label={nameID} value={value ? Base64.decode(value) : ''} onChange={onChange} />,
}));

function makeSecret(
  data: Record<string, string>,
  update: (updated: KubeSecret) => Promise<unknown> = vi
    .fn<(updated: KubeSecret) => Promise<unknown>>()
    .mockResolvedValue({}),
  resourceVersion?: string,
  identity?: { name?: string; namespace?: string; cluster?: string; uid?: string }
) {
  const name = identity?.name ?? 'my-secret';
  const namespace = identity?.namespace ?? 'default';
  const metadata = {
    name,
    namespace,
    ...(resourceVersion ? { resourceVersion } : {}),
    ...(identity?.uid ? { uid: identity.uid } : {}),
  };

  return {
    ...(identity?.cluster ? { cluster: identity.cluster } : {}),
    metadata,
    type: 'Opaque',
    data,
    jsonData: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata,
      type: 'Opaque',
      data,
    },
    update,
  } as unknown as Secret;
}

function SectionHost({ item }: { item: Secret }) {
  const props = mockDetailsGrid.mock.calls[mockDetailsGrid.mock.calls.length - 1][0];
  const sections = props.extraSections?.(item) ?? [];
  const first = sections[0];
  const Section =
    first && typeof first === 'object' && 'section' in first
      ? (first as DetailsViewSection).section
      : first;

  if (React.isValidElement(Section)) {
    return Section;
  }

  if (typeof Section === 'function') {
    const SectionComponent = Section as React.ComponentType<{ resource: Secret }>;
    return <SectionComponent resource={item} />;
  }

  return null;
}

function renderSecretSection(item: Secret) {
  render(
    <TestContext routerMap={{ namespace: 'default', name: 'my-secret' }}>
      <SecretDetails />
    </TestContext>
  );

  return render(
    <TestContext>
      <SectionHost item={item} />
    </TestContext>
  );
}

describe('SecretDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('keeps edited value visible after save resolves even while watch/cache still has stale data', async () => {
    let resolveUpdate!: () => void;
    const update = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolveUpdate = resolve;
        })
    );

    const initialSecret = makeSecret({ apiKey: Base64.encode('old-value') }, update);
    const view = renderSecretSection(initialSecret);

    const input = screen.getByLabelText('apiKey') as HTMLInputElement;
    expect(input.value).toBe('old-value');

    fireEvent.change(input, { target: { value: 'new-value' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('new-value');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(1);

    // Re-render with stale item.data while update is still in-flight
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('old-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('new-value');

    // Resolve the API update, then re-render with still-stale cached data before watch catches up
    await act(async () => {
      resolveUpdate();
      await Promise.resolve();
    });

    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('old-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('new-value');

    // Watch eventually delivers the updated Secret
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('new-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('new-value');
  });

  it('preserves user edits when the update fails and allows saving again', async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const update = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectFirst = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveSecond = resolve;
          })
      );

    const initialSecret = makeSecret({ apiKey: Base64.encode('old-value') }, update);
    const view = renderSecretSection(initialSecret);

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'edited-value' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await act(async () => {
      rejectFirst(new Error('update failed'));
      await Promise.resolve();
    });

    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('old-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('edited-value');

    // Retry saving the preserved edits
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });

    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('old-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('edited-value');
  });

  it('preserves newer edits made while a previous save is pending and allows saving the newer value', async () => {
    const resolvers: Array<() => void> = [];
    const update = vi.fn<(updated: KubeSecret) => Promise<void>>(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        })
    );

    const initialSecret = makeSecret({ apiKey: Base64.encode('old-value') }, update);
    const view = renderSecretSection(initialSecret);

    // Edit to value A and start save #1
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(1);

    // Edit to value B before save #1 resolves
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Resolve save #1 (for value A): value B must remain visible and still marked dirty
    await act(async () => {
      resolvers[0]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Watch delivers value A from save #1: value B must still be preserved because it is unsaved
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Save #2 for value B succeeds
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][0].data.apiKey).toBe(Base64.encode('value-B'));

    await act(async () => {
      resolvers[1]();
      await Promise.resolve();
    });

    // Even before watch delivers value B, value B remains displayed
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Watch delivers value B
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');
  });

  it('handles out-of-order save completions (save B resolves before save A) without reverting to A', async () => {
    const resolvers: Array<() => void> = [];
    const update = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    // Edit to A and start save A (deferred)
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(1);

    // Edit to B and start save B before watch delivers A (deferred)
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(2);

    // Resolve save B first
    await act(async () => {
      resolvers[1]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Delayed watch update for A arrives: editor must still display B
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Older save A callback resolves afterward: must not overwrite B
    await act(async () => {
      resolvers[0]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Watch update for B arrives: B remains displayed and editor is clean
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Subsequent external update when clean syncs normally
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-C') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-C');
  });

  it('handles in-order concurrent save completions (save A resolves before save B) without losing B', async () => {
    const resolvers: Array<() => void> = [];
    const update = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Save A succeeds before save B
    await act(async () => {
      resolvers[0]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Watch A arrives while save B is pending
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Save B succeeds
    await act(async () => {
      resolvers[1]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Watch B arrives
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');
  });

  it('preserves unsaved edits during external updates and syncs external updates when clean', () => {
    const initialSecret = makeSecret({ apiKey: Base64.encode('old-value') });
    const view = renderSecretSection(initialSecret);

    // External update when clean updates displayed value
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-v1') })} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-v1');

    // User makes unsaved edit
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'unsaved-edit' } });

    // External update while dirty must not overwrite user's unsaved edit
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-v2') })} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('unsaved-edit');
  });

  it('keeps B and stays clean when delayed watch A arrives after B watch confirmation, then syncs external C', async () => {
    const resolvers: Array<() => void> = [];
    const update = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    // 1. Start Save A with a deferred API promise
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(1);

    // 2. Edit the Secret and start Save B with another deferred API promise
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(2);

    // 3. Resolve Save B successfully
    await act(async () => {
      resolvers[1]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 4. Deliver the watch update containing B
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 5. Deliver the delayed watch update containing A
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );

    // 6. Verify the editor still displays B
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 7. Deliver a genuine external update C (also verifies editor was not incorrectly marked dirty)
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-C') }, update)} />
      </TestContext>
    );

    // 8. Verify C syncs into the editor correctly
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-C');
  });

  it('preserves B and dirty state when Save A succeeds, Save B fails, and delayed watch A arrives', async () => {
    let resolveA!: () => void;
    let rejectB!: (err: Error) => void;
    const update = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveA = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectB = reject;
          })
      );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await act(async () => {
      resolveA();
      await Promise.resolve();
    });

    await act(async () => {
      rejectB(new Error('save B failed'));
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Delayed watch A arrives: B must remain displayed and editor must remain dirty
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // External update C must not overwrite unsaved B because editor is still dirty
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-C') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');
  });

  it('handles two saves containing identical data and syncs subsequent external updates', async () => {
    const resolvers: Array<() => void> = [];
    const update = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'same-value' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers[1]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('same-value');

    await act(async () => {
      resolvers[0]();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('same-value');

    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('same-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('same-value');

    // Editor is clean, so genuine external update syncs
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-next') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-next');
  });

  it('ignores older save failure after a newer save completes and stays clean after watch confirmation', async () => {
    let rejectA!: (err: Error) => void;
    let resolveB!: () => void;
    const update = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectA = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveB = resolve;
          })
      );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await act(async () => {
      resolveB();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Older save A fails after save B succeeded
    await act(async () => {
      rejectA(new Error('older save failed'));
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Watch B arrives and confirms B
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Genuine external update C syncs because editor is clean
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('external-C') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-C');
  });

  it('preserves component identity, edits, and synchronization state across parent and watch rerenders', async () => {
    let resolveUpdate!: () => void;
    const update = vi.fn<(updated: KubeSecret) => Promise<void>>(
      () =>
        new Promise<void>(resolve => {
          resolveUpdate = resolve;
        })
    );

    const initialSecret = makeSecret({ apiKey: Base64.encode('old-value') }, update);
    const view = renderSecretSection(initialSecret);

    const props = mockDetailsGrid.mock.calls[mockDetailsGrid.mock.calls.length - 1][0];
    const sectionA = (props.extraSections?.(initialSecret)[0] as DetailsViewSection).section;
    const sectionB = (
      props.extraSections?.(
        makeSecret({ apiKey: Base64.encode('other-value') }, update)
      )[0] as DetailsViewSection
    ).section;
    expect(sectionA).toBe(sectionB);

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'edited-value' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Re-evaluate section via SectionHost with stale item data while pending
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('old-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('edited-value');

    await act(async () => {
      resolveUpdate();
      await Promise.resolve();
    });

    // Stale watch event after save must still not overwrite because synchronization refs survived rerenders
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('old-value') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('edited-value');
  });

  it('preserves user edit back to the old baseline while a save is pending and watch delivers the pending payload', async () => {
    let resolveA!: () => void;
    const update = vi.fn<(updated: KubeSecret) => Promise<void>>(
      () =>
        new Promise<void>(resolve => {
          resolveA = resolve;
        })
    );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old') }, update));

    // Edit to A and submit save A
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(update).toHaveBeenCalledTimes(1);

    // Before A completes, edit back to the previous baseline 'old'
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'old' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('old');

    // Watch delivers A before save A's onSuccess runs
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('old');

    // Complete save A: user's newer 'old' edit must remain intact
    await act(async () => {
      resolveA();
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('old');
  });

  it('preserves user edit back to the old baseline when the pending save fails', async () => {
    let rejectA!: (err: Error) => void;
    const update = vi.fn<(updated: KubeSecret) => Promise<void>>(
      () =>
        new Promise<void>((_, reject) => {
          rejectA = reject;
        })
    );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old') }, update));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'old' } });

    // Watch delivers A while save A is still pending
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('old');

    await act(async () => {
      rejectA(new Error('save A failed'));
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('old');
  });

  it('accepts legitimate external update back to A after save A is superseded by B and fails', async () => {
    let rejectA!: (err: Error) => void;
    let resolveB!: () => void;
    const update = vi
      .fn<(updated: KubeSecret) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectA = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveB = resolve;
          })
      );

    const view = renderSecretSection(makeSecret({ apiKey: Base64.encode('old-value') }, update));

    // 1. Submit save A
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // 2. Submit save B before A completes
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // 3. B succeeds, 4. A fails
    await act(async () => {
      resolveB();
      await Promise.resolve();
    });
    await act(async () => {
      rejectA(new Error('save A failed'));
      await Promise.resolve();
    });

    // Confirm B via watch so editor is clean
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 5. External update changes the Secret back to value-A
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update)} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-A');
  });

  it('accepts legitimate external rollback to A with opaque non-numeric resourceVersion values', async () => {
    const resolvers: Array<() => void> = [];
    const update = vi.fn<(updated: KubeSecret) => Promise<void>>(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(
      makeSecret({ apiKey: Base64.encode('old-value') }, update, 'opaque-rv-a0')
    );

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Both A and B succeed on the server
    await act(async () => {
      resolvers[0]();
      resolvers[1]();
      await Promise.resolve();
    });

    // Watch confirms B with an opaque non-numeric resourceVersion
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('value-B') }, update, 'opaque-rv-b2')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // External controller rolls Secret back to value-A with another opaque resourceVersion
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('value-A') }, update, 'opaque-rv-01')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-A');
  });

  it('resets editor state when switching to a different Secret so unsaved edits from A cannot be saved to B', async () => {
    const updateA = vi.fn<(updated: KubeSecret) => Promise<unknown>>().mockResolvedValue({});
    const updateB = vi.fn<(updated: KubeSecret) => Promise<unknown>>().mockResolvedValue({});

    const secretA = makeSecret({ apiKey: Base64.encode('secret-a-val') }, updateA, 'rv-a1', {
      cluster: 'cluster-a',
      namespace: 'ns-a',
      name: 'secret-a',
    });
    const view = renderSecretSection(secretA);

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'unsaved-from-a' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('unsaved-from-a');

    // Switch to Secret B (different namespace/name)
    const secretB = makeSecret({ apiKey: Base64.encode('secret-b-val') }, updateB, 'rv-b1', {
      cluster: 'cluster-a',
      namespace: 'ns-b',
      name: 'secret-b',
    });
    view.rerender(
      <TestContext>
        <SectionHost item={secretB} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('secret-b-val');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await Promise.resolve();
    });
    expect(updateA).not.toHaveBeenCalled();
    expect(updateB).toHaveBeenCalledTimes(1);
    expect(updateB.mock.calls[0][0].data.apiKey).toBe(Base64.encode('secret-b-val'));

    // Also verify switching clusters with same namespace/name remounts cleanly
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'unsaved-cluster-a' } });
    const secretBCluster2 = makeSecret(
      { apiKey: Base64.encode('cluster-b-val') },
      updateB,
      'rv-b2',
      {
        cluster: 'cluster-b',
        namespace: 'ns-b',
        name: 'secret-b',
      }
    );
    view.rerender(
      <TestContext>
        <SectionHost item={secretBCluster2} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('cluster-b-val');
  });

  it('ignores delayed watch A by saved revision after B watch confirmation, while accepting external rollback to A', async () => {
    const resolvers: Array<(res: KubeSecret) => void> = [];
    const update = vi.fn<(updated: KubeSecret) => Promise<KubeSecret>>(
      () =>
        new Promise<KubeSecret>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(
      makeSecret({ apiKey: Base64.encode('old-value') }, update, 'rv-0')
    );

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Ordering 1: Save A succeeds first (returning rv-save-a), then Save B succeeds (rv-save-b)
    await act(async () => {
      resolvers[0](makeSecret({ apiKey: Base64.encode('value-A') }, update, 'rv-save-a').jsonData);
      await Promise.resolve();
    });
    await act(async () => {
      resolvers[1](makeSecret({ apiKey: Base64.encode('value-B') }, update, 'rv-save-b').jsonData);
      await Promise.resolve();
    });

    // Watch confirms B
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update, 'rv-save-b')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Delayed watch A with its superseded revision rv-save-a must be ignored
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update, 'rv-save-a')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Genuine external rollback to value-A with a new revision rv-ext-a must be accepted
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update, 'rv-ext-a')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-A');
  });

  it('ignores delayed watch A when B watch confirmation arrives before A callback resolves, while accepting external rollback to A', async () => {
    const resolvers: Array<(res: KubeSecret) => void> = [];
    const update = vi.fn<(updated: KubeSecret) => Promise<KubeSecret>>(
      () =>
        new Promise<KubeSecret>(resolve => {
          resolvers.push(resolve);
        })
    );

    const view = renderSecretSection(
      makeSecret({ apiKey: Base64.encode('old-value') }, update, 'rv-0')
    );

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Ordering 2: Save B succeeds and Watch confirms B BEFORE Save A callback resolves
    await act(async () => {
      resolvers[1](makeSecret({ apiKey: Base64.encode('value-B') }, update, 'rv-save-b').jsonData);
      await Promise.resolve();
    });
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update, 'rv-save-b')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Save A callback resolves afterward with rv-save-a
    await act(async () => {
      resolvers[0](makeSecret({ apiKey: Base64.encode('value-A') }, update, 'rv-save-a').jsonData);
      await Promise.resolve();
    });

    // Delayed watch A with rv-save-a arrives after A's callback: must be ignored
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update, 'rv-save-a')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // Genuine external rollback to value-A with a new revision rv-ext-a must be accepted
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-A') }, update, 'rv-ext-a')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-A');
  });

  it('does not let pre-submission external snapshot C overwrite newly saved B before watch confirmation', async () => {
    let resolveSave!: () => void;
    const update = vi.fn<(updated: KubeSecret) => Promise<void>>(
      () =>
        new Promise<void>(resolve => {
          resolveSave = resolve;
        })
    );

    const view = renderSecretSection(
      makeSecret({ apiKey: Base64.encode('old-value') }, update, 'rv-0')
    );

    // User edits to B
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // External value C arrives while user is editing B
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('external-C') }, update, 'rv-ext-c')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // User saves B, and save B succeeds before watch delivers B
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await act(async () => {
      resolveSave();
      await Promise.resolve();
    });

    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');
  });

  it('reconciles unapplied external update C when user discards local edit B back to old', () => {
    const view = renderSecretSection(
      makeSecret({ apiKey: Base64.encode('old') }, undefined, 'rv-0')
    );

    // 1. Editor initially contains old
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('old');

    // 2. Local edit to B is preserved while dirty
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 3. External update C arrives while dirty and does not overwrite B
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('external-C') }, undefined, 'rv-ext-c')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 4. User discards local edit by returning to old -> editor becomes clean and reconciles to C
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'old' } });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-C');

    // 5. Verify editor is clean on C (subsequent external update D syncs normally)
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('external-D') }, undefined, 'rv-ext-d')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-D');
  });

  it('preserves external update C when watch confirms B then delivers C before PUT B resolves', async () => {
    let resolveSave!: (updated: KubeSecret) => void;
    const update = vi.fn<(updated: KubeSecret) => Promise<KubeSecret>>(
      () =>
        new Promise<KubeSecret>(resolve => {
          resolveSave = resolve;
        })
    );

    const view = renderSecretSection(
      makeSecret({ apiKey: Base64.encode('old-value') }, update, 'rv-0')
    );

    // 1. User edits to B and triggers Save
    fireEvent.change(screen.getByLabelText('apiKey'), { target: { value: 'value-B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // 2. Watch confirms saved value B before PUT response resolves
    view.rerender(
      <TestContext>
        <SectionHost item={makeSecret({ apiKey: Base64.encode('value-B') }, update, 'rv-save-b')} />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 3. External watch update C arrives while PUT B is still in flight
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('external-C') }, update, 'rv-ext-c')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('value-B');

    // 4. PUT B response resolves: editor becomes clean and must reconcile to C
    await act(async () => {
      resolveSave(makeSecret({ apiKey: Base64.encode('value-B') }, update, 'rv-save-b'));
      await Promise.resolve();
    });
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-C');

    // 5. Subsequent external update D syncs cleanly (no stale snapshot overwrites C)
    view.rerender(
      <TestContext>
        <SectionHost
          item={makeSecret({ apiKey: Base64.encode('external-D') }, update, 'rv-ext-d')}
        />
      </TestContext>
    );
    expect((screen.getByLabelText('apiKey') as HTMLInputElement).value).toBe('external-D');
  });
});
