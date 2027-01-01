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

import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import { PluginInfo, setPluginSettings } from '../../../plugin/pluginsSlice';
import { HeadlampEventType } from '../../../redux/headlampEventSlice';
import store from '../../../redux/stores/store';
import { initialAdminSettingsState, setAdminSettings } from '../../../settings/adminSettingsSlice';
import { resolveSettingValue } from '../../../settings/settingsResolution';
import { recordHeadlampEvents, TestContext } from '../../../test';
import PluginSettingsDetails, { PluginSettingsDetailsPure } from './PluginSettingsDetails';

const { mockPush, mockIsElectronRef } = vi.hoisted(() => ({
  mockPush: vi.fn(),
  mockIsElectronRef: { current: false },
}));

vi.mock('react-router-dom', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useHistory: () => ({ push: mockPush }),
  };
});

vi.mock('../../../helpers/isElectron', () => ({
  isElectron: () => mockIsElectronRef.current,
}));

const theme = createMuiTheme({ name: 'Light', base: 'light' });

const plugin: PluginInfo = {
  name: 'my-plugin',
  description: 'A plugin',
  isEnabled: true,
  isCompatible: true,
  isLoaded: true,
  type: 'user',
  homepage: '',
};

describe('PluginSettingsDetails metadata', () => {
  it.each(['@headlamp-k8s/my-plugin', 'my-plugin'])(
    'shows publisher metadata only for scoped plugin names: %s',
    name => {
      render(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsDetailsPure plugin={{ ...plugin, name }} onDelete={() => {}} />
          </ThemeProvider>
        </TestContext>
      );

      if (name.startsWith('@')) {
        expect(screen.getByText('Published by headlamp-k8s')).toBeVisible();
      } else {
        expect(screen.queryByText(/Published by/)).not.toBeInTheDocument();
      }
    }
  );

  it('generates and validates a form from the package settings schema', async () => {
    const onSave = vi.fn();
    const schemaPlugin: PluginInfo = {
      ...plugin,
      headlamp: {
        settingsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            endpoint: {
              type: 'string',
              title: 'Endpoint',
              format: 'uri',
              errorMessage: { format: 'Enter a valid endpoint' },
            },
            enabled: { type: 'boolean', title: 'Enabled', default: true },
          },
          required: ['endpoint'],
        },
      },
    };

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ legacySetting: 'remove me' }}
            plugin={schemaPlugin}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('checkbox', { name: 'Enabled' })).toBeChecked();
    expect(screen.getByText('Preview')).toBeVisible();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();

    await userEvent.type(screen.getByRole('textbox', { name: 'Endpoint' }), 'not-a-url');
    expect(await screen.findByText('Enter a valid endpoint')).toBeVisible();
    expect(save).toBeDisabled();

    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Endpoint' }), 'https://example.com');
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({
      endpoint: 'https://example.com',
    });
  });

  it('does not persist schema defaults while saving an unrelated user edit', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://old.example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    endpoint: { type: 'string', title: 'Endpoint' },
                    retries: { type: 'integer', title: 'Retries', default: 3 },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('spinbutton', { name: 'Retries' })).toHaveValue(3);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Endpoint' }),
      'https://new.example.com'
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    const saved = onSave.mock.calls[0][0];
    expect(saved).toEqual({ endpoint: 'https://new.example.com' });
    expect(
      resolveSettingValue(
        'plugins.my-plugin.retries',
        saved.retries,
        3,
        {
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: { 'plugins.my-plugin.retries': ['prod'] },
          sources: {},
          clusterSettings: { prod: { plugins: { 'my-plugin': { retries: 9 } } } },
          clusterSettingsReady: {},
          clusterSettingsRevision: 0,
        },
        'prod'
      )
    ).toEqual({ value: 9, source: 'cluster' });
  });

  it.each([false, undefined])(
    'preserves prototype-named defaults with additionalProperties=%s',
    async additionalProperties => {
      const onSave = vi.fn();
      const schemaPlugin: PluginInfo = {
        ...plugin,
        headlamp: {
          settingsSchema: {
            type: 'object',
            additionalProperties,
            properties: JSON.parse(
              '{"constructor":{"type":"string","default":"constructor value"},"toString":{"type":"string","default":"toString value"},"__proto__":{"type":"string","default":"prototype value"},"__headlamp_proto__":{"type":"string","default":"token value"},"__headlamp_proto____":{"type":"string","default":"token suffix value"}}'
            ),
          },
        },
      };

      render(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsDetailsPure plugin={schemaPlugin} onSave={onSave} onDelete={() => {}} />
          </ThemeProvider>
        </TestContext>
      );

      for (const [name, value] of [
        ['constructor', 'constructor value'],
        ['toString', 'toString value'],
        ['__proto__', 'prototype value'],
        ['__headlamp_proto__', 'token value'],
        ['__headlamp_proto____', 'token suffix value'],
      ]) {
        expect(await screen.findByRole('textbox', { name })).toHaveValue(value);
        expect(screen.getByRole('textbox', { name })).toHaveAttribute('aria-invalid', 'false');
      }

      const save = screen.getByRole('button', { name: 'Save' });
      expect(save).toBeDisabled();
      const constructorField = screen.getByRole('textbox', { name: 'constructor' });
      await userEvent.clear(constructorField);
      await userEvent.type(constructorField, 'updated constructor value');
      await waitFor(() => expect(save).toBeEnabled());
      await userEvent.click(save);

      expect(onSave).toHaveBeenCalledWith({
        constructor: 'updated constructor value',
      });
    }
  );

  it('preserves boolean and pattern-matched values when saving a closed schema', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{
              endpoint: 'https://old.example.com',
              label: 'old label',
              header_accept: 'application/json',
            }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    endpoint: { type: 'string', title: 'Endpoint' },
                    label: true,
                  },
                  patternProperties: {
                    '^header_': { type: 'string' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Endpoint' }),
      'https://new.example.com'
    );
    await userEvent.clear(screen.getByRole('textbox', { name: 'label' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'label' }), 'new label');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({
      endpoint: 'https://new.example.com',
      label: 'new label',
      header_accept: 'application/json',
    });
  });

  it('does not persist hidden or disabled additional settings', async () => {
    const onSave = vi.fn();
    const adminSettings = {
      ...store.getState().adminSettings,
      defaults: {},
      display: {
        'plugins.my-plugin.hiddenExtra': 'hidden' as const,
        'plugins.my-plugin.disabledExtra': 'disabled' as const,
      },
    };
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{
              endpoint: 'https://old.example.com',
              hiddenExtra: 'hidden value',
              disabledExtra: 'disabled value',
              retainedExtra: 'retained value',
            }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    endpoint: { type: 'string', title: 'Endpoint' },
                  },
                },
              },
            }}
            adminSettings={adminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const endpoint = screen.getByRole('textbox', { name: 'Endpoint' });
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://new.example.com');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({
      endpoint: 'https://new.example.com',
      retainedExtra: 'retained value',
    });
  });

  it('keeps using a registered settings component when a schema is also present', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: { generated: { type: 'string' } },
                },
              },
              settingsComponent: <div>Legacy settings</div>,
            }}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('Legacy settings')).toBeVisible();
    expect(screen.queryByText('Preview')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'generated' })).not.toBeInTheDocument();
  });

  it('does not gate custom settings saves on generated-form validity', async () => {
    const onSave = vi.fn();
    const renderSettings = (pluginInfo: PluginInfo) => (
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{}}
            plugin={pluginInfo}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );
    const { rerender } = render(
      renderSettings({
        ...plugin,
        headlamp: {
          settingsSchema: {
            type: 'object',
            required: ['generated'],
            properties: { generated: { type: 'string' } },
          },
        },
      })
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());

    rerender(
      renderSettings({
        ...plugin,
        displaySettingsComponentWithSaveButton: true,
        settingsComponent: ({ data, onDataChange }: any) => (
          <button onClick={() => onDataChange({ ...data, custom: 'updated' })}>
            Update custom setting
          </button>
        ),
      })
    );
    await userEvent.click(screen.getByRole('button', { name: 'Update custom setting' }));

    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ custom: 'updated' });
  });

  it('associates boolean validation errors with the checkbox', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  required: ['enabled'],
                  properties: { enabled: { type: 'boolean', title: 'Enabled' } },
                },
              },
            }}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    const helperText = document.getElementById(enabled.getAttribute('aria-describedby')!);

    expect(helperText).toHaveTextContent("must have required property 'enabled'");
  });

  it('shows invalid schema errors without enabling Save', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: { broken: { type: 'not-a-json-schema-type' } },
                },
              },
            }}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText(/schema is invalid/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('renders schema diagnostics for a null property definition', () => {
    expect(() =>
      render(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsDetailsPure
              plugin={{
                ...plugin,
                headlamp: {
                  settingsSchema: {
                    type: 'object',
                    properties: { broken: null },
                  },
                },
              }}
              onSave={vi.fn()}
              onDelete={() => {}}
            />
          </ThemeProvider>
        </TestContext>
      )
    ).not.toThrow();

    expect(screen.getByText(/schema is invalid/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('validates admin-controlled fields with the effective value and removes stale overrides', async () => {
    store.dispatch(
      setAdminSettings({
        defaults: { plugins: { 'my-plugin': { endpoint: 'https://admin.example.com' } } },
        display: { 'plugins.my-plugin.endpoint': 'disabled' },
        clusterDefinedSettings: [],
        clusterDefined: {},
      })
    );
    const onSave = vi.fn();

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'invalid stale value', label: 'old' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['endpoint'],
                  properties: {
                    endpoint: { type: 'string', format: 'uri', title: 'Endpoint' },
                    label: { type: 'string', title: 'Label' },
                  },
                },
              },
            }}
            adminSettings={store.getState().adminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('textbox', { name: 'Endpoint' })).toHaveValue(
      'https://admin.example.com'
    );
    await userEvent.clear(screen.getByRole('textbox', { name: 'Label' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Label' }), 'new');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({ label: 'new' });
    store.dispatch(
      setAdminSettings({
        defaults: {},
        display: {},
        clusterDefinedSettings: [],
        clusterDefined: {},
      })
    );
  });

  it('includes administrator default keys in root schema validation', async () => {
    const onSave = vi.fn();
    const adminSettings = {
      ...initialAdminSettingsState,
      defaults: {
        plugins: {
          'my-plugin': {
            header_accept: 'application/json',
          },
        },
      },
    };

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://old.example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  minProperties: 2,
                  properties: {
                    endpoint: { type: 'string', title: 'Endpoint' },
                  },
                  patternProperties: {
                    '^header_': { type: 'string' },
                  },
                },
              },
            }}
            adminSettings={adminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const endpoint = screen.getByRole('textbox', { name: 'Endpoint' });
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://new.example.com');
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({ endpoint: 'https://new.example.com' });
  });

  it('keeps undeclared administrator defaults visible to schema validation', () => {
    const onSave = vi.fn();
    const adminSettings = {
      ...initialAdminSettingsState,
      defaults: {
        plugins: {
          'my-plugin': {
            endpoint: 'https://admin.example.com',
            unexpected: true,
          },
        },
      },
    };

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://user.example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    endpoint: { type: 'string', format: 'uri', title: 'Endpoint' },
                  },
                },
              },
            }}
            adminSettings={adminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('unsets an optional constrained string and keeps cleared numeric defaults editable', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://example.com', retries: 5 }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    endpoint: { type: 'string', format: 'uri', title: 'Endpoint' },
                    retries: { type: 'integer', default: 3, title: 'Retries' },
                    enabled: {
                      type: 'boolean',
                      title: 'Enabled',
                      description: 'Enable this integration',
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('Enable this integration')).toBeVisible();
    const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
    expect(document.getElementById(enabled.getAttribute('aria-describedby')!)).toHaveTextContent(
      'Enable this integration'
    );
    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    const retries = screen.getByRole('spinbutton', { name: 'Retries' });
    await userEvent.clear(retries);
    expect(retries).toHaveValue(null);
    await userEvent.type(retries, '7');
    expect(retries).toHaveValue(7);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({ retries: 7 });
  });

  it('resets an optional string to its inherited default while preserving explicit empty text', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ label: 'Custom label' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', title: 'Label', default: 'Default label' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const label = screen.getByRole('textbox', { name: 'Label' });
    await userEvent.clear(label);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenLastCalledWith({ label: '' });

    await userEvent.click(screen.getByRole('button', { name: 'Reset to default: Label' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenLastCalledWith({});
    expect(label).toHaveValue('Default label');
  });

  it('exposes distinct reset labels for optional boolean fields and resets only the selected field', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ featureA: true, featureB: false }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    featureA: { type: 'boolean', title: 'Feature A' },
                    featureB: { type: 'boolean', title: 'Feature B' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const resetFeatureA = screen.getByRole('button', { name: 'Reset to default: Feature A' });
    const resetFeatureB = screen.getByRole('button', { name: 'Reset to default: Feature B' });
    expect(resetFeatureA).toBeInTheDocument();
    expect(resetFeatureB).toBeInTheDocument();

    await userEvent.click(resetFeatureA);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenLastCalledWith({ featureB: false });
    expect(screen.getByRole('checkbox', { name: 'Feature A' })).not.toBeChecked();
  });

  it('can reset an optional schema-false field rendered as text', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ legacy: 'invalid saved value' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: { legacy: false },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('button', { name: 'Reset to default: legacy' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({});
  });

  it('edits singleton and nullable integer arrays as bounded numbers', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ retries: 1, timeout: null }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    retries: {
                      type: ['integer'],
                      title: 'Retries',
                      minimum: -2,
                      maximum: 2,
                    },
                    timeout: {
                      type: ['integer', 'null'],
                      title: 'Timeout',
                      minimum: 0,
                      maximum: 4,
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const retries = screen.getByRole('spinbutton', { name: 'Retries' });
    const timeout = screen.getByRole('spinbutton', { name: 'Timeout' });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(timeout).toHaveValue(null);
    expect(timeout).toHaveAttribute('aria-invalid', 'false');

    await userEvent.clear(retries);
    await userEvent.type(retries, '-3');
    expect(retries).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    await userEvent.clear(retries);
    await userEvent.type(retries, '-2');
    await waitFor(() => expect(retries).toHaveAttribute('aria-invalid', 'false'));

    await userEvent.type(timeout, '-1');
    expect(timeout).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    await userEvent.clear(timeout);
    await userEvent.type(timeout, '5');
    expect(timeout).toHaveAttribute('aria-invalid', 'true');
    await userEvent.clear(timeout);
    await userEvent.type(timeout, '4');
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({ retries: -2, timeout: 4 });
  });

  it('validates an explicit null administrator default instead of using the schema default', () => {
    const adminSettings = {
      defaults: { plugins: { 'my-plugin': { retries: null } } },
      display: {},
      clusterDefinedSettings: [],
      clusterDefined: {},
      sources: {},
      clusterSettings: {},
      clusterSettingsReady: {},
      clusterSettingsRevision: 0,
    };
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: { retries: { type: 'integer', default: 3 } },
                },
              },
            }}
            adminSettings={adminSettings}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('spinbutton', { name: 'retries' })).toHaveValue(null);
    expect(screen.getByRole('spinbutton', { name: 'retries' })).toHaveAttribute(
      'aria-invalid',
      'true'
    );
  });

  it('reports malformed administrator plugin roots and keeps the generated form invalid', async () => {
    const onSave = vi.fn();
    const adminSettings = {
      ...initialAdminSettingsState,
      defaults: { plugins: { 'my-plugin': null } },
    };
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://old.example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    endpoint: { type: 'string', format: 'uri', title: 'Endpoint' },
                  },
                },
              },
            }}
            adminSettings={adminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(
      screen.getByText('Admin settings for plugin "my-plugin" must be an object')
    ).toBeVisible();
    const endpoint = screen.getByRole('textbox', { name: 'Endpoint' });
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://new.example.com');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('uses the application locale for the generated enum default', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'de',
      fallbackLng: 'en',
      nsSeparator: '|',
      keySeparator: false,
      resources: { de: { translation: { Default: 'Standard' } } },
    });
    render(
      <I18nextProvider i18n={i18n}>
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsDetailsPure
              config={{ mode: 'auto' }}
              plugin={{
                ...plugin,
                headlamp: {
                  settingsSchema: {
                    type: 'object',
                    properties: { mode: { title: 'Mode', enum: ['auto', 'manual'] } },
                  },
                },
              }}
              onSave={vi.fn()}
              onDelete={() => {}}
            />
          </ThemeProvider>
        </TestContext>
      </I18nextProvider>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'Mode' }));
    expect(screen.getByRole('option', { name: 'Standard' })).toBeVisible();
    expect(screen.getByRole('option', { name: 'auto' })).toBeVisible();
  });

  it('allows clearing an optional enum to return to administrator or plugin defaults', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ mode: 'auto' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { mode: { type: 'string', enum: ['auto', 'manual'] } },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'mode' }));
    await userEvent.click(screen.getByRole('option', { name: 'Default' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('distinguishes an empty enum choice from an optional enum default', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ mode: '' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    mode: {
                      type: 'string',
                      enum: ['', 'auto'],
                      enumNames: ['None', 'Auto'],
                      title: 'Mode',
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'Mode' }));
    expect(screen.getByRole('option', { name: 'None' })).toBeVisible();
    await userEvent.click(screen.getByRole('option', { name: 'Default' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('persists an empty string selected through an enum token', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ mode: 'auto' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    mode: {
                      type: 'string',
                      enum: ['', 'auto'],
                      enumNames: ['None', 'Auto'],
                      title: 'Mode',
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'Mode' }));
    await userEvent.click(screen.getByRole('option', { name: 'None' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({ mode: '' });
  });

  it('allows resetting an optional boolean to plugin defaults', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ enabled: true }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    enabled: { type: 'boolean', title: 'Enabled', default: false },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('checkbox', { name: 'Enabled' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Reset to default: Enabled' }));
    expect(screen.getByRole('checkbox', { name: 'Enabled' })).not.toBeChecked();
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('preserves null in a nullable numeric enum', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ retries: 1 }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    retries: {
                      type: ['integer', 'null'],
                      enum: [1, null],
                      title: 'Retries',
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'Retries' }));
    await userEvent.click(screen.getByRole('option', { name: 'null' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({ retries: null });
  });

  it('preserves literal enum values that previously represented null', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ mode: null }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    mode: {
                      type: ['string', 'null'],
                      enum: ['__headlamp_null_enum_value__', null],
                      title: 'Mode',
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'Mode' }));
    await userEvent.click(screen.getByRole('option', { name: '__headlamp_null_enum_value__' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({ mode: '__headlamp_null_enum_value__' });
  });

  it.each([
    { name: 'string', options: ['auto', 'manual'], currentValue: 'auto' },
    { name: 'numeric', options: [1, 2], currentValue: 1 },
  ])('allows clearing an untyped optional $name enum', async ({ options, currentValue }) => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ mode: currentValue }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { mode: { enum: options } },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.click(screen.getByRole('combobox', { name: 'mode' }));
    await userEvent.click(screen.getByRole('option', { name: 'Default' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('unsets an optional URI when other required fields are missing', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string', title: 'Name' },
                    endpoint: { type: 'string', format: 'uri', title: 'Endpoint' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'example');
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({ name: 'example' });
  });

  it('unsets an optional string reference using the root schema context', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  definitions: {
                    endpoint: { type: 'string', format: 'uri' },
                  },
                  properties: {
                    endpoint: { $ref: '#/definitions/endpoint' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.clear(screen.getByRole('textbox', { name: 'endpoint' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('unsets an optional URI property containing a slash', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ 'api/endpoint': 'https://example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    'api/endpoint': { type: 'string', format: 'uri', title: 'Endpoint' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('unsets an optional empty string rejected by a root constraint', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { endpoint: { type: 'string', title: 'Endpoint' } },
                  not: {
                    required: ['endpoint'],
                    properties: { endpoint: { const: '' } },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    await userEvent.clear(screen.getByRole('textbox', { name: 'Endpoint' }));
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);

    expect(onSave).toHaveBeenCalledWith({});
  });

  it('shows the managed value when a cleared field becomes administrator-disabled', async () => {
    const onSave = vi.fn();
    const resetAdminSettings = () =>
      store.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: [],
          clusterDefined: {},
        })
      );
    resetAdminSettings();

    const renderSettings = () => (
      <TestContext store={store}>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://user.example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    endpoint: { type: 'string', default: 'https://default.example.com' },
                  },
                },
              },
            }}
            adminSettings={store.getState().adminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );
    const { rerender } = render(renderSettings());

    const endpoint = screen.getByRole('textbox', { name: 'endpoint' });
    await userEvent.clear(endpoint);
    expect(endpoint).toHaveValue('');

    store.dispatch(
      setAdminSettings({
        defaults: { plugins: { 'my-plugin': { endpoint: 'https://admin.example.com' } } },
        display: { 'plugins.my-plugin.endpoint': 'disabled' },
        clusterDefinedSettings: [],
        clusterDefined: {},
      })
    );
    rerender(renderSettings());

    await waitFor(() => {
      expect(endpoint).toBeDisabled();
      expect(endpoint).toHaveValue('https://admin.example.com');
    });
    resetAdminSettings();
  });

  it('recompiles a refreshed schema that reuses its id', () => {
    const renderPlugin = (title: string): PluginInfo => ({
      ...plugin,
      headlamp: {
        settingsSchema: {
          $id: 'https://example.com/settings.schema.json',
          type: 'object',
          required: ['endpoint'],
          properties: { endpoint: { type: 'string', title } },
        },
      },
    });
    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={renderPlugin('Old endpoint')}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={renderPlugin('New endpoint')}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('textbox', { name: 'New endpoint' })).toBeVisible();
    expect(screen.queryByText(/schema with key or id already exists/i)).not.toBeInTheDocument();
  });

  it('validates cleared schema defaults using the same value as the save payload', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ enabled: true, retries: 6 }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    enabled: { type: 'boolean', default: false },
                    retries: { type: 'integer', default: 3 },
                  },
                  if: { properties: { enabled: { const: true } } },
                  then: {
                    properties: { retries: { minimum: 5 } },
                    required: ['retries'],
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const retries = screen.getByRole('spinbutton', { name: 'retries' });
    await userEvent.clear(retries);

    expect(retries).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.type(retries, '7');
    expect(retries).toHaveValue(7);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ enabled: true, retries: 7 });
  });

  it('uses prop-supplied adminSettings without reading the global store and resolves ref field metadata', async () => {
    const onSave = vi.fn();
    const propAdminSettings = {
      defaults: {
        plugins: {
          'my-plugin': {
            secret: 'locked-admin',
            mode: 'auto',
          },
        },
      },
      display: {
        'plugins.my-plugin.secret': 'hidden' as const,
        'plugins.my-plugin.mode': 'disabled' as const,
        'plugins.my-plugin.header_x': 'disabled' as const,
      },
      clusterDefinedSettings: {},
      clusterDefined: {},
      sources: {},
      clusterSettings: {},
      clusterSettingsReady: {},
      clusterSettingsRevision: 0,
    };

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ secret: 'user-secret', mode: 'manual', header_x: 'user-locked' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  additionalProperties: false,
                  definitions: {
                    modeDef: {
                      type: 'string',
                      title: 'Operation Mode',
                      enum: ['auto', 'manual'],
                      enumNames: ['Automatic', 'Manual'],
                    },
                  },
                  properties: {
                    secret: { type: 'string', title: 'Hidden Secret' },
                    mode: { $ref: '#/definitions/modeDef' },
                    endpoint: { type: 'string', title: 'Endpoint' },
                  },
                  patternProperties: {
                    '^header_': { type: 'string' },
                  },
                },
              },
            }}
            adminSettings={propAdminSettings}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByLabelText('Hidden Secret')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Operation Mode' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('combobox', { name: 'Operation Mode' })).toHaveTextContent('Automatic');

    await userEvent.type(screen.getByRole('textbox', { name: 'Endpoint' }), 'https://ok.test');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ endpoint: 'https://ok.test' });
  });

  it('surfaces errors for undeclared Object.prototype keys in the alert list', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={JSON.parse('{"constructor":"not-a-number"}')}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {},
                  additionalProperties: { type: 'number' },
                },
              },
            }}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/must be number/i);
  });

  it('renders the schema form with validation errors for boolean false schemas', () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{}}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: false,
              },
            }}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('supports setting required nullable integer and boolean fields to null', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ timeout: 5, flag: true }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  required: ['timeout', 'flag'],
                  properties: {
                    timeout: { type: ['integer', 'null'], title: 'Timeout' },
                    flag: { type: ['boolean', 'null'], title: 'Flag' },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const timeout = screen.getByRole('spinbutton', { name: /Timeout/ });
    await userEvent.clear(timeout);
    await userEvent.click(screen.getByRole('combobox', { name: /Flag/ }));
    await userEvent.click(screen.getByRole('option', { name: 'null' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ timeout: null, flag: null });
  });

  it('enforces plugin-root $display locks in the schema form and does not read inherited Object.prototype values', () => {
    const lockedAdmin = {
      defaults: {
        plugins: {
          'my-plugin': {
            endpoint: 'https://locked.example.com',
          },
        },
      },
      display: {
        'plugins.my-plugin': 'disabled' as const,
      },
      clusterDefinedSettings: {},
      clusterDefined: {},
      sources: {},
      clusterSettings: {},
      clusterSettingsReady: {},
      clusterSettingsRevision: 0,
    };

    const { unmount } = render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ endpoint: 'https://user.example.com' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    endpoint: { type: 'string', title: 'Endpoint' },
                  },
                },
              },
            }}
            adminSettings={lockedAdmin}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const endpoint = screen.getByRole('textbox', { name: 'Endpoint' });
    expect(endpoint).toBeDisabled();
    expect(endpoint).toHaveValue('https://locked.example.com');
    unmount();

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{}}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  type: 'object',
                  properties: {
                    constructor: { type: 'string', title: 'Constructor Field' },
                    toString: { type: 'boolean', title: 'ToString Flag' },
                  },
                },
              },
            }}
            onSave={vi.fn()}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('textbox', { name: 'Constructor Field' })).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'ToString Flag' })).not.toBeChecked();
  });

  it('resolves root $ref chains before rendering controls, required fields, descriptions, and saving', async () => {
    const onSave = vi.fn();
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ staleExtra: 'remove-me' }}
            plugin={{
              ...plugin,
              headlamp: {
                settingsSchema: {
                  $ref: '#/definitions/settingsAlias',
                  definitions: {
                    settingsAlias: { $ref: '#/definitions/settings' },
                    settings: {
                      type: 'object',
                      description: 'Configure referenced plugin settings',
                      additionalProperties: false,
                      required: ['endpoint'],
                      properties: {
                        endpoint: { $ref: '#/definitions/endpointDef' },
                      },
                    },
                    endpointDef: {
                      type: 'string',
                      format: 'uri',
                      title: 'Service Endpoint',
                    },
                  },
                },
              },
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('Configure referenced plugin settings')).toBeVisible();
    const saveButton = screen.getByRole('button', { name: 'Save' });
    expect(saveButton).toBeDisabled();

    const endpoint = screen.getByRole('textbox', { name: /Service Endpoint/ });
    await userEvent.type(endpoint, 'https://api.example.com');
    await waitFor(() => expect(saveButton).toBeEnabled());
    await userEvent.click(saveButton);

    expect(onSave).toHaveBeenCalledWith({ endpoint: 'https://api.example.com' });
  });
});

describe('PluginSettingsDetails events', () => {
  it('prefers the loaded plugin copy when the route omits :type', async () => {
    const disabledDev = {
      ...plugin,
      type: 'development' as const,
      isLoaded: false,
      description: 'disabled dev copy',
    };
    const loadedShipped = {
      ...plugin,
      type: 'shipped' as const,
      isLoaded: true,
      description: 'loaded shipped copy',
    };
    store.dispatch(setPluginSettings([disabledDev, loadedShipped]));
    const events = recordHeadlampEvents();

    render(
      <TestContext routerMap={{ name: plugin.name }}>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetails />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => {
      expect(events.filter(e => e.type === HeadlampEventType.PLUGIN_DETAILS_VIEW)).toEqual([
        { type: HeadlampEventType.PLUGIN_DETAILS_VIEW, data: { plugin: loadedShipped } },
      ]);
    });
  });

  it('dispatches PLUGIN_DETAILS_VIEW with the displayed plugin', async () => {
    store.dispatch(setPluginSettings([plugin]));
    const events = recordHeadlampEvents();

    render(
      <TestContext routerMap={{ name: plugin.name }}>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetails />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => {
      expect(events.filter(e => e.type === HeadlampEventType.PLUGIN_DETAILS_VIEW)).toEqual([
        { type: HeadlampEventType.PLUGIN_DETAILS_VIEW, data: { plugin } },
      ]);
    });
  });

  it('renders NotFound when plugin does not exist and matches by name + type when provided', () => {
    const devPlugin: PluginInfo = { ...plugin, name: 'multi-plugin', type: 'development' };
    const shippedPlugin: PluginInfo = { ...plugin, name: 'multi-plugin', type: 'shipped' };
    store.dispatch(setPluginSettings([shippedPlugin, devPlugin]));

    render(
      <TestContext routerMap={{ name: 'missing-plugin' }}>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetails />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByText(/Whoops! This page doesn't exist/)).toBeInTheDocument();

    render(
      <TestContext routerMap={{ name: 'multi-plugin', type: 'development' }}>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetails />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByText('Development')).toBeInTheDocument();
  });
});

describe('PluginSettingsDetailsPure branches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsElectronRef.current = false;
  });

  it.each([
    {
      type: 'development' as const,
      label: 'Development',
      overriddenBy: 'user' as const,
      overriddenText: 'user-installed',
    },
    {
      type: 'user' as const,
      label: 'User-installed',
      overriddenBy: 'shipped' as const,
      overriddenText: 'shipped',
    },
    {
      type: 'shipped' as const,
      label: 'Shipped',
      overriddenBy: 'development' as const,
      overriddenText: 'development',
    },
  ])(
    'renders type chip and Not Loaded banner for $type',
    ({ type, label, overriddenBy, overriddenText }) => {
      render(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsDetailsPure
              plugin={{ ...plugin, type, isLoaded: false, overriddenBy }}
              onDelete={() => {}}
            />
          </ThemeProvider>
        </TestContext>
      );

      expect(screen.getByText(label)).toBeInTheDocument();
      expect(screen.getByText('Not Loaded')).toBeInTheDocument();
      expect(screen.getByText(new RegExp(`"${overriddenText}" version`))).toBeInTheDocument();
    }
  );

  it('renders React element and function settingsComponent and handles Save/Cancel', async () => {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{ ...plugin, settingsComponent: <div>Element Settings</div> }}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByText('Element Settings')).toBeInTheDocument();

    const onSave = vi.fn();
    const SettingsComp = ({ onDataChange, data }: any) => (
      <button onClick={() => onDataChange({ ...data, updated: true })}>Change Setting</button>
    );

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            config={{ initial: true }}
            plugin={{
              ...plugin,
              settingsComponent: SettingsComp,
              displaySettingsComponentWithSaveButton: true,
            }}
            onSave={onSave}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    const saveBtn = screen.getByRole('button', { name: 'Save' });
    expect(saveBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Change Setting' }));
    expect(saveBtn).toBeEnabled();

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({ initial: true, updated: true });
      expect(mockPush).toHaveBeenCalledWith('/settings/plugins');
    });

    mockPush.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/settings/plugins');
    });
  });

  it('renders Electron folder and delete actions and confirms deletion', async () => {
    mockIsElectronRef.current = true;
    const sendSpy = vi.fn();
    (window as any).desktopApi = { send: sendSpy };
    const onDelete = vi.fn();

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{ ...plugin, folderName: 'my-plugin-folder', type: 'user' }}
            onDelete={onDelete}
          />
        </ThemeProvider>
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open Plugin Folder' }));
    expect(sendSpy).toHaveBeenCalledWith('open-plugin-folder', {
      folderName: 'my-plugin-folder',
      type: 'user',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Plugin' }));
    expect(screen.getByText('Are you sure you want to delete this plugin?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(onDelete).toHaveBeenCalledTimes(1);

    delete (window as any).desktopApi;
  });

  it('guards Electron folder actions without a desktop bridge or plugin type', () => {
    mockIsElectronRef.current = true;
    delete (window as any).desktopApi;

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{
              ...plugin,
              name: '@scope/folder-fallback',
              folderName: undefined,
              type: 'user',
            }}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open Plugin Folder' }));

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsDetailsPure
            plugin={{ ...plugin, folderName: 'missing-type', type: undefined }}
            onDelete={() => {}}
          />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.queryByRole('button', { name: 'Open Plugin Folder' })).not.toBeInTheDocument();
  });
});
