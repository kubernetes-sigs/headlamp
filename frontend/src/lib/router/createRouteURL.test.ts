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

import { fireEvent, render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import React from 'react';
import { Link, NavLink, Router } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatClusterPathParam, getSelectedClusters } from '../cluster';
import { createClusterHistory } from './clusterHistory';
import { createRouteURL, generateClusterPath } from './createRouteURL';

vi.mock('./getRoute', () => ({
  getRoute: vi.fn((name?: string) => {
    if (name === 'pluginParameterizedRoute') {
      return { path: '/plugin/:namespace/:name', useClusterURL: false };
    }
    if (name === 'pluginSimpleRoute') {
      return { path: '/plugin', useClusterURL: false };
    }
    if (name === 'pods') {
      return { path: '/c/:cluster/pods', useClusterURL: true };
    }
    if (name === 'settingsCluster') {
      return { path: '/settings/cluster', useClusterURL: true };
    }
    return undefined;
  }),
}));

vi.mock('./getRoutePath', () => ({
  getRoutePath: vi.fn((route: { path: string }) => route.path),
}));

vi.mock('./getRouteUseClusterURL', () => ({
  getRouteUseClusterURL: vi.fn((route: { useClusterURL?: boolean }) => !!route.useClusterURL),
}));

describe('createRouteURL', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns an empty string when no route name is provided', () => {
    expect(createRouteURL()).toBe('');
  });

  it('returns an empty string when the route name is unknown', () => {
    expect(createRouteURL('does-not-exist')).toBe('');
  });

  it('returns the generated URL when all required params are provided', () => {
    expect(createRouteURL('pluginParameterizedRoute', { namespace: 'default', name: 'foo' })).toBe(
      '/plugin/default/foo'
    );
  });

  it('returns the URL as-is for non-parameterized routes', () => {
    expect(createRouteURL('pluginSimpleRoute')).toBe('/plugin');
  });

  it.each(['a?b', 'a#b', 'team%2Bprod', '$$', '$&'])(
    'encodes public cluster %s literally',
    cluster => {
      expect(createRouteURL('pods', { cluster })).toBe(`/c/${encodeURIComponent(cluster)}/pods`);
    }
  );

  it.each(['$$', '$&'])('inserts pre-encoded cluster %s literally', cluster => {
    expect(generateClusterPath('/c/:cluster/pods', cluster)).toBe(`/c/${cluster}/pods`);
  });

  it.each([
    [['50%off'], '/c/50%25off/pods'],
    [['team+prod'], '/c/team%2Bprod/pods'],
    [['east', 'west'], '/c/east+west/pods'],
    [['team%2Bprod'], '/c/team%252Bprod/pods'],
    [['east+west'], '/c/east%2Bwest/pods'],
  ] as const)('encodes generated cluster links exactly once for %j', (clusters, expected) => {
    expect(
      createRouteURL('pods', { clusterPathParam: formatClusterPathParam([...clusters]) })
    ).toBe(expected);
  });

  it('keeps legacy formatted selections compatible and lets an explicit parameter take precedence', () => {
    expect(createRouteURL('pods', { cluster: formatClusterPathParam(['east', 'west']) })).toBe(
      '/c/east+west/pods'
    );
    expect(
      createRouteURL('pods', { cluster: formatClusterPathParam(['team+prod', 'other']) })
    ).toBe('/c/team%2Bprod+other/pods');
    expect(
      createRouteURL('pods', {
        cluster: formatClusterPathParam(['east', 'west']),
        clusterPathParam: formatClusterPathParam(['east+west']),
      })
    ).toBe('/c/east%2Bwest/pods');
  });

  it.each(['Link', 'NavLink'] as const)(
    'round-trips legacy pair and literal plus names through a consumer %s',
    kind => {
      for (const [params, path, clusters] of [
        [
          { cluster: formatClusterPathParam(['east', 'west']) },
          '/c/east+west/pods',
          ['east', 'west'],
        ],
        [
          { clusterPathParam: formatClusterPathParam(['east+west']) },
          '/c/east%2Bwest/pods',
          ['east+west'],
        ],
      ] as const) {
        const navigation = createClusterHistory(createMemoryHistory());
        const cleanup = navigation.start();
        const target = createRouteURL('pods', params);
        const view = render(
          React.createElement(
            Router,
            { history: navigation.history },
            React.createElement(kind === 'Link' ? Link : NavLink, { to: target }, 'open')
          )
        );
        try {
          expect(target).toBe(path);
          const link = view.getByRole('link', { name: 'open' });
          expect(link.getAttribute('href')).toBe(path);
          fireEvent.click(link);
          const pending = navigation.getPending();
          if (pending) navigation.commit(pending);
          expect(getSelectedClusters()).toEqual(clusters);
          expect(navigation.history.createHref(navigation.history.location)).toBe(path);
        } finally {
          view.unmount();
          cleanup();
        }
      }
    }
  );

  it.each([
    ['50%25off', '/c/50%25off/pods'],
    ['team%2Bprod', '/c/team%2Bprod/pods'],
    ['east+west', '/c/east+west/pods'],
  ] as const)(
    'builds direct cluster navigation without double-encoding %s',
    (cluster, expected) => {
      expect(generateClusterPath('/c/:cluster/pods', cluster)).toBe(expected);
    }
  );

  it.each(['%41', '50%off', 'cluster+one&two'])(
    'round-trips the selected settings target %s in its query parameter',
    cluster => {
      const url = createRouteURL('settingsCluster', { cluster });
      expect(new URL(url, 'http://localhost').searchParams.get('c')).toBe(cluster);
    }
  );

  it('decodes an explicit settings cluster path parameter exactly once', () => {
    const url = createRouteURL('settingsCluster', {
      clusterPathParam: formatClusterPathParam(['east+west']),
    });
    expect(new URL(url, 'http://localhost').searchParams.get('c')).toBe('east+west');
  });

  it('decodes the default selected cluster before encoding the settings query', () => {
    window.history.replaceState({}, '', '/c/team%2Bprod/pods');
    const url = createRouteURL('settingsCluster');
    expect(new URL(url, 'http://localhost').searchParams.get('c')).toBe('team+prod');
  });

  it('returns an empty string instead of throwing when required params are missing (#4863)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => createRouteURL('pluginParameterizedRoute')).not.toThrow();
    expect(createRouteURL('pluginParameterizedRoute')).toBe('');

    expect(warnSpy).toHaveBeenCalled();
    const message = warnSpy.mock.calls[0][0] as string;
    expect(message).toContain('pluginParameterizedRoute');
    expect(message).toContain('/plugin/:namespace/:name');
  });
});
