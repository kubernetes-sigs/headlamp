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
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { ActivitiesRenderer, Activity } from '../activity/Activity';
import Link from './Link';

// The resource shown by the drawer that is currently in front.
function shownResource() {
  const { activities, history } = store.getState().activity;
  const content = activities[history[history.length - 1]].content as React.ReactElement<any>;
  return {
    ...content.props.resource,
    customResourceDefinition: content.props.customResourceDefinition,
  };
}

function open(name: string) {
  fireEvent.click(screen.getByRole('link', { name }));
}

// Clicking inside a drawer keeps it around instead of letting the next one replace it.
function clickInsideDrawer() {
  const { history } = store.getState().activity;
  act(() => Activity.update(history[history.length - 1], { temporary: false }));
}

describe('Link details drawer', () => {
  afterEach(() => {
    Activity.reset();
  });

  it('opens a resource with the same name from another namespace', () => {
    render(
      <TestContext>
        <Link routeName="Deployment" params={{ name: 'api', namespace: 'staging' }}>
          staging api
        </Link>
        <Link routeName="Deployment" params={{ name: 'api', namespace: 'production' }}>
          production api
        </Link>
      </TestContext>
    );

    open('staging api');
    expect(shownResource().metadata).toEqual({ name: 'api', namespace: 'staging' });

    clickInsideDrawer();
    open('production api');
    expect(shownResource().metadata).toEqual({ name: 'api', namespace: 'production' });

    open('staging api');
    expect(shownResource().metadata).toEqual({ name: 'api', namespace: 'staging' });
  });

  it('opens a custom resource with the same name from another definition', () => {
    const params = { crName: 'flux-system', namespace: 'flux-system' };
    render(
      <TestContext>
        <Link
          routeName="customresource"
          params={{ ...params, crd: 'kustomizations.kustomize.toolkit.fluxcd.io' }}
        >
          kustomization
        </Link>
        <Link
          routeName="customresource"
          params={{ ...params, crd: 'gitrepositories.source.toolkit.fluxcd.io' }}
        >
          git repository
        </Link>
      </TestContext>
    );

    open('kustomization');
    clickInsideDrawer();
    open('git repository');

    expect(shownResource().customResourceDefinition).toBe(
      'gitrepositories.source.toolkit.fluxcd.io'
    );
  });

  it('opens a panel from the page without a previous panel, even over another panel', () => {
    act(() => Activity.launch({ id: 'job', kind: 'details', location: 'full', content: 'Job' }));
    render(
      <TestContext>
        <Link routeName="Pod" params={{ name: 'web', namespace: 'default' }}>
          web pod
        </Link>
      </TestContext>
    );

    open('web pod');

    const { activities, history } = store.getState().activity;
    expect(activities[history[history.length - 1]].previousId).toBeUndefined();
  });

  it('opens a panel from a details panel with that panel as the previous one', () => {
    act(() =>
      Activity.launch({
        id: 'job',
        kind: 'details',
        location: 'full',
        content: (
          <Link routeName="Pod" params={{ name: 'web', namespace: 'default' }}>
            web pod
          </Link>
        ),
      })
    );
    render(
      <TestContext>
        <ActivitiesRenderer />
      </TestContext>
    );

    open('web pod');

    const { activities, history } = store.getState().activity;
    expect(activities[history[history.length - 1]].previousId).toBe('job');
  });
});
