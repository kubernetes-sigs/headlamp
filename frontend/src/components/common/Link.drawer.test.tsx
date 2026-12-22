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
import { useHistory, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { setDetailDrawerEnabled } from '../../redux/drawerModeSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { Activity } from '../activity/Activity';
import DetailsDrawerRoute, { detailsDrawerSearch } from '../App/DetailsDrawerRoute';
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

  it.each([true, false])(
    'respects the drawer preference for a shared URL (enabled=%s)',
    enabled => {
      store.dispatch(setDetailDrawerEnabled(enabled));
      const search = detailsDrawerSearch('?page=2', {
        kind: 'Deployment',
        cluster: 'sample',
        metadata: { name: 'api', namespace: 'staging' },
      });
      render(
        <TestContext
          urlPrefix="/c/sample/deployments"
          urlSearchParams={Object.fromEntries(new URLSearchParams(search))}
        >
          <DetailsDrawerRoute />
        </TestContext>
      );

      try {
        if (enabled) {
          expect(shownResource()).toMatchObject({
            kind: 'Deployment',
            cluster: 'sample',
            metadata: { name: 'api', namespace: 'staging' },
          });
          act(() => store.dispatch(setDetailDrawerEnabled(false)));
        }
        expect(store.getState().activity.history).toHaveLength(0);
      } finally {
        act(() => store.dispatch(setDetailDrawerEnabled(true)));
      }
    }
  );

  it('preserves list parameters and restores the drawer with browser history', () => {
    function Navigation() {
      const history = useHistory();
      const { search } = useLocation();
      return (
        <>
          <button onClick={() => history.goBack()}>Back</button>
          <button onClick={() => history.goForward()}>Forward</button>
          <output aria-label="Current search">{search}</output>
        </>
      );
    }

    render(
      <TestContext urlPrefix="/c/sample/deployments" urlSearchParams={{ page: '2' }}>
        <DetailsDrawerRoute />
        <Navigation />
        <Link routeName="Deployment" params={{ name: 'api', namespace: 'staging' }}>
          api
        </Link>
      </TestContext>
    );

    open('api');
    expect(screen.getByLabelText('Current search')).toHaveTextContent('?page=2&details=');
    expect(shownResource().metadata.name).toBe('api');

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('Current search')).toHaveTextContent(/^\?page=2$/);
    expect(store.getState().activity.history).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(shownResource().metadata.name).toBe('api');
  });

  it('opens a resource with the same name from another namespace', () => {
    render(
      <TestContext>
        <DetailsDrawerRoute />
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
        <DetailsDrawerRoute />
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
});
