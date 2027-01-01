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

import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import App from '../../App';
import Event from '../../lib/k8s/event';
import Node from '../../lib/k8s/node';
import { setAppSettings } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { UpgradeProgress } from './UpgradeVisualizationPanel';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const creationTimestamp = '2025-01-01T09:36:43Z';

const node = new Node({
  kind: 'Node',
  apiVersion: 'v1',
  metadata: { name: 'node-1', uid: 'node-uid', creationTimestamp },
  spec: {},
  status: {},
} as any);

const cordonEvent = new Event({
  kind: 'Event',
  apiVersion: 'v1',
  metadata: { name: 'cordon', namespace: 'default', uid: 'event-uid', creationTimestamp },
  involvedObject: { kind: 'Node', name: 'node-1' },
  type: 'Normal',
  reason: 'Cordon',
  message: 'Cordoning node node-1',
  firstTimestamp: creationTimestamp,
} as any);

function renderWithTimezone(timezone: string) {
  store.dispatch(setAppSettings({ timezone }));

  render(
    <TestContext store={store}>
      <UpgradeProgress nodes={[node]} nodeEvents={[cordonEvent]} />
    </TestContext>
  );
}

describe('UpgradeProgress stage times', () => {
  const originalTimezone = store.getState().config.settings.timezone;

  afterEach(() => {
    store.dispatch(setAppSettings({ timezone: originalTimezone }));
  });

  it('shows stage times in the timezone from the settings', () => {
    renderWithTimezone('Asia/Tokyo');

    // 09:36:43 UTC is 18:36:43 in Tokyo.
    expect(screen.getByText(/^(06:36:43 PM|18:36:43)$/i)).toBeInTheDocument();
  });

  it('still shows stage times when the timezone is not valid', () => {
    renderWithTimezone('Invalid/Timezone');

    expect(screen.getByText(/^\d{2}:\d{2}:43/)).toBeInTheDocument();
  });
});
