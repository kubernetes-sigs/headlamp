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

import { fireEvent, render, waitFor } from '@testing-library/react';
import {
  createBrowserHistory,
  createHashHistory,
  createLocation,
  createMemoryHistory,
  parsePath,
} from 'history';
import React from 'react';
import { Link, matchPath, NavLink, Router } from 'react-router-dom';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resetClusterPreOpenHooksForTests } from '../../plugin/clusterPreOpen';
import { getSelectedClusters } from '../cluster';
import { addQuery } from './addQuery';
import { createClusterHistory } from './clusterHistory';

let previousUrl: string;

beforeEach(() => {
  previousUrl = window.location.pathname + window.location.search + window.location.hash;
  resetClusterPreOpenHooksForTests();
});

afterEach(() => {
  window.history.replaceState({}, '', previousUrl);
});

it.each([
  ['push', '/c/50%25off/pods', '50%off'],
  ['replace', '/c/50%25off/pods', '50%off'],
  ['push', '/c/%2541/pods', '%41'],
  ['replace', '/c/%2541/pods', '%41'],
  ['push', '/c/team%23prod/pods', 'team#prod'],
  ['replace', '/c/team%3Fprod/pods', 'team?prod'],
  ['push', '/c/literal%252Fprod/pods', 'literal%2Fprod'],
  ['replace', '/c/literal%2523prod/pods', 'literal%23prod'],
  ['push', '/c/literal%253Fprod/pods', 'literal%3Fprod'],
] as const)('decodes %s navigation to %s exactly once', (method, path, cluster) => {
  const underlying = createMemoryHistory({ initialEntries: ['/c/current/pods'] });
  const navigation = createClusterHistory(underlying);
  const cleanup = navigation.start();
  try {
    navigation.history[method](path);
    navigation.commit(navigation.getPending()!);
    expect(navigation.history.location.pathname).toBe(path);
    expect(navigation.history.createHref(navigation.history.location)).toBe(path);
    expect(getSelectedClusters()).toEqual([cluster]);
  } finally {
    cleanup();
  }
});

it.each(['browser', 'hash'] as const)(
  'preserves encoded cluster names in the actual %s URL through reload and POP',
  async mode => {
    const basename = '/base';
    const makeHistory = () =>
      mode === 'browser' ? createBrowserHistory({ basename }) : createHashHistory({ basename });
    const domUrl = () =>
      mode === 'browser'
        ? window.location.pathname + window.location.search + window.location.hash
        : window.location.hash.slice(1);
    window.history.replaceState(
      {},
      '',
      mode === 'browser' ? `${basename}/c/current/pods` : `/#${basename}/c/current/pods`
    );
    const navigation = createClusterHistory(makeHistory());
    const cleanup = navigation.start();
    try {
      for (const method of ['push', 'replace'] as const) {
        for (const [path, cluster] of [
          ['/c/%2541/pods', '%41'],
          ['/c/50%25off/pods', '50%off'],
          ['/c/team%23prod/pods', 'team#prod'],
          ['/c/team%3Fprod/pods', 'team?prod'],
          ['/c/literal%252Fprod/pods', 'literal%2Fprod'],
          ['/c/literal%2523prod/pods', 'literal%23prod'],
          ['/c/literal%253Fprod/pods', 'literal%3Fprod'],
        ]) {
          navigation.history[method](`${path}?label=app#details`);
          navigation.commit(navigation.getPending()!);
          const expectedUrl = `${basename}${path}?label=app#details`;
          expect(domUrl()).toBe(expectedUrl);
          expect(getSelectedClusters()).toEqual([cluster]);
          expect(navigation.history.createHref(navigation.history.location)).toBe(
            `${mode === 'hash' ? '#' : ''}${expectedUrl}`
          );
          const reloaded = createClusterHistory(makeHistory());
          expect(getSelectedClusters([], reloaded.history.location.pathname)).toEqual([cluster]);

          navigation.history.push('/settings');
          navigation.history.goBack();
          await waitFor(() => expect(navigation.getPending()).not.toBeNull());
          expect(getSelectedClusters()).toEqual([]);
          expect(domUrl()).toBe(expectedUrl);
          navigation.commit(navigation.getPending()!);
          expect(getSelectedClusters()).toEqual([cluster]);
          navigation.history.goForward();
          await waitFor(() => expect(navigation.history.location.pathname).toBe('/settings'));
          expect(getSelectedClusters()).toEqual([]);
        }
      }
    } finally {
      cleanup();
    }
  }
);

it.each(['browser', 'hash'] as const)(
  'preserves encoded cluster routes during query-only navigation in %s history',
  mode => {
    for (const [path, clusters] of [
      ['/c/east+west/pods', ['east', 'west']],
      ['/c/team%2Bprod/pods', ['team+prod']],
      ['/c/team%252Bprod/pods', ['team%2Bprod']],
    ] as const) {
      window.history.replaceState({}, '', `${mode === 'browser' ? '' : '#'}${path}`);
      const makeHistory = () => (mode === 'browser' ? createBrowserHistory() : createHashHistory());
      const navigation = createClusterHistory(makeHistory());
      const cleanup = navigation.start();
      try {
        addQuery({ namespace: 'default' }, {}, navigation.history, navigation.history.location);
        expect(navigation.history.createHref(navigation.history.location)).toBe(
          `${mode === 'hash' ? '#' : ''}${path}?namespace=default`
        );
        expect(getSelectedClusters()).toEqual(clusters);
      } finally {
        cleanup();
      }
    }
  }
);

it.each(['browser', 'hash'] as const)(
  'preserves an encoded scoped-plugin separator in %s history',
  mode => {
    const path = '/settings/plugins/%40kinvolk%2Fheadlamp-pod-counter/shipped';
    window.history.replaceState({}, '', `${mode === 'browser' ? '' : '#'}${path}`);
    const makeHistory = () => (mode === 'browser' ? createBrowserHistory() : createHashHistory());
    const navigation = createClusterHistory(makeHistory());
    const cleanup = navigation.start();
    try {
      const match = matchPath<{ name: string; type: string }>(
        navigation.history.location.pathname,
        {
          exact: true,
          path: '/settings/plugins/:name/:type?',
        }
      );
      expect(decodeURIComponent(match?.params.name ?? '')).toBe('@kinvolk/headlamp-pod-counter');
      expect(navigation.history.createHref(navigation.history.location)).toBe(
        `${mode === 'hash' ? '#' : ''}${path}`
      );
      const reloaded = createClusterHistory(makeHistory());
      expect(reloaded.history.createHref(reloaded.history.location)).toBe(
        `${mode === 'hash' ? '#' : ''}${path}`
      );
    } finally {
      cleanup();
    }
  }
);

it.each(['browser', 'hash'] as const)(
  'preserves escaped plus and literal percent-plus clusters through the actual %s URL',
  async mode => {
    for (const [path, cluster] of [
      ['/c/team%2Bprod/pods', 'team+prod'],
      ['/c/team%252Bprod/pods', 'team%2Bprod'],
    ] as const) {
      window.history.replaceState(
        {},
        '',
        mode === 'browser' ? '/c/current/pods' : '/#/c/current/pods'
      );
      const makeHistory = () => (mode === 'browser' ? createBrowserHistory() : createHashHistory());
      const navigation = createClusterHistory(makeHistory());
      const cleanup = navigation.start();
      try {
        navigation.history.push(path);
        expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual([
          cluster,
        ]);
        navigation.commit(navigation.getPending()!);
        expect(getSelectedClusters()).toEqual([cluster]);
        expect(navigation.history.createHref(navigation.history.location)).toBe(
          `${mode === 'hash' ? '#' : ''}${path}`
        );

        const reloaded = createClusterHistory(makeHistory());
        expect(getSelectedClusters([], reloaded.history.location.pathname)).toEqual([cluster]);
      } finally {
        cleanup();
      }
    }
  }
);

it.each(['browser', 'hash'] as const)(
  'keeps POP ownership for sequential escaped-plus destinations in %s history',
  async mode => {
    window.history.replaceState(
      {},
      '',
      mode === 'browser' ? '/c/current/pods' : '/#/c/current/pods'
    );
    const makeHistory = () => (mode === 'browser' ? createBrowserHistory() : createHashHistory());
    const navigation = createClusterHistory(makeHistory());
    const cleanup = navigation.start();
    try {
      navigation.history.push('/c/team%2Bprod/pods');
      navigation.commit(navigation.getPending()!);
      navigation.history.push('/c/team%252Bprod/pods');
      navigation.commit(navigation.getPending()!);
      navigation.history.goBack();
      await new Promise(resolve => setTimeout(resolve, 50));
      await waitFor(() => expect(navigation.getPending()).not.toBeNull());
      expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual([
        'team+prod',
      ]);
      navigation.commit(navigation.getPending()!);
      expect(getSelectedClusters()).toEqual(['team+prod']);
      expect(navigation.history.createHref(navigation.history.location)).toBe(
        `${mode === 'hash' ? '#' : ''}/c/team%2Bprod/pods`
      );
    } finally {
      cleanup();
    }
  }
);

it.each(['push', 'replace'] as const)('does not decode full locations again on %s', method => {
  const navigation = createClusterHistory(createMemoryHistory({ initialEntries: ['/'] }));
  const cleanup = navigation.start();
  try {
    const next = {
      ...createLocation('/c/placeholder/pods?label=app#details', { from: 'link' }),
      pathname: '/c/%2541/pods',
    };
    expect(navigation.history.createHref(next)).toBe('/c/%2541/pods?label=app#details');
    navigation.history[method](next);
    navigation.commit(navigation.getPending()!);
    expect(getSelectedClusters()).toEqual(['%41']);
    expect(navigation.history.location.state).toEqual({ from: 'link' });
  } finally {
    cleanup();
  }
});

it.each(['push', 'replace'] as const)('preserves the cluster route on query-only %s', method => {
  const underlying = createMemoryHistory({ initialEntries: ['/'] });
  const navigation = createClusterHistory(underlying);
  const cleanup = navigation.start();
  try {
    navigation.history.push('/c/%2541/pods');
    navigation.commit(navigation.getPending()!);
    navigation.history[method]('?view=compact');

    expect(navigation.history.location.pathname).toBe('/c/%2541/pods');
    expect(navigation.history.createHref(navigation.history.location)).toBe(
      '/c/%2541/pods?view=compact'
    );
  } finally {
    cleanup();
  }
});

it.each(['push', 'replace'] as const)(
  'preserves the encoded pathname for an object without a pathname on %s',
  method => {
    const navigation = createClusterHistory(createMemoryHistory());
    const cleanup = navigation.start();
    try {
      navigation.history.push('/c/east+west/pods');
      const pending = navigation.getPending();
      if (pending) navigation.commit(pending);
      navigation.history[method]({ search: '?view=compact' });
      expect(navigation.history.location.pathname).toBe('/c/east+west/pods');
      expect(navigation.history.createHref(navigation.history.location)).toBe(
        '/c/east+west/pods?view=compact'
      );
    } finally {
      cleanup();
    }
  }
);

it.each([
  ['/c/current/pods', '/c/current/services'],
  ['/c/team%23prod/pods', '/c/team%23prod/services'],
  ['/c/caf%C3%A9/pods', '/c/caf%C3%A9/services'],
  ['/c/literal%252Fprod/pods', '/c/literal%252Fprod/services'],
] as const)('writes the resolved relative pathname from %s on PUSH and REPLACE', (from, to) => {
  for (const method of ['push', 'replace'] as const) {
    const underlying = createMemoryHistory({ initialEntries: ['/'] });
    const navigation = createClusterHistory(underlying);
    const cleanup = navigation.start();
    try {
      navigation.history.push(from);
      navigation.commit(navigation.getPending()!);
      navigation.history[method]('services');

      expect(navigation.history.createHref(navigation.history.location)).toBe(to);
    } finally {
      cleanup();
    }
  }
});

it('does not encode an already-encoded object link descriptor again', () => {
  const navigation = createClusterHistory(createMemoryHistory());

  expect(
    navigation.history.createHref({
      pathname: '/c/%2541/pods',
      search: '?view=compact',
    })
  ).toBe('/c/%2541/pods?view=compact');
});

it.each([
  ['decoded', '/c/team#prod/pods', '/c/team%23prod/pods', 'team#prod'],
  ['decoded', '/c/team?prod/pods', '/c/team%3Fprod/pods', 'team?prod'],
  [
    'encoded',
    '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/pods',
    '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/pods',
    'arn:aws:eks:us-east-1:123456789012:cluster/prod',
  ],
  ['encoded', '/c/literal%2523prod/pods', '/c/literal%2523prod/pods', 'literal%23prod'],
  ['encoded', '/c/literal%253Fprod/pods', '/c/literal%253Fprod/pods', 'literal%3Fprod'],
  ['encoded', '/c/literal%252Fprod/pods', '/c/literal%252Fprod/pods', 'literal%2Fprod'],
] as const)(
  'preserves encoded clusters through %s full Locations for %s',
  (_kind, path, href, cluster) => {
    for (const method of ['push', 'replace'] as const) {
      const navigation = createClusterHistory(createMemoryHistory());
      const cleanup = navigation.start();
      try {
        const location = { ...createLocation('/'), pathname: path };
        expect(navigation.history.createHref(location)).toBe(href);

        navigation.history[method](location);
        expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual([
          cluster,
        ]);
        navigation.commit(navigation.getPending()!);
        expect(navigation.history.location.pathname).toBe(href);
        expect(navigation.history.createHref(navigation.history.location)).toBe(href);
      } finally {
        cleanup();
      }
    }
  }
);

it.each([
  ['/c/east+west/pods', ['east', 'west']],
  ['/c/team%252Bprod/pods', ['team%2Bprod']],
  ['/c/team%25252Bprod/pods', ['team%252Bprod']],
  ['/c/team%252bprod/pods', ['team%2bprod']],
  [
    '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/pods',
    ['arn:aws:eks:us-east-1:123456789012:cluster/prod'],
  ],
] as const)('preserves fresh full Location encoding for %s', (path, clusters) => {
  for (const method of ['push', 'replace'] as const) {
    const navigation = createClusterHistory(createMemoryHistory());
    const cleanup = navigation.start();
    try {
      const location = { ...createLocation('/'), pathname: path };
      expect(navigation.history.createHref(location)).toBe(path);
      navigation.history[method](location);
      const pending = navigation.getPending();
      if (pending) navigation.commit(pending);
      expect(getSelectedClusters()).toEqual(clusters);
      expect(navigation.history.createHref(navigation.history.location)).toBe(path);
    } finally {
      cleanup();
    }
  }
});

it.each([
  ['/c/team%23prod/pods', 'team#prod'],
  ['/c/team%3Fprod/pods', 'team?prod'],
  ['/c/literal%2523prod/pods', 'literal%23prod'],
  ['/c/literal%253Fprod/pods', 'literal%3Fprod'],
  [
    '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/pods',
    'arn:aws:eks:us-east-1:123456789012:cluster/prod',
  ],
  ['/c/literal%252Fprod/pods', 'literal%2Fprod'],
] as const)('preserves encoded clusters through Link descriptors for %s', (path, cluster) => {
  for (const method of ['push', 'replace'] as const) {
    const navigation = createClusterHistory(createMemoryHistory());
    const cleanup = navigation.start();
    try {
      const descriptor = { pathname: path, search: '?view=compact' };
      expect(navigation.history.createHref(descriptor)).toBe(`${path}?view=compact`);

      navigation.history[method](descriptor);
      expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual([
        cluster,
      ]);
      navigation.commit(navigation.getPending()!);
      expect(navigation.history.location.pathname).toBe(path);
      expect(navigation.history.createHref(navigation.history.location)).toBe(
        `${path}?view=compact`
      );
    } finally {
      cleanup();
    }
  }
});

it.each([
  ['/c/team%23prod/pods', 'team#prod'],
  ['/c/literal%2523prod/pods', 'literal%23prod'],
] as const)('preserves a clicked Link and browser reload for %s', (path, cluster) => {
  window.history.replaceState({}, '', '/');
  for (const replace of [false, true]) {
    window.history.replaceState({}, '', '/');
    const navigation = createClusterHistory(createBrowserHistory());
    const cleanup = navigation.start();
    const view = render(
      React.createElement(
        Router,
        { history: navigation.history },
        React.createElement(Link, { to: { pathname: path }, replace }, 'open')
      )
    );
    try {
      const link = view.getByRole('link', { name: 'open' });
      expect(link.getAttribute('href')).toBe(path);
      fireEvent.click(link);
      const pending = navigation.getPending();
      expect(getSelectedClusters([], pending?.location.pathname)).toEqual([cluster]);
      navigation.commit(pending!);
      expect(navigation.history.createHref(navigation.history.location)).toBe(path);

      const reloaded = createClusterHistory(createBrowserHistory());
      expect(getSelectedClusters([], reloaded.history.location.pathname)).toEqual([cluster]);
      expect(reloaded.history.createHref(reloaded.history.location)).toBe(path);
    } finally {
      view.unmount();
      cleanup();
    }
  }
});

it.each([
  ['/c/%2541/pods', '%41'],
  ['/c/team%252Bprod/pods', 'team%2Bprod'],
  ['/c/literal%252Fprod/pods', 'literal%2Fprod'],
  ['/c/literal%2523prod/pods', 'literal%23prod'],
  ['/c/literal%253Fprod/pods', 'literal%3Fprod'],
] as const)('preserves Link href and navigation for %s', (path, cluster) => {
  const navigation = createClusterHistory(createBrowserHistory());
  const cleanup = navigation.start();
  const view = render(
    React.createElement(
      Router,
      { history: navigation.history },
      React.createElement(Link, { to: path }, 'open')
    )
  );
  try {
    const link = view.getByRole('link', { name: 'open' });
    expect(link.getAttribute('href')).toBe(path);
    fireEvent.click(link);
    const pending = navigation.getPending();
    expect(getSelectedClusters([], pending?.location.pathname)).toEqual([cluster]);
    navigation.commit(pending!);
    expect(navigation.history.createHref(navigation.history.location)).toBe(path);
  } finally {
    view.unmount();
    cleanup();
  }
});

it.each(['browser', 'hash'] as const)(
  'preserves parsed detail links and raw string Link hrefs in %s history',
  mode => {
    for (const basename of ['', '/base']) {
      for (const [path, cluster] of [
        ['/c/50%25off/pods/default/example', '50%off'],
        ['/c/M%C3%BCnchen/pods/default/example', 'München'],
        ['/c/team%2Bprod/pods/default/example', 'team+prod'],
        ['/c/%2541/pods/default/example', '%41'],
        ['/c/a%2Bb/pods/default/example', 'a+b'],
        ['/c/a%2Fb/pods/default/example', 'a/b'],
        ['/c/a%252Bb/pods/default/example', 'a%2Bb'],
        ['/c/a%252Fb/pods/default/example', 'a%2Fb'],
      ]) {
        const makeHistory = () =>
          mode === 'browser' ? createBrowserHistory({ basename }) : createHashHistory({ basename });
        window.history.replaceState(
          {},
          '',
          `${mode === 'browser' ? basename : `/#${basename}`}/settings`
        );
        const navigation = createClusterHistory(makeHistory());
        const cleanup = navigation.start();
        const view = render(
          React.createElement(
            Router,
            { history: navigation.history },
            React.createElement(Link, { to: parsePath(path) }, 'detail')
          )
        );
        try {
          const href = `${mode === 'hash' ? '#' : ''}${basename}${path}`;
          expect(view.getByRole('link', { name: 'detail' }).getAttribute('href')).toBe(href);
          fireEvent.click(view.getByRole('link', { name: 'detail' }));
          const pending = navigation.getPending()!;
          expect(getSelectedClusters([], pending.location.pathname)).toEqual([cluster]);
          navigation.commit(pending);
          expect(getSelectedClusters()).toEqual([cluster]);
          const reloaded = createClusterHistory(makeHistory());
          expect(getSelectedClusters([], reloaded.history.location.pathname)).toEqual([cluster]);
          expect(reloaded.history.createHref(reloaded.history.location)).toBe(href);
        } finally {
          view.unmount();
          cleanup();
        }
      }
    }
  }
);

it.each(['browser', 'hash'] as const)(
  'preserves reserved escapes for direct string and descriptor Links in %s history',
  mode => {
    for (const basename of ['', '/base']) {
      for (const [path, cluster] of [
        ['/c/a%2Bb/pods', 'a+b'],
        ['/c/a%2Fb/pods', 'a/b'],
        ['/c/a%252Bb/pods', 'a%2Bb'],
        ['/c/a%252Fb/pods', 'a%2Fb'],
      ]) {
        window.history.replaceState(
          {},
          '',
          `${mode === 'browser' ? basename : `/#${basename}`}/settings`
        );
        const navigation = createClusterHistory(
          mode === 'browser' ? createBrowserHistory({ basename }) : createHashHistory({ basename })
        );
        const cleanup = navigation.start();
        const view = render(
          React.createElement(
            Router,
            { history: navigation.history },
            React.createElement(Link, { to: path }, 'open')
          )
        );
        try {
          const href = `${mode === 'hash' ? '#' : ''}${basename}${path}`;
          expect(view.getByRole('link', { name: 'open' }).getAttribute('href')).toBe(href);
          fireEvent.click(view.getByRole('link', { name: 'open' }));
          expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual([
            cluster,
          ]);
          navigation.commit(navigation.getPending()!);
          expect(getSelectedClusters()).toEqual([cluster]);
          window.history.replaceState({}, '', href);
          const reloaded = createClusterHistory(
            mode === 'browser'
              ? createBrowserHistory({ basename })
              : createHashHistory({ basename })
          );
          expect(getSelectedClusters([], reloaded.history.location.pathname)).toEqual([cluster]);
        } finally {
          view.unmount();
          cleanup();
        }
      }
    }
  }
);

it.each(['browser', 'hash'] as const)(
  'supports NavLink, function targets and explicit null state in %s href, click and reload',
  mode => {
    for (const kind of ['nav', 'function', 'nav-function', 'null', 'descriptor'] as const) {
      for (const [path, cluster] of [
        ['/c/50%25off/pods', '50%off'],
        ['/c/team%23prod/pods', 'team#prod'],
        ['/c/team%2Bprod/pods', 'team+prod'],
        ['/c/team%252Bprod/pods', 'team%2Bprod'],
        ['/c/team%2Fprod/pods', 'team/prod'],
        ['/c/team%252Fprod/pods', 'team%2Fprod'],
        ['/c/%41/pods', 'A'],
        ['/c/%2541/pods', '%41'],
      ] as const) {
        const basename = '/base';
        window.history.replaceState(
          {},
          '',
          `${mode === 'browser' ? basename : `/#${basename}`}/settings`
        );
        const makeHistory = () =>
          mode === 'browser' ? createBrowserHistory({ basename }) : createHashHistory({ basename });
        const navigation = createClusterHistory(makeHistory());
        const cleanup = navigation.start();
        const target =
          kind === 'null'
            ? { ...parsePath(path), state: null }
            : kind === 'descriptor'
            ? parsePath(path)
            : kind === 'function' || kind === 'nav-function'
            ? () => path
            : path;
        const view = render(
          React.createElement(
            Router,
            { history: navigation.history },
            kind === 'nav' || kind === 'nav-function'
              ? React.createElement(NavLink, { to: target }, 'open')
              : React.createElement(Link, { to: target }, 'open')
          )
        );
        try {
          const href = `${mode === 'hash' ? '#' : ''}${basename}${path}`;
          const link = view.getByRole('link', { name: 'open' });
          expect(link.getAttribute('href')).toBe(href);
          fireEvent.click(link);
          const pending = navigation.getPending()!;
          expect(getSelectedClusters([], pending.location.pathname)).toEqual([cluster]);
          navigation.commit(pending);
          expect(navigation.history.createHref(navigation.history.location)).toBe(href);
          const reloaded = createClusterHistory(makeHistory());
          expect(getSelectedClusters([], reloaded.history.location.pathname)).toEqual([cluster]);
          expect(reloaded.history.createHref(reloaded.history.location)).toBe(href);
        } finally {
          view.unmount();
          cleanup();
        }
      }
    }
  }
);

it.each(['Link', 'NavLink'] as const)(
  'keeps unrelated encoded filenames unchanged in %s hrefs and navigation',
  kind => {
    for (const path of ['/reports/July%20Report.pdf', '/c/team%252Bprod/July%20Report.pdf']) {
      const navigation = createClusterHistory(createMemoryHistory());
      const cleanup = navigation.start();
      const view = render(
        React.createElement(
          Router,
          { history: navigation.history },
          React.createElement(kind === 'Link' ? Link : NavLink, { to: path }, 'report')
        )
      );
      try {
        const link = view.getByRole('link', { name: 'report' });
        expect(link.getAttribute('href')).toBe(path);
        fireEvent.click(link);
        const pending = navigation.getPending();
        if (pending) navigation.commit(pending);
        expect(navigation.history.location.pathname).toBe(path.replace('%20', ' '));
        expect(navigation.history.createHref(navigation.history.location)).toBe(path);
      } finally {
        view.unmount();
        cleanup();
      }
    }
  }
);

it('preserves cluster percent escapes without overriding Link or native URI decoding', () => {
  expect(
    Reflect.get(
      (Link as unknown as { render: object }).render,
      Symbol.for('headlamp.raw-router-link')
    )
  ).toBeUndefined();
  expect(decodeURI('/other/team%252Bprod')).toBe('/other/team%2Bprod');
  expect(decodeURI('/c/team%252Bprod?next=/c/other%252Fprod')).toBe(
    '/c/team%2Bprod?next=/c/other%2Fprod'
  );
});

it('does not cancel another pending target when an encoded hash write emits hashchange', async () => {
  window.history.replaceState({}, '', '/#/c/current/pods');
  const navigation = createClusterHistory(createHashHistory());
  const cleanup = navigation.start();
  try {
    const changed = new Promise<void>(resolve =>
      window.addEventListener('hashchange', () => resolve(), { once: true })
    );
    navigation.history.push({
      ...createLocation('/c/placeholder/pods', null),
      pathname: '/c/%2541/pods',
      search: '?view=compact',
    });
    navigation.commit(navigation.getPending()!);
    navigation.history.push('/c/next/pods');
    const pending = navigation.getPending();
    await changed;
    expect(navigation.getPending()).toBe(pending);
    expect(getSelectedClusters()).toEqual(['%41']);
  } finally {
    cleanup();
  }
});

it('preserves reserved escapes in a structured-cloned full Location', () => {
  const path = '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/pods';
  window.history.replaceState({}, '', path);
  const navigation = createClusterHistory(createBrowserHistory());
  const cleanup = navigation.start();
  try {
    const cloned = structuredClone(navigation.history.location);
    expect(navigation.history.createHref(cloned)).toBe(path);
    navigation.history.replace(cloned);
    expect(navigation.history.createHref(navigation.history.location)).toBe(path);
  } finally {
    cleanup();
  }
});

it.each([
  ['/c/current/pods', 'current'],
  ['/c/50%25off/pods', '50%off'],
  ['/c/literal%252B/pods', 'literal%2B'],
])('cancels an unprepared hash POP when a second POP returns to %s', async (path, cluster) => {
  window.history.replaceState({}, '', `/#${path}`);
  const navigation = createClusterHistory(createHashHistory());
  const cleanup = navigation.start();
  try {
    navigation.history.push('/c/other/pods');
    navigation.commit(navigation.getPending()!);
    navigation.history.push(path);
    navigation.commit(navigation.getPending()!);
    navigation.history.goBack();
    await waitFor(() => expect(navigation.getPending()).not.toBeNull());
    const abandoned = navigation.getPending()!;
    expect(getSelectedClusters()).toEqual([cluster]);
    navigation.history.goBack();
    await waitFor(() => expect(navigation.getPending()).toBeNull());
    expect(window.location.hash).toBe(`#${path}`);
    navigation.commit(abandoned);
    expect(getSelectedClusters()).toEqual([cluster]);
    expect(navigation.history.createHref(navigation.history.location)).toBe(`#${path}`);
  } finally {
    cleanup();
  }
});

it.each(['browser', 'hash'] as const)(
  'does not reuse a spread Location encoding when its pathname is overridden in %s history',
  mode => {
    const root = '/c/a/pods';
    window.history.replaceState({}, '', `${mode === 'browser' ? '' : '#'}${root}`);
    const navigation = createClusterHistory(
      mode === 'browser' ? createBrowserHistory() : createHashHistory()
    );
    const cleanup = navigation.start();
    for (const method of ['push', 'replace'] as const) {
      const next = { ...navigation.history.location, pathname: '/c/b/nodes' };
      expect(navigation.history.createHref({ ...next })).toBe(
        `${mode === 'hash' ? '#' : ''}/c/b/nodes`
      );
      navigation.history[method](next);
      expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual(['b']);
      navigation.commit(navigation.getPending()!);
      expect(getSelectedClusters()).toEqual(['b']);
      navigation.history[method]({ ...navigation.history.location, search: '?view=compact' });
      expect(navigation.history.createHref(navigation.history.location)).toBe(
        `${mode === 'hash' ? '#' : ''}/c/b/nodes?view=compact`
      );
      navigation.history[method](root);
      navigation.commit(navigation.getPending()!);
    }
    cleanup();
  }
);
