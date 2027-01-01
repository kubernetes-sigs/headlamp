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

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';

const mockHistoryReplace = vi.fn();
const { mockUseCluster } = vi.hoisted(() => ({ mockUseCluster: vi.fn<() => string | null>() }));

vi.mock('react-router', async importOriginal => {
  type ReactRouterModule = typeof import('react-router');
  return {
    ...(await importOriginal<ReactRouterModule>()),
    useHistory: () => ({ replace: mockHistoryReplace }),
  };
});

vi.mock('../k8s', async importOriginal => {
  type K8sModule = typeof import('../k8s');
  return {
    ...(await importOriginal<K8sModule>()),
    useCluster: () => mockUseCluster(),
  };
});

import React from 'react';
import AddCluster from '../../components/App/CreateCluster/AddCluster';
import NotificationList from '../../components/App/Notifications/List';
import Settings from '../../components/App/Settings';
import SettingsCluster from '../../components/App/Settings/SettingsCluster';
import SettingsClusters from '../../components/App/Settings/SettingsClusters';
import AuthChooser from '../../components/authchooser';
import { PageGrid } from '../../components/common/Resource/Resource';
import PodList from '../../components/pod/List';
import WorkloadDetails from '../../components/workload/Details';
import LocaleSelect from '../../i18n/LocaleSelect/LocaleSelect';
import DaemonSet from '../k8s/daemonSet';
import Deployment from '../k8s/deployment';
import JobSet from '../k8s/jobSet';
import LeaderWorkerSet from '../k8s/leaderWorkerSet';
import ReplicaSet from '../k8s/replicaSet';
import StatefulSet from '../k8s/statefulSet';
import { getDefaultRoutes } from './index';

const LAZY_TYPE = Symbol.for('react.lazy');

function isLazy(component: unknown): boolean {
  return (component as any)?.$$typeof === LAZY_TYPE;
}

/**
 * Whether `component` can be rendered as `<component />`: a function/class component or a
 * lazy, memo or forwardRef component (an object tagged with `$$typeof`). Other objects, such
 * as `{}` or an already created JSX element, would fail when the route is opened.
 */
function isRenderableComponent(component: unknown): boolean {
  if (typeof component === 'function') {
    return true;
  }
  return [
    Symbol.for('react.lazy'),
    Symbol.for('react.memo'),
    Symbol.for('react.forward_ref'),
  ].includes((component as any)?.$$typeof);
}

/**
 * Runs the import factory given to React.lazy() and returns the module it resolves to.
 *
 * Rendering every lazy route would load and mount whole pages, so the factory is called
 * directly instead. React 18 keeps it in `_payload._result` until the lazy component is
 * first rendered.
 */
async function loadLazyModule(component: unknown): Promise<{ default: unknown }> {
  const payload = (component as any)._payload;
  expect(payload._status).toBe(-1);
  return payload._result();
}

/** Calls a route's component factory and returns the element it creates. */
function createElement(routeName: string): React.ReactElement<any> {
  const component = getDefaultRoutes()[routeName].component as () => React.ReactElement<any>;
  return component();
}

describe('lib/router/index', () => {
  describe('the registered default routes', () => {
    const routes = getDefaultRoutes();
    const entries = Object.entries(routes);

    it('registers a non-trivial number of routes', () => {
      // Loosely guards against the whole table being accidentally cleared or
      // not registered (e.g. setDefaultRoutes not being called).
      expect(entries.length).toBeGreaterThan(50);
    });

    it.each(entries)('route "%s" has a valid path, component and sidebar', (_name, route) => {
      expect(route.path).toMatch(/^\//);

      expect(isRenderableComponent(route.component)).toBe(true);

      if (typeof route.sidebar === 'string') {
        expect(route.sidebar.length).toBeGreaterThan(0);
      } else if (route.sidebar && typeof route.sidebar === 'object') {
        expect(typeof route.sidebar.sidebar).toBe('string');
        expect(route.sidebar.sidebar.length).toBeGreaterThan(0);
        if (route.sidebar.item !== null) {
          expect(typeof route.sidebar.item).toBe('string');
          expect(route.sidebar.item.length).toBeGreaterThan(0);
        }
      } else {
        expect(route.sidebar).toBeNull();
      }
    });
  });

  describe('route component factories', () => {
    const entries = Object.entries(getDefaultRoutes());
    // settingsCluster uses hooks, so it can only be rendered (see SettingsClusterRedirect).
    const factoryRoutes = entries.filter(
      ([name, route]) => typeof route.component === 'function' && name !== 'settingsCluster'
    );
    const lazyRoutes = entries.filter(([, route]) => isLazy(route.component));

    it('has both plain factory routes and lazy routes', () => {
      expect(factoryRoutes.length).toBeGreaterThan(50);
      expect(lazyRoutes.length).toBeGreaterThan(0);
    });

    it.each(factoryRoutes)('route "%s" creates a valid React element', name => {
      const element = createElement(name);

      expect(React.isValidElement(element)).toBe(true);
      expect(element.type).toBeDefined();
    });

    it.each(lazyRoutes)('lazy route "%s" loads a renderable component', async (_name, route) => {
      const module = await loadLazyModule(route.component);
      expect(isRenderableComponent(module.default)).toBe(true);
    });

    it.each(['CronJob', 'CronJobs', 'loadKubeConfig', 'map'])(
      'route "%s" creates an element for a lazy component that loads',
      async name => {
        const element = createElement(name);
        expect(isLazy(element.type)).toBe(true);

        const module = await loadLazyModule(element.type);
        expect(typeof module.default).toBe('function');
      }
    );

    it('makes the map fill the whole page height', () => {
      expect(createElement('map').props.height).toBe('100%');
    });

    it.each([
      ['DaemonSet', DaemonSet],
      ['StatefulSet', StatefulSet],
      ['Deployment', Deployment],
      ['JobSet', JobSet],
      ['LeaderWorkerSet', LeaderWorkerSet],
      ['ReplicaSet', ReplicaSet],
    ])('route "%s" shows WorkloadDetails for its own workload kind', (name, workloadKind) => {
      const element = createElement(name);

      expect(element.type).toBe(WorkloadDetails);
      expect(element.props.workloadKind).toBe(workloadKind);
    });

    it.each([
      ['notifications', NotificationList],
      ['settings', Settings],
      ['settingsClusters', SettingsClusters],
      ['settingsClusterHomeContext', SettingsCluster],
    ])('route "%s" wraps its page in a PageGrid', (name, page) => {
      const element = createElement(name);

      expect(element.type).toBe(PageGrid);
      expect((element.props.children as React.ReactElement).type).toBe(page);
    });

    it.each(['login', 'encodedClusterLogin'])(
      'route "%s" shows the auth chooser with a language selector',
      name => {
        const element = createElement(name);

        expect(element.type).toBe(AuthChooser);
        expect((element.props.children as React.ReactElement).type).toBe(LocaleSelect);
      }
    );

    it('opens the add cluster dialog with a choice handler that does nothing', () => {
      const element = createElement('addCluster');

      expect(element.type).toBe(AddCluster);
      expect(element.props.open).toBe(true);
      expect(element.props.onChoice()).toBeUndefined();
    });

    it('creates a new element each time a factory is called', () => {
      const first = createElement('Pods');
      const second = createElement('Pods');

      expect(first.type).toBe(PodList);
      expect(second).not.toBe(first);
    });
  });

  describe('SettingsClusterRedirect', () => {
    beforeEach(() => {
      // Each case must see only the redirects made by its own render.
      mockHistoryReplace.mockClear();
      mockUseCluster.mockReset();
    });

    it('redirects to the current cluster settings page', () => {
      mockUseCluster.mockReturnValue('my-cluster');
      const SettingsClusterRedirect = getDefaultRoutes().settingsCluster.component;

      render(
        <TestContext>
          <SettingsClusterRedirect />
        </TestContext>
      );

      expect(mockHistoryReplace).toHaveBeenCalledWith('/settings/cluster?c=my-cluster');
      expect(mockHistoryReplace).toHaveBeenCalledTimes(1);
    });

    it.each(['%41', '50%off', 'cluster+one&two'])(
      'preserves the literal context %s in the settings query',
      cluster => {
        mockUseCluster.mockReturnValue(cluster);
        const SettingsClusterRedirect = getDefaultRoutes().settingsCluster.component;
        render(
          <TestContext>
            <SettingsClusterRedirect />
          </TestContext>
        );
        const destination = mockHistoryReplace.mock.calls[0][0];
        expect(new URL(destination, 'http://localhost').searchParams.get('c')).toBe(cluster);
        expect(mockHistoryReplace).toHaveBeenCalledTimes(1);
      }
    );

    it('includes the cluster name as-is, even if it is empty', () => {
      mockUseCluster.mockReturnValue('');
      const SettingsClusterRedirect = getDefaultRoutes().settingsCluster.component;

      render(
        <TestContext>
          <SettingsClusterRedirect />
        </TestContext>
      );

      expect(mockHistoryReplace).toHaveBeenCalledWith('/settings/cluster?c=');
      expect(mockHistoryReplace).toHaveBeenCalledTimes(1);
    });
  });
});
