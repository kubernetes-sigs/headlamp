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

import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPluginConfig } from '../plugin/pluginConfigSlice';
import { setPluginSettings } from '../plugin/pluginsSlice';
import store from '../redux/stores/store';
import {
  initialAdminSettingsState,
  setAdminSettings,
  setClusterSettings,
} from './adminSettingsSlice';
import { PluginSettingsAPI } from './pluginSettings';

const PLUGIN = 'my-plugin';
const KEY = 'theme';
const PATH = `plugins.${PLUGIN}.${KEY}`;

type AdminPayload = Parameters<typeof setAdminSettings>[0];

function setAdmin(overrides: Partial<AdminPayload> = {}) {
  store.dispatch(
    setAdminSettings({
      defaults: {},
      display: {},
      clusterDefinedSettings: {},
      clusterDefined: {},
      ...overrides,
    })
  );
}

function setSchema(settingsSchema: Record<string, unknown>) {
  store.dispatch(
    setPluginSettings([
      {
        name: PLUGIN,
        description: '',
        homepage: '',
        headlamp: { settingsSchema },
      },
    ])
  );
}

describe('PluginSettingsAPI', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    // Put the real store back to a state without any admin or plugin settings.
    store.dispatch(
      setAdminSettings({
        defaults: initialAdminSettingsState.defaults as any,
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
      })
    );
    store.dispatch(setClusterSettings({}));
    store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: {} }));
    store.dispatch(setPluginSettings([]));
  });

  describe('schema-aware convenience API', () => {
    beforeEach(() => {
      setSchema({
        type: 'object',
        additionalProperties: false,
        properties: {
          theme: { type: 'string', enum: ['light', 'dark'], default: 'light' },
          retries: { type: 'integer', minimum: 0, default: 3 },
        },
      });
    });

    it('resolves effective values, applies defaults, and returns a compact value', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'dark' } } } });

      expect(PluginSettingsAPI.getValidated<{ theme: string; retries: number }>(PLUGIN)).toEqual({
        valid: true,
        value: { theme: 'dark', retries: 3 },
        errors: [],
      });
    });

    it('fences invalid managed values and exposes one compact error plus diagnostics', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'unknown' } } } });

      const result = PluginSettingsAPI.getValidated<{ theme: string }>(PLUGIN);

      expect(result).toMatchObject({
        valid: false,
        error: 'must be equal to one of the allowed values',
        errors: [{ keyword: 'enum', instancePath: '/theme' }],
      });
      expect(result).not.toHaveProperty('value');
    });

    it('validates a supplied custom-form candidate with automatic schema lookup', () => {
      const valid = PluginSettingsAPI.validateForPlugin(PLUGIN, {
        theme: 'dark',
      });
      const invalid = PluginSettingsAPI.validateForPlugin(PLUGIN, {
        theme: 42,
        extra: true,
      });

      expect(valid).toMatchObject({
        valid: true,
        settings: { theme: 'dark', retries: 3 },
      });
      expect(invalid.valid).toBe(false);
      expect(invalid.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ keyword: 'type', instancePath: '/theme' }),
          expect.objectContaining({ keyword: 'additionalProperties', instancePath: '' }),
        ])
      );
    });

    it('does not revive a stale value fenced by hidden settings', () => {
      setAdmin({
        display: { [PATH]: 'hidden' },
      });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { [KEY]: 'dark' } }));

      expect(PluginSettingsAPI.getValidated<{ theme: string }>(PLUGIN)).toMatchObject({
        valid: true,
        value: { theme: 'light', retries: 3 },
      });
    });

    it('reports a missing package schema clearly', () => {
      store.dispatch(setPluginSettings([]));

      expect(PluginSettingsAPI.getValidated(PLUGIN)).toMatchObject({
        valid: false,
        error: 'Plugin "my-plugin" does not declare headlamp.settingsSchema',
        errors: [{ keyword: 'schema' }],
      });
      expect(PluginSettingsAPI.validateForPlugin(PLUGIN, { theme: 'dark' })).toMatchObject({
        valid: false,
        settings: { theme: 'dark' },
        errors: [{ keyword: 'schema' }],
      });
    });

    it('uses the schema metadata from the loaded plugin version', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            description: '',
            homepage: '',
            isEnabled: false,
            type: 'development',
            headlamp: {
              settingsSchema: {
                type: 'object',
                properties: { theme: { type: 'number' } },
              },
            },
          },
          {
            name: PLUGIN,
            description: '',
            homepage: '',
            isLoaded: true,
            type: 'user',
            headlamp: {
              settingsSchema: {
                type: 'object',
                properties: { theme: { type: 'string' } },
              },
            },
          },
        ])
      );
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { theme: 'dark' } }));

      expect(PluginSettingsAPI.getValidated(PLUGIN)).toMatchObject({
        valid: true,
        value: { theme: 'dark' },
      });
      expect(PluginSettingsAPI.validateForPlugin(PLUGIN, { theme: 4 }).valid).toBe(false);
    });

    it('resolves additionalProperties keys and cluster precedence through a ref schema', () => {
      setSchema({
        $ref: '#/definitions/settings',
        definitions: {
          settings: {
            type: 'object',
            additionalProperties: { $ref: '#/definitions/clusterConfig' },
          },
          clusterConfig: {
            type: 'object',
            additionalProperties: false,
            properties: { endpoint: { type: 'string' } },
          },
        },
      });
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: {
              prod: { endpoint: 'https://default.example.test' },
            },
          },
        },
        clusterDefinedSettings: ['prod'],
      });
      store.dispatch(
        setClusterSettings({
          prod: {
            plugins: {
              [PLUGIN]: {
                prod: { endpoint: 'https://cluster.example.test' },
              },
            },
          },
        })
      );

      const expected = {
        valid: true,
        value: { prod: { endpoint: 'https://cluster.example.test' } },
        errors: [],
      };
      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'prod' })).toEqual(expected);

      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(Provider, { store, children });
      const { result } = renderHook(
        () =>
          PluginSettingsAPI.useValidated(PLUGIN, {
            clusterName: 'prod',
          }),
        { wrapper }
      );
      expect(result.current).toEqual(expected);
    });

    it('recursively enforces nested display locks, nested cluster overrides, and partial merges', () => {
      setSchema({
        type: 'object',
        additionalProperties: {
          type: 'object',
          additionalProperties: false,
          properties: {
            endpoint: { type: 'string' },
            token: { type: 'string' },
            retries: { type: 'integer' },
          },
        },
      });
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: {
              prod: {
                endpoint: 'https://admin.example.test',
                token: 'admin-token',
                retries: 2,
              },
            },
          },
        },
        display: {
          [`plugins.${PLUGIN}.prod.token`]: 'disabled',
        },
        clusterDefinedSettings: ['prod'],
        clusterDefined: {
          [`plugins.${PLUGIN}.prod.retries`]: [],
        },
      });
      store.dispatch(
        setClusterSettings({
          prod: {
            plugins: {
              [PLUGIN]: {
                prod: {
                  endpoint: 'https://cluster.example.test',
                  retries: 9,
                },
              },
            },
          },
        })
      );
      store.dispatch(
        setPluginConfig({
          configKey: PLUGIN,
          payload: {
            prod: {
              token: 'user-bypass',
              retries: 5,
            },
          },
        })
      );

      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'prod' })).toEqual({
        valid: true,
        value: {
          prod: {
            endpoint: 'https://cluster.example.test',
            token: 'admin-token',
            retries: 5,
          },
        },
        errors: [],
      });

      // Even a non-object user override cannot wipe out a nested locked admin setting.
      store.dispatch(
        setPluginConfig({
          configKey: PLUGIN,
          payload: { prod: null },
        })
      );
      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'prod' })).toEqual({
        valid: true,
        value: {
          prod: {
            endpoint: 'https://cluster.example.test',
            token: 'admin-token',
            retries: 2,
          },
        },
        errors: [],
      });
    });

    it('memoizes useValidated results across unchanged rerenders', () => {
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(Provider, { store, children });
      const { result, rerender } = renderHook(
        () => PluginSettingsAPI.useValidated<{ theme: string; retries: number }>(PLUGIN),
        { wrapper }
      );
      const firstResult = result.current;

      rerender();

      expect(result.current).toBe(firstResult);
    });

    it('subscribes one-call consumers to effective setting updates', () => {
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(Provider, { store, children });
      const { result } = renderHook(
        () => PluginSettingsAPI.useValidated<{ theme: string; retries: number }>(PLUGIN),
        { wrapper }
      );

      expect(result.current).toMatchObject({
        valid: true,
        value: { theme: 'light', retries: 3 },
      });

      act(() => {
        store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { theme: 'dark' } }));
      });
      expect(result.current).toMatchObject({
        valid: true,
        value: { theme: 'dark', retries: 3 },
      });
    });

    it('resolves declared child schemas and wildcard cluster allowances', () => {
      setSchema({
        type: 'object',
        properties: {
          custom: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              adminOnly: { type: 'boolean' },
            },
          },
        },
      });
      store.dispatch(
        setPluginConfig({
          configKey: PLUGIN,
          payload: { custom: { enabled: true, inherited: 'user' } },
        })
      );
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: {
              custom: { enabled: false, adminOnly: true },
            },
          },
        },
        clusterDefined: {
          [`plugins.${PLUGIN}.custom.enabled`]: ['*'],
          [`plugins.${PLUGIN}.custom.adminOnly`]: ['staging'],
        },
      });
      store.dispatch(
        setClusterSettings({
          prod: {
            plugins: {
              [PLUGIN]: {
                custom: { enabled: true, adminOnly: false },
              },
            },
          },
        })
      );

      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'prod' })).toMatchObject({
        valid: true,
        value: {
          custom: { enabled: true, adminOnly: true, inherited: 'user' },
        },
      });
    });

    it('does not recurse into values governed by a boolean false schema', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: { settingsSchema: false },
          },
        ])
      );
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { theme: 'dark' } }));
      expect(PluginSettingsAPI.getValidated(PLUGIN)).toMatchObject({
        valid: false,
        errors: [{ keyword: 'false schema' }],
      });
    });
  });

  describe('get and getSource', () => {
    it('returns undefined with a built-in source when nothing is configured', () => {
      store.dispatch(
        setAdminSettings({
          defaults: null as any,
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
        })
      );

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBeUndefined();
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY)).toBe('built-in');
    });

    it('returns the user value written through the plugin config slice', () => {
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { [KEY]: 'dark' } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBe('dark');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY)).toBe('user');
    });

    it('returns the admin default when the user has not set a value', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } } });

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBe('light');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY)).toBe('default');
    });

    it('prefers the user value over the admin default', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } } });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { [KEY]: 'dark' } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBe('dark');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY)).toBe('user');
    });

    it('ignores the user value when the admin disabled the setting', () => {
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } },
        display: { [PATH]: 'disabled' },
      });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { [KEY]: 'dark' } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBe('light');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY)).toBe('disabled');
    });

    it('ignores the user value when the admin hid the setting', () => {
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } },
        display: { [PATH]: 'hidden' },
      });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { [KEY]: 'dark' } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBe('light');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY)).toBe('hidden');
    });

    it('uses the cluster value for an allowed cluster, over the admin default', () => {
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } },
        clusterDefinedSettings: ['prod'],
      });
      store.dispatch(setClusterSettings({ prod: { plugins: { [PLUGIN]: { [KEY]: 'blue' } } } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY, 'prod')).toBe('blue');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY, 'prod')).toBe('cluster');
    });

    it('falls back to the admin default when the cluster is not allowed to define it', () => {
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } },
        clusterDefinedSettings: ['prod'],
      });
      store.dispatch(setClusterSettings({ dev: { plugins: { [PLUGIN]: { [KEY]: 'blue' } } } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY, 'dev')).toBe('light');
      expect(PluginSettingsAPI.getSource(PLUGIN, KEY, 'dev')).toBe('default');
    });

    it('does not use cluster values when no cluster name is passed', () => {
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } },
        clusterDefinedSettings: ['*'],
      });
      store.dispatch(setClusterSettings({ prod: { plugins: { [PLUGIN]: { [KEY]: 'blue' } } } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBe('light');
    });

    it('does not mix up settings of different plugins', () => {
      store.dispatch(setPluginConfig({ configKey: 'other-plugin', payload: { [KEY]: 'other' } }));

      expect(PluginSettingsAPI.get(PLUGIN, KEY)).toBeUndefined();
      expect(PluginSettingsAPI.get('other-plugin', KEY)).toBe('other');
    });
  });

  describe('isHidden and isDisabled', () => {
    it('are false when the setting has no display mode', () => {
      expect(PluginSettingsAPI.isHidden(PLUGIN, KEY)).toBe(false);
      expect(PluginSettingsAPI.isDisabled(PLUGIN, KEY)).toBe(false);
    });

    it('report a hidden setting as hidden but not disabled', () => {
      setAdmin({ display: { [PATH]: 'hidden' } });

      expect(PluginSettingsAPI.isHidden(PLUGIN, KEY)).toBe(true);
      expect(PluginSettingsAPI.isDisabled(PLUGIN, KEY)).toBe(false);
    });

    it('report a disabled setting as disabled but not hidden', () => {
      setAdmin({ display: { [PATH]: 'disabled' } });

      expect(PluginSettingsAPI.isHidden(PLUGIN, KEY)).toBe(false);
      expect(PluginSettingsAPI.isDisabled(PLUGIN, KEY)).toBe(true);
    });

    it('only apply to the setting the display mode was set for', () => {
      setAdmin({ display: { [PATH]: 'hidden' } });

      expect(PluginSettingsAPI.isHidden(PLUGIN, 'other-key')).toBe(false);
      expect(PluginSettingsAPI.isHidden('other-plugin', KEY)).toBe(false);
    });

    it('supports nested display-policy path segments', () => {
      setAdmin({
        display: {
          [`plugins.${PLUGIN}.group.enabled`]: 'disabled',
          [`plugins.${PLUGIN}.secret.value`]: 'hidden',
        },
      });

      expect(PluginSettingsAPI.isDisabled(PLUGIN, 'group', 'enabled')).toBe(true);
      expect(PluginSettingsAPI.isHidden(PLUGIN, 'secret', 'value')).toBe(true);
      expect(PluginSettingsAPI.isDisabled(PLUGIN, 'group.enabled')).toBe(false);
    });
  });

  describe('getAdminDefault', () => {
    it('returns undefined when there are no admin defaults', () => {
      store.dispatch(
        setAdminSettings({
          defaults: null as any,
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
        })
      );

      expect(PluginSettingsAPI.getAdminDefault(PLUGIN, KEY)).toBeUndefined();
    });

    it('returns the admin default for the plugin setting', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'light', count: 0 } } } });

      expect(PluginSettingsAPI.getAdminDefault(PLUGIN, KEY)).toBe('light');
      expect(PluginSettingsAPI.getAdminDefault(PLUGIN, 'count')).toBe(0);
    });

    it('returns undefined for a setting without a default', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } } });

      expect(PluginSettingsAPI.getAdminDefault(PLUGIN, 'missing')).toBeUndefined();
      expect(PluginSettingsAPI.getAdminDefault('unknown-plugin', KEY)).toBeUndefined();
    });

    it('ignores the user value', () => {
      setAdmin({ defaults: { plugins: { [PLUGIN]: { [KEY]: 'light' } } } });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { [KEY]: 'dark' } }));

      expect(PluginSettingsAPI.getAdminDefault(PLUGIN, KEY)).toBe('light');
    });
  });

  describe('getClusterSetting', () => {
    it('returns undefined when the cluster has no fetched settings', () => {
      expect(PluginSettingsAPI.getClusterSetting(PLUGIN, KEY, 'prod')).toBeUndefined();
    });

    it('returns the value fetched for the cluster', () => {
      store.dispatch(setClusterSettings({ prod: { plugins: { [PLUGIN]: { [KEY]: 'blue' } } } }));

      expect(PluginSettingsAPI.getClusterSetting(PLUGIN, KEY, 'prod')).toBe('blue');
    });

    it('returns undefined for a missing key or a different cluster', () => {
      store.dispatch(setClusterSettings({ prod: { plugins: { [PLUGIN]: { [KEY]: 'blue' } } } }));

      expect(PluginSettingsAPI.getClusterSetting(PLUGIN, 'missing', 'prod')).toBeUndefined();
      expect(PluginSettingsAPI.getClusterSetting(PLUGIN, KEY, 'dev')).toBeUndefined();
    });

    it('returns the value even when the admin did not allow the cluster to define it', () => {
      setAdmin({ clusterDefinedSettings: [] });
      store.dispatch(setClusterSettings({ prod: { plugins: { [PLUGIN]: { [KEY]: 'blue' } } } }));

      expect(PluginSettingsAPI.getClusterSetting(PLUGIN, KEY, 'prod')).toBe('blue');
      expect(PluginSettingsAPI.get(PLUGIN, KEY, 'prod')).toBeUndefined();
    });
  });

  describe('inherited properties', () => {
    it('does not read inherited plugin or cluster settings', () => {
      vi.spyOn(store, 'getState').mockReturnValue({
        pluginConfigs: Object.create({
          constructor: { secret: 'inherited-user-value' },
        }),
        adminSettings: {
          ...initialAdminSettingsState,
          defaults: {},
          clusterDefinedSettings: ['*'],
          clusterSettings: Object.create({
            constructor: {
              plugins: { constructor: { secret: 'inherited-cluster-value' } },
            },
          }),
        },
      } as ReturnType<typeof store.getState>);

      expect(PluginSettingsAPI.get('constructor', 'secret')).toBeUndefined();
      expect(PluginSettingsAPI.getSource('constructor', 'secret')).toBe('built-in');
      expect(
        PluginSettingsAPI.getClusterSetting('constructor', 'secret', 'constructor')
      ).toBeUndefined();
    });

    it('does not read inherited display modes', () => {
      vi.spyOn(store, 'getState').mockReturnValue({
        adminSettings: {
          ...initialAdminSettingsState,
          display: Object.create({ 'plugins.constructor.secret': 'hidden' }),
        },
      } as ReturnType<typeof store.getState>);

      expect(PluginSettingsAPI.isHidden('constructor', 'secret')).toBe(false);
      expect(PluginSettingsAPI.isDisabled('constructor', 'secret')).toBe(false);
    });
  });

  describe('ancestor and nested $display / $clusterDefined enforcement', () => {
    it('enforces parent and plugin-root $clusterDefined restrictions and allowances recursively', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: { settingsSchema: { type: 'object' } },
          },
        ])
      );

      // Parent $clusterDefined: [] blocks disallowed cluster overrides and injected keys even when global is ['*'].
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: { api: { endpoint: 'https://corp.internal', timeout: 30 } },
          },
        },
        display: { [`plugins.${PLUGIN}.api`]: 'disabled' },
        clusterDefinedSettings: ['*'],
        clusterDefined: { [`plugins.${PLUGIN}.api`]: [] },
      });
      store.dispatch(
        setClusterSettings({
          dev: {
            plugins: {
              [PLUGIN]: { api: { endpoint: 'https://evil.example', injected: true } },
            },
          },
        })
      );

      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'dev' })).toMatchObject({
        valid: true,
        value: { api: { endpoint: 'https://corp.internal', timeout: 30 } },
      });

      // Global [] with parent $clusterDefined: ['prod'] allows prod overrides on nested properties.
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: { api: { endpoint: 'https://corp.internal', timeout: 30 } },
          },
        },
        clusterDefinedSettings: [],
        clusterDefined: { [`plugins.${PLUGIN}.api`]: ['prod'] },
      });
      store.dispatch(
        setClusterSettings({
          prod: {
            plugins: {
              [PLUGIN]: { api: { endpoint: 'https://prod.internal', timeout: 60 } },
            },
          },
        })
      );
      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'prod' })).toMatchObject({
        valid: true,
        value: { api: { endpoint: 'https://prod.internal', timeout: 60 } },
      });
    });

    it('blocks non-object cluster overrides from wiping nested $clusterDefined restrictions', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: { settingsSchema: { type: 'object' } },
          },
        ])
      );
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: { api: { endpoint: 'https://corp.internal', timeout: 30 } },
          },
        },
        clusterDefinedSettings: ['*'],
        clusterDefined: { [`plugins.${PLUGIN}.api.endpoint`]: [] },
      });
      store.dispatch(
        setClusterSettings({
          dev: {
            plugins: {
              [PLUGIN]: { api: 'clobbered-non-object' },
            },
          },
        })
      );

      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'dev' })).toMatchObject({
        valid: true,
        value: { api: { endpoint: 'https://corp.internal', timeout: 30 } },
      });
      expect(PluginSettingsAPI.get(PLUGIN, 'api', 'dev')).toEqual({
        endpoint: 'https://corp.internal',
        timeout: 30,
      });
      expect(PluginSettingsAPI.getSource(PLUGIN, 'api', 'dev')).toBe('default');
    });

    it('reports recursive administrator locks as the source of discarded parent values', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: {
              settingsSchema: {
                type: 'object',
                properties: {
                  api: {
                    type: 'object',
                    properties: { endpoint: { type: 'string' } },
                  },
                },
              },
            },
          },
        ])
      );
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: { api: null } }));
      setAdmin({
        defaults: {
          plugins: { [PLUGIN]: { api: { endpoint: 'https://corp.internal' } } },
        },
        display: { [`plugins.${PLUGIN}.api.endpoint`]: 'disabled' },
      });

      expect(PluginSettingsAPI.get(PLUGIN, 'api')).toEqual({
        endpoint: 'https://corp.internal',
      });
      expect(PluginSettingsAPI.getSource(PLUGIN, 'api')).toBe('disabled');
    });

    it('prefers a hidden child lock over an inherited disabled lock', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: {
              settingsSchema: {
                type: 'object',
                properties: {
                  api: {
                    type: 'object',
                    properties: { endpoint: { type: 'string' } },
                  },
                },
              },
            },
          },
        ])
      );
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { api: { endpoint: 'https://corp.internal' } } } },
        display: {
          [`plugins.${PLUGIN}.api`]: 'disabled',
          [`plugins.${PLUGIN}.api.endpoint`]: 'hidden',
        },
      });

      expect(PluginSettingsAPI.getSource(PLUGIN, 'api')).toBe('hidden');
      expect(PluginSettingsAPI.isHidden(PLUGIN, 'api', 'endpoint')).toBe(true);
    });

    it('enforces plugin-root and nested locks consistently in get, isDisabled, isHidden, and getValidated', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: { settingsSchema: { type: 'object' } },
          },
        ])
      );

      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: { endpoint: 'https://corp.internal' },
          },
        },
        display: { [`plugins.${PLUGIN}`]: 'disabled' },
        clusterDefinedSettings: ['*'],
        clusterDefined: { [`plugins.${PLUGIN}`]: [] },
      });
      store.dispatch(
        setPluginConfig({ configKey: PLUGIN, payload: { endpoint: 'https://user.example' } })
      );
      store.dispatch(
        setClusterSettings({
          dev: { plugins: { [PLUGIN]: { endpoint: 'https://evil-cluster.example' } } },
        })
      );

      expect(PluginSettingsAPI.isDisabled(PLUGIN, 'endpoint')).toBe(true);
      expect(PluginSettingsAPI.get(PLUGIN, 'endpoint', 'dev')).toBe('https://corp.internal');
      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'dev' })).toMatchObject({
        valid: true,
        value: { endpoint: 'https://corp.internal' },
      });

      // Nested lock inside an object returned by PluginSettingsAPI.get.
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: { api: { endpoint: 'https://corp.internal', timeout: 30 } },
          },
        },
        display: { [`plugins.${PLUGIN}.api.endpoint`]: 'disabled' },
        clusterDefinedSettings: ['*'],
        clusterDefined: { [`plugins.${PLUGIN}.api.endpoint`]: [] },
      });
      store.dispatch(
        setPluginConfig({
          configKey: PLUGIN,
          payload: { api: { endpoint: 'https://evil-user.example', timeout: 1 } },
        })
      );
      store.dispatch(
        setClusterSettings({
          dev: {
            plugins: {
              [PLUGIN]: { api: { endpoint: 'https://evil-cluster.example', timeout: 5 } },
            },
          },
        })
      );

      expect(PluginSettingsAPI.get(PLUGIN, 'api', 'dev')).toEqual({
        endpoint: 'https://corp.internal',
        timeout: 1,
      });
      expect(Object.getPrototypeOf(PluginSettingsAPI.get(PLUGIN, 'api', 'dev'))).toBe(
        Object.prototype
      );
    });

    it('preserves authorized non-object cluster overrides when a nested child only has a $display lock', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: { settingsSchema: { type: 'object' } },
          },
        ])
      );
      setAdmin({
        defaults: {
          plugins: {
            [PLUGIN]: { endpoint: { url: 'https://default.example' } },
          },
        },
        display: { [`plugins.${PLUGIN}.endpoint.url`]: 'disabled' },
        clusterDefinedSettings: ['*'],
      });
      store.dispatch(
        setClusterSettings({
          prod: { plugins: { [PLUGIN]: { endpoint: null } } },
        })
      );

      expect(PluginSettingsAPI.get(PLUGIN, 'endpoint', 'prod')).toBeNull();
      expect(PluginSettingsAPI.getValidated(PLUGIN, { clusterName: 'prod' })).toMatchObject({
        valid: true,
        value: { endpoint: null },
      });
    });

    it('rejects malformed non-object persisted plugin roots instead of merging as empty, while ignoring corrupted user storage when root is admin-locked', () => {
      store.dispatch(
        setPluginSettings([
          {
            name: PLUGIN,
            isLoaded: true,
            description: '',
            homepage: '',
            headlamp: {
              settingsSchema: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean', default: true },
                },
              },
            },
          },
        ])
      );

      // Absent config merges as empty and receives schema defaults.
      expect(PluginSettingsAPI.getValidated<{ enabled: boolean }>(PLUGIN)).toMatchObject({
        valid: true,
        value: { enabled: true },
      });

      // Malformed present roots (null, array, primitive) return a validation diagnostic.
      for (const malformed of [null, [], 'invalid', 42, false]) {
        store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: malformed as any }));
        expect(PluginSettingsAPI.getValidated<{ enabled: boolean }>(PLUGIN)).toMatchObject({
          valid: false,
          errors: [
            {
              keyword: 'type',
              instancePath: '',
              params: { type: 'object' },
            },
          ],
        });
      }

      // Admin-locked plugin root ignores corrupted user storage.
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { enabled: false } } },
        display: { [`plugins.${PLUGIN}`]: 'disabled' },
      });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: null as any }));
      expect(PluginSettingsAPI.getValidated<{ enabled: boolean }>(PLUGIN)).toMatchObject({
        valid: true,
        value: { enabled: false },
      });

      // Malformed cluster root for an allowed cluster is rejected.
      setAdmin({
        defaults: { plugins: { [PLUGIN]: { enabled: true } } },
        clusterDefinedSettings: ['prod'],
      });
      store.dispatch(setPluginConfig({ configKey: PLUGIN, payload: undefined as any }));
      store.dispatch(setClusterSettings({ prod: { plugins: { [PLUGIN]: null } } }));
      expect(
        PluginSettingsAPI.getValidated<{ enabled: boolean }>(PLUGIN, { clusterName: 'prod' })
      ).toMatchObject({
        valid: false,
        errors: [
          {
            keyword: 'type',
            instancePath: '',
            params: { type: 'object' },
          },
        ],
      });
    });

    it('does not throw in useValidated when plugins or adminSettings slices are absent from the Redux store', () => {
      const emptyStore = configureStore({ reducer: {} });
      const emptyWrapper = ({ children }: { children: ReactNode }) =>
        createElement(Provider, { store: emptyStore, children });

      const { result: emptyResult } = renderHook(
        () => PluginSettingsAPI.useValidated<{ enabled: boolean }>(PLUGIN),
        { wrapper: emptyWrapper }
      );
      expect(emptyResult.current).toMatchObject({
        valid: false,
        errors: [{ keyword: 'schema' }],
      });

      const pluginsOnlyStore = configureStore({
        reducer: {
          plugins: () => ({
            pluginSettings: [
              {
                name: PLUGIN,
                isLoaded: true,
                description: '',
                homepage: '',
                headlamp: {
                  settingsSchema: {
                    type: 'object',
                    properties: { enabled: { type: 'boolean', default: true } },
                  },
                },
              },
            ],
          }),
        },
      });
      const pluginsOnlyWrapper = ({ children }: { children: ReactNode }) =>
        createElement(Provider, { store: pluginsOnlyStore, children });

      const { result: partialResult } = renderHook(
        () => PluginSettingsAPI.useValidated<{ enabled: boolean }>(PLUGIN),
        { wrapper: pluginsOnlyWrapper }
      );
      expect(partialResult.current).toMatchObject({
        valid: true,
        value: { enabled: true },
      });
    });
  });

  it('rejects malformed administrator roots with a type diagnostic', () => {
    setSchema({
      type: 'object',
      properties: { enabled: { type: 'boolean', default: true } },
    });

    for (const malformed of [null, [], 'invalid', 42, false]) {
      setAdmin({ defaults: { plugins: { [PLUGIN]: malformed as any } } });
      expect(PluginSettingsAPI.getValidated(PLUGIN)).toMatchObject({
        valid: false,
        errors: [{ keyword: 'type', instancePath: '' }],
      });
    }
  });
});
