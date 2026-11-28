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
import { configureStore } from '@reduxjs/toolkit';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Base64 } from 'js-base64';
import { PropsWithChildren } from 'react';
import { useLocation } from 'react-router-dom';
import { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import { QueryResponse } from '../../../lib/k8s/api/v2/hooks';
import { KubeCondition, KubeContainer } from '../../../lib/k8s/cluster';
import ConfigMap from '../../../lib/k8s/configMap';
import Event from '../../../lib/k8s/event';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import Pod, { KubePod } from '../../../lib/k8s/pod';
import Secret from '../../../lib/k8s/secret';
import { createMuiTheme } from '../../../lib/themes';
import reducers from '../../../redux/reducers/reducers';
import { TestContext } from '../../../test';
import {
  DetailsGridContext,
  DetailsViewSectionState,
} from '../../DetailsViewSection/detailsViewSectionSlice';
import {
  buildEnvironmentVariables,
  ConditionsTable,
  ContainerEnvironmentVariables,
  ContainerInfo,
  ContainersSection,
  DataField,
  DetailsGrid,
  extractEnvVarReferences,
  SecretField,
  SectionGrid,
  VolumeMounts,
} from './Resource';

it('shows only explicitly configured container stop signals', () => {
  const { rerender } = render(
    <TestContext>
      <ThemedContext>
        <ContainerInfo
          container={{ ...container, lifecycle: { stopSignal: 'SIGUSR1' } }}
          resource={null}
        />
      </ThemedContext>
    </TestContext>
  );
  expect(screen.getByText('Stop Signal')).toBeVisible();
  expect(screen.getByText('SIGUSR1')).toBeVisible();
  rerender(
    <TestContext>
      <ThemedContext>
        <ContainerInfo container={container} resource={null} />
      </ThemedContext>
    </TestContext>
  );
  expect(screen.queryByText('Stop Signal')).not.toBeInTheDocument();
});

it('shows configured writable-cgroup and OCI seccomp options', () => {
  render(
    <TestContext>
      <ThemedContext>
        <ContainerInfo
          container={{
            ...container,
            securityContext: {
              cgroupOptions: { mountMode: 'ReadWrite' },
              seccompProfile: {
                type: 'OCI',
                oci: { ref: 'registry.example.com/security/app@sha256:abc' },
              },
            },
          }}
          resource={null}
        />
      </ThemedContext>
    </TestContext>
  );
  expect(screen.getByText('Cgroup Mount Mode')).toBeVisible();
  expect(screen.getByText('ReadWrite')).toBeVisible();
  expect(screen.getByText('Seccomp Profile')).toBeVisible();
  expect(screen.getByText('OCI: registry.example.com/security/app@sha256:abc')).toBeVisible();
});

vi.mock('@monaco-editor/react', () => ({
  default: ({
    value,
    language,
    height,
    onChange,
  }: {
    value?: string;
    language?: string;
    height?: string;
    onChange: (value: string | undefined) => void;
  }) => (
    <>
      <textarea
        aria-label="Configuration editor"
        data-language={language}
        style={{ height }}
        value={value}
        onChange={event => onChange(event.target.value)}
      />
      <button onClick={() => onChange(undefined)}>Editor loading</button>
    </>
  ),
}));

const metadata = {
  name: 'workload',
  namespace: 'default',
  uid: 'uid-1',
  creationTimestamp: '2025-01-01T00:00:00Z',
};
const container: KubeContainer = {
  name: 'app',
  image: 'nginx',
  imagePullPolicy: 'IfNotPresent',
  resources: { requests: { cpu: '250m', memory: '128Mi' } },
};
const pod: KubePod = {
  kind: 'Pod',
  metadata,
  spec: { containers: [container], nodeName: 'node-1' },
  status: { conditions: [], containerStatuses: [], phase: 'Running', startTime: '' },
};
type References = Parameters<typeof buildEnvironmentVariables>[0];
type FetchedResources = Parameters<typeof buildEnvironmentVariables>[1];

function ThemedContext({ children }: PropsWithChildren) {
  return (
    <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
      {children}
    </ThemeProvider>
  );
}

function build(
  references: References,
  secrets: FetchedResources = new Map(),
  configMaps: FetchedResources = new Map(),
  resource: KubePod = pod,
  started: string | undefined = '2025-01-02T00:00:00Z'
) {
  return buildEnvironmentVariables(references, secrets, configMaps, resource, container, started);
}

describe('ConditionsTable', () => {
  it('renders numeric timestamp zero while null and undefined updates remain missing', () => {
    const resource = {
      kind: 'Deployment',
      metadata,
      status: {
        conditions: [
          {
            type: 'Epoch',
            status: 'True',
            lastTransitionTime: '2025-01-01T00:00:00Z',
            lastUpdateTime: 0,
            lastHeartbeatTime: '2026-01-02T00:00:00Z',
          },
          {
            type: 'Null',
            status: 'True',
            lastTransitionTime: '2025-01-01T00:00:00Z',
            lastUpdateTime: null,
          },
          {
            type: 'Undefined',
            status: 'True',
            lastTransitionTime: '2025-01-01T00:00:00Z',
            lastUpdateTime: undefined,
          },
        ],
      },
    };

    render(
      <TestContext>
        <ThemedContext>
          <ConditionsTable resource={resource} />
        </ThemedContext>
      </TestContext>
    );

    const rows = screen.getAllByRole('row');
    const epochUpdateCell = within(rows[1]).getAllByRole('cell')[3];
    const nullUpdateCell = within(rows[2]).getAllByRole('cell')[3];
    const undefinedUpdateCell = within(rows[3]).getAllByRole('cell')[3];

    expect(epochUpdateCell.querySelector('p')).toHaveAttribute(
      'aria-label',
      '1970-01-01T00:00:00.000Z'
    );
    expect(nullUpdateCell).toHaveTextContent('-');
    expect(undefinedUpdateCell).toHaveTextContent('-');
  });

  it('shows a node condition heartbeat as its last update', () => {
    const resource = {
      kind: 'Node',
      metadata,
      status: {
        conditions: [
          {
            type: 'DrainInProgress',
            status: 'True',
            lastHeartbeatTime: '2026-01-02T00:00:00Z',
          },
        ],
      },
    };
    render(
      <TestContext>
        <ThemedContext>
          <ConditionsTable resource={resource} />
        </ThemedContext>
      </TestContext>
    );
    const cell = within(screen.getAllByRole('row')[1]).getAllByRole('cell')[3];
    expect(cell.querySelector('p')).toHaveAttribute('aria-label', '2026-01-02T00:00:00.000Z');
  });
});

function resourceResponse<T extends KubeObject>(
  resource: T | null,
  error: ApiError | null = null
): [T | null, ApiError | null] & QueryResponse<T, ApiError> {
  const tuple: [T | null, ApiError | null] = [resource, error];
  const response: QueryResponse<T, ApiError> = {
    data: resource,
    error,
    isError: error !== null,
    isLoading: resource === null && error === null,
    isFetching: resource === null && error === null,
    isSuccess: resource !== null && error === null,
    status: error ? 'error' : resource ? 'success' : 'pending',
  };
  return Object.assign(tuple, response);
}

describe('environment variable resolution', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['secret', 'configMap', 'secretRef', 'configMapRef'] as const)(
    'retains usable %s values when a recovery error accompanies the resource',
    type => {
      const secret = new Secret({
        kind: 'Secret',
        metadata,
        type: 'Opaque',
        data: { value: Base64.encode('cached-value') },
      });
      const configMap = new ConfigMap({
        kind: 'ConfigMap',
        metadata,
        data: { value: 'cached-value' },
      });
      const warning = new ApiError('Cannot refresh cached resource', { status: 403 });
      const variables = build(
        [{ name: 'VALUE', type, resourceName: 'cached', key: 'value', prefix: 'BULK_' }],
        new Map([['cached', { resource: secret, error: warning }]]),
        new Map([['cached', { resource: configMap, error: warning }]])
      );
      expect(variables).toHaveLength(1);
      expect(variables[0]).toMatchObject({
        value: 'cached-value',
        isError: false,
        isSecret: type.startsWith('secret'),
      });
    }
  );

  it('keeps resolved environment values with recovery warnings and clears the warnings on recovery', async () => {
    const secret = new Secret({
      kind: 'Secret',
      metadata,
      type: 'Opaque',
      data: { token: Base64.encode('cached-secret') },
    });
    const configMap = new ConfigMap({ kind: 'ConfigMap', metadata, data: { mode: 'cached-mode' } });
    const warning = new ApiError('Watch recovery failed', { status: 403 });
    const getSecret = vi.spyOn(Secret, 'useGet').mockReturnValue(resourceResponse(secret, warning));
    const getConfigMap = vi
      .spyOn(ConfigMap, 'useGet')
      .mockReturnValue(resourceResponse(configMap, warning));
    const envContainer: KubeContainer = {
      ...container,
      env: [
        { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'credentials', key: 'token' } } },
        { name: 'MODE', valueFrom: { configMapKeyRef: { name: 'settings', key: 'mode' } } },
      ],
    };
    const content = () => (
      <TestContext>
        <ThemedContext>
          <ContainerEnvironmentVariables pod={pod} container={envContainer} />
        </ThemedContext>
      </TestContext>
    );
    const view = render(content());
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(screen.getByText('cached-mode')).toBeVisible();

    getSecret.mockReturnValue(resourceResponse(secret));
    getConfigMap.mockReturnValue(resourceResponse(configMap));
    view.rerender(content());
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText('cached-mode')).toBeVisible();

    getSecret.mockReturnValue(resourceResponse<Secret>(null, warning));
    getConfigMap.mockReturnValue(resourceResponse<ConfigMap>(null, warning));
    view.rerender(content());
    await waitFor(() => expect(screen.queryByText('cached-mode')).not.toBeInTheDocument());
    expect(screen.getAllByText('Watch recovery failed')).toHaveLength(2);
  });

  it('clears resolved secret and ConfigMap values while replacement reads are pending', async () => {
    const secret = new Secret({
      kind: 'Secret',
      metadata,
      type: 'Opaque',
      data: { token: Base64.encode('old-secret') },
    });
    const configMap = new ConfigMap({
      kind: 'ConfigMap',
      metadata,
      data: { mode: 'old-mode' },
    });
    const getSecret = vi.spyOn(Secret, 'useGet').mockReturnValue(resourceResponse(secret));
    const getConfigMap = vi.spyOn(ConfigMap, 'useGet').mockReturnValue(resourceResponse(configMap));
    const envContainer: KubeContainer = {
      ...container,
      env: [
        { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'credentials', key: 'token' } } },
        { name: 'MODE', valueFrom: { configMapKeyRef: { name: 'settings', key: 'mode' } } },
      ],
    };
    const content = () => (
      <TestContext>
        <ThemedContext>
          <ContainerEnvironmentVariables pod={pod} container={envContainer} />
        </ThemedContext>
      </TestContext>
    );
    const view = render(content());
    await waitFor(() => expect(screen.getByText('old-mode')).toBeVisible());
    expect(screen.getByDisplayValue('••••••••')).toBeVisible();

    getSecret.mockReturnValue(resourceResponse<Secret>(null));
    getConfigMap.mockReturnValue(resourceResponse<ConfigMap>(null));
    view.rerender(content());

    await waitFor(() => {
      expect(screen.queryByText('old-mode')).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('••••••••')).not.toBeInTheDocument();
    });
  });

  it('shows the variables of a pending pod whose containers have no status yet', () => {
    const pendingPod = {
      ...pod,
      status: { conditions: [], phase: 'Pending', startTime: '' },
    } as unknown as KubePod;
    const envContainer: KubeContainer = {
      ...container,
      env: [{ name: 'DEMO_MODE', value: 'preview' }],
    };

    render(
      <TestContext>
        <ThemedContext>
          <ContainerEnvironmentVariables pod={pendingPod} container={envContainer} />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.getByText('DEMO_MODE')).toBeVisible();
    expect(screen.getByText('preview')).toBeVisible();
  });

  it('shows no variables for a workload, whose pod template has no pod values', () => {
    const deployment = {
      kind: 'Deployment',
      metadata,
      spec: { template: { spec: { containers: [container] } } },
    } as unknown as KubePod;
    const envContainer: KubeContainer = {
      ...container,
      env: [{ name: 'DEMO_MODE', value: 'preview' }],
    };

    render(
      <TestContext>
        <ThemedContext>
          <ContainerEnvironmentVariables pod={deployment} container={envContainer} />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.queryByText('DEMO_MODE')).not.toBeInTheDocument();
  });

  it('extracts literal, downward API and bulk references, preserving optional flags and prefixes', () => {
    const references = extractEnvVarReferences({
      ...container,
      env: [
        { name: 'MODE', value: 'production' },
        {
          name: 'NAME',
          valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.name' } },
        },
        {
          name: 'CPU',
          valueFrom: {
            resourceFieldRef: { resource: 'requests.cpu', containerName: 'app', divisor: '1m' },
          },
        },
        {
          name: 'SETTING',
          valueFrom: { configMapKeyRef: { name: 'settings', key: 'mode', optional: true } },
        },
        { name: 'EMPTY' },
      ],
      envFrom: [
        { secretRef: { name: 'credentials', optional: true }, prefix: 'SECRET_' },
        { configMapRef: { name: 'settings', optional: false }, prefix: 'CONFIG_' },
      ],
    });
    expect(references).toEqual([
      { name: 'MODE', type: 'value', value: 'production' },
      { name: 'NAME', type: 'field', fieldPath: 'metadata.name' },
      {
        name: 'CPU',
        type: 'resourceField',
        resource: 'requests.cpu',
        containerName: 'app',
        divisor: '1m',
      },
      {
        name: 'SETTING',
        type: 'configMap',
        resourceName: 'settings',
        key: 'mode',
        optional: true,
      },
      { name: 'EMPTY', type: 'value', value: '' },
      {
        name: 'credentials',
        type: 'secretRef',
        resourceName: 'credentials',
        optional: true,
        prefix: 'SECRET_',
      },
      {
        name: 'settings',
        type: 'configMapRef',
        resourceName: 'settings',
        optional: false,
        prefix: 'CONFIG_',
      },
    ]);
  });

  it('waits for unresolved references and omits optional missing resources without hiding forbidden errors', () => {
    const notFound = new ApiError('not found', { status: 404 });
    const forbidden = new ApiError('forbidden', { status: 403 });
    const references: References = [
      { name: 'loading', type: 'secret', resourceName: 'loading', key: 'key' },
      { name: 'loading-map', type: 'configMap', resourceName: 'loading', key: 'key' },
      { name: 'missing-secret', type: 'secret', resourceName: 'missing', optional: true },
      { name: 'missing-map', type: 'configMap', resourceName: 'missing', optional: true },
      { name: 'missing-secrets', type: 'secretRef', resourceName: 'missing', optional: true },
      { name: 'missing-maps', type: 'configMapRef', resourceName: 'missing', optional: true },
      { name: 'TOKEN', type: 'secret', resourceName: 'denied', optional: true },
      { name: 'CONFIG', type: 'configMap', resourceName: 'denied' },
      { name: 'secrets', type: 'secretRef', resourceName: 'denied', prefix: 'SECRET_' },
      { name: 'maps', type: 'configMapRef', resourceName: 'denied', prefix: 'CONFIG_' },
    ];
    const fetched: FetchedResources = new Map([
      ['missing', { resource: null, error: notFound }],
      ['denied', { resource: null, error: forbidden }],
    ]);
    expect(build(references, fetched, fetched)).toEqual(
      ['CONFIG', 'CONFIG_denied', 'SECRET_denied', 'TOKEN']
        .sort((a, b) => a.localeCompare(b))
        .map(key => ({
          key,
          from: null,
          value: 'forbidden',
          isError: true,
          isSecret: false,
          isOutOfSync: false,
        }))
    );
  });

  it('expands config maps, applies prefixes and lets later explicit values override bulk values', () => {
    const configMap = new ConfigMap({
      kind: 'ConfigMap',
      metadata: { ...metadata, creationTimestamp: '2025-01-03T00:00:00Z' },
      data: { MODE: 'stale', REGION: 'east' },
    });
    const fetched: FetchedResources = new Map([['settings', { resource: configMap, error: null }]]);
    expect(
      build(
        [
          { name: 'settings', type: 'configMapRef', resourceName: 'settings', prefix: 'APP_' },
          { name: 'APP_MODE', type: 'value', value: 'production' },
          { name: 'MISSING', type: 'configMap', resourceName: 'settings', key: 'absent' },
        ],
        new Map(),
        fetched
      )
    ).toEqual([
      {
        key: 'APP_MODE',
        value: 'production',
        from: 'manifest',
        isSecret: false,
        isError: false,
        isOutOfSync: false,
      },
      {
        key: 'APP_REGION',
        value: 'east',
        from: configMap,
        isSecret: false,
        isError: false,
        isOutOfSync: true,
      },
      {
        key: 'MISSING',
        value: '',
        from: configMap,
        isSecret: false,
        isError: false,
        isOutOfSync: true,
      },
    ]);
  });

  it('handles empty secret keys and config maps without data without inventing entries', () => {
    const secret = new Secret({ kind: 'Secret', metadata, data: { EMPTY: '' }, type: 'Opaque' });
    const configMap = new ConfigMap({ kind: 'ConfigMap', metadata });
    const variables = build(
      [
        { name: 'EMPTY', type: 'secret', resourceName: 'secret', key: 'missing' },
        { name: 'secret', type: 'secretRef', resourceName: 'secret' },
        { name: 'config', type: 'configMapRef', resourceName: 'config' },
        { name: 'SETTING', type: 'configMap', resourceName: 'config', key: 'missing' },
      ],
      new Map([['secret', { resource: secret, error: null }]]),
      new Map([['config', { resource: configMap, error: null }]])
    );
    expect(
      variables.map(({ key, value, isSecret, isOutOfSync }) => ({
        key,
        value,
        isSecret,
        isOutOfSync,
      }))
    ).toEqual([
      { key: 'EMPTY', value: '', isSecret: true, isOutOfSync: false },
      { key: 'SETTING', value: '', isSecret: false, isOutOfSync: false },
    ]);
  });

  it('resolves downward API strings, structured fields and absent fields', () => {
    const variables = build([
      { name: 'NAME', type: 'field', fieldPath: 'metadata.name' },
      { name: 'LABELS', type: 'field', fieldPath: 'metadata' },
      { name: 'MISSING', type: 'field', fieldPath: 'metadata.labels.absent' },
    ]);
    expect(
      variables.map(({ key, value, from, isError }) => ({ key, value, from, isError }))
    ).toEqual([
      {
        key: 'LABELS',
        value: JSON.stringify(metadata),
        from: 'fieldRef: metadata',
        isError: false,
      },
      { key: 'MISSING', value: '', from: 'fieldRef: metadata.labels.absent', isError: false },
      { key: 'NAME', value: 'workload', from: 'fieldRef: metadata.name', isError: false },
    ]);
  });

  it('resolves downward API fields of a Pod object like the details page passes', () => {
    const podObject = new Pod({
      ...pod,
      metadata: { ...metadata, labels: { tier: 'backend' } },
      status: {
        ...pod.status,
        podIP: '10.0.0.7',
        podIPs: [{ ip: '10.0.0.7' }, { ip: 'fd00::7' }],
        hostIPs: [{ ip: '192.168.49.2' }],
      },
    });
    const variables = build(
      [
        { name: 'POD_NAME', type: 'field', fieldPath: 'metadata.name' },
        { name: 'NODE_NAME', type: 'field', fieldPath: 'spec.nodeName' },
        { name: 'POD_IP', type: 'field', fieldPath: 'status.podIP' },
        { name: 'POD_IPS', type: 'field', fieldPath: 'status.podIPs' },
        { name: 'HOST_IPS', type: 'field', fieldPath: 'status.hostIPs' },
        { name: 'TIER', type: 'field', fieldPath: "metadata.labels['tier']" },
      ],
      undefined,
      undefined,
      podObject
    );
    expect(variables.map(({ key, value, isError }) => ({ key, value, isError }))).toEqual([
      { key: 'HOST_IPS', value: '192.168.49.2', isError: false },
      { key: 'NODE_NAME', value: 'node-1', isError: false },
      { key: 'POD_IP', value: '10.0.0.7', isError: false },
      { key: 'POD_IPS', value: '10.0.0.7,fd00::7', isError: false },
      { key: 'POD_NAME', value: 'workload', isError: false },
      { key: 'TIER', value: 'backend', isError: false },
    ]);
  });

  it('keeps other list fields as JSON instead of joining them like the IP lists', () => {
    const variables = build(
      [{ name: 'COMMAND', type: 'field', fieldPath: 'spec.containers[0].command' }],
      undefined,
      undefined,
      {
        ...pod,
        spec: { ...pod.spec, containers: [{ ...container, command: ['sleep', '3600'] }] },
      }
    );
    expect(variables.map(({ key, value, isError }) => ({ key, value, isError }))).toEqual([
      { key: 'COMMAND', value: '["sleep","3600"]', isError: false },
    ]);
  });

  it('divides resource quantities, rounds upward and treats a zero divisor as one', () => {
    const variables = build([
      { name: 'CPU', type: 'resourceField', resource: 'requests.cpu', divisor: '100m' },
      { name: 'MEMORY', type: 'resourceField', resource: 'requests.memory', divisor: '1Mi' },
      { name: 'ZERO', type: 'resourceField', resource: 'requests.cpu', divisor: '0' },
    ]);
    expect(variables.map(({ key, value, isError }) => ({ key, value, isError }))).toEqual([
      { key: 'CPU', value: '3', isError: false },
      { key: 'MEMORY', value: '128', isError: false },
      { key: 'ZERO', value: '1', isError: false },
    ]);
    expect(variables[2].from).toBe('resourceFieldRef: app.requests.cpu / 1');
  });

  it('finds resource requests in init, ephemeral and workload template containers', () => {
    const init = { ...container, name: 'init' };
    const ephemeral = { ...container, name: 'debug' };
    const template = { ...container, name: 'template' };
    const job = { ...container, name: 'job' };
    const spec = {
      ...pod.spec,
      initContainers: [init],
      ephemeralContainers: [ephemeral],
      template: { spec: { containers: [template] } },
      jobTemplate: { spec: { template: { spec: { containers: [job] } } } },
    };
    const variables = build(
      ['init', 'debug', 'template', 'job'].map(name => ({
        name,
        type: 'resourceField',
        resource: 'requests.cpu',
        containerName: name,
      })),
      new Map(),
      new Map(),
      { ...pod, spec }
    );
    expect(variables).toHaveLength(4);
    for (const variable of variables) {
      expect(variable.value).toBe('1');
      expect(variable.isError).toBe(false);
      expect(variable.from).toBe(`resourceFieldRef: ${variable.key}.requests.cpu / 1`);
    }
  });

  it('reports missing containers and missing requested resources rather than displaying zero', () => {
    const variables = build([
      { name: 'CONTAINER', type: 'resourceField', resource: 'requests.cpu', containerName: 'gone' },
      { name: 'RESOURCE', type: 'resourceField', resource: 'limits.cpu' },
    ]);
    expect(variables.map(({ key, value, isError }) => ({ key, value, isError }))).toEqual([
      { key: 'CONTAINER', value: 'Container gone not found', isError: true },
      { key: 'RESOURCE', value: 'Resource limits.cpu not found for container app', isError: true },
    ]);
  });
});

describe('DataField', () => {
  it('updates and saves JSON text, ignoring undefined editor loading events', () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    render(
      <TestContext>
        <DataField label="settings.json" value="{}" onChange={onChange} onSave={onSave} />
      </TestContext>
    );
    const editor = screen.getByRole('textbox');
    expect(editor).toHaveAttribute('data-language', 'json');
    expect(editor).toHaveStyle({ height: '3vh' });
    fireEvent.click(screen.getByRole('button', { name: 'Editor loading' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(editor, { target: { value: '{\n  "enabled": true\n}' } });
    expect(editor).toHaveStyle({ height: '10vh' });
    expect(onChange).toHaveBeenLastCalledWith('{\n  "enabled": true\n}');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('{\n  "enabled": true\n}');
  });

  it('expands long YAML documents and supports hiding the label and save action', () => {
    render(
      <TestContext>
        <DataField label="settings.conf" disableLabel value={'line\n'.repeat(12)} />
      </TestContext>
    );
    expect(screen.getByRole('textbox')).toHaveAttribute('data-language', 'yaml');
    expect(screen.getByRole('textbox')).toHaveStyle({ height: '40vh' });
    expect(screen.queryByText('settings.conf')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});

describe('DetailsGrid', () => {
  function makeResource(version = '1') {
    return new ConfigMap(
      { kind: 'ConfigMap', metadata: { ...metadata, resourceVersion: version } },
      'test-cluster'
    );
  }

  function makeStore(details: Partial<DetailsViewSectionState> = {}) {
    return configureStore({
      reducer: reducers,
      preloadedState: {
        detailsViewSection: {
          detailViews: [],
          detailsViewSections: [],
          detailsViewSectionsProcessors: [],
          ...details,
        },
      },
      middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
    });
  }

  function LocationProbe() {
    return <output aria-label="Current path">{useLocation().pathname}</output>;
  }

  afterEach(() => vi.restoreAllMocks());

  it('updates the caller once per resource version or error, not once per wrapper instance', () => {
    const get = vi.spyOn(ConfigMap, 'useGet').mockReturnValue(resourceResponse(makeResource()));
    const onResourceUpdate = vi.fn();
    const store = makeStore();
    const content = () => (
      <TestContext store={store}>
        <ThemedContext>
          <DetailsGrid
            resourceType={ConfigMap}
            name="workload"
            namespace="default"
            cluster="test-cluster"
            onResourceUpdate={onResourceUpdate}
            noDefaultActions
          />
        </ThemedContext>
      </TestContext>
    );
    const view = render(content());
    expect(onResourceUpdate).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('workload', 'default', { cluster: 'test-cluster' });

    get.mockReturnValue(resourceResponse(makeResource()));
    view.rerender(content());
    expect(onResourceUpdate).toHaveBeenCalledTimes(1);

    const updated = makeResource('2');
    get.mockReturnValue(resourceResponse(updated));
    view.rerender(content());
    expect(onResourceUpdate).toHaveBeenCalledTimes(2);
    expect(onResourceUpdate).toHaveBeenLastCalledWith(updated, null);

    const error = new ApiError('watch unavailable');
    get.mockReturnValue(resourceResponse(updated, error));
    view.rerender(content());
    expect(onResourceUpdate).toHaveBeenCalledTimes(3);
    expect(onResourceUpdate).toHaveBeenLastCalledWith(updated, error);
  });

  it('keeps processing sections after a plugin throws and renders component, node and empty sections', async () => {
    const resource = makeResource();
    vi.spyOn(ConfigMap, 'useGet').mockReturnValue(resourceResponse(resource));
    vi.spyOn(Event, 'objectEvents').mockResolvedValue([]);
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    const extraSections = vi.fn(() => [{ id: 'extra', section: <div>Extra details</div> }]);
    const store = makeStore({
      detailsViewSections: [{ id: 'plugin', section: <div>Plugin section</div> }],
      detailsViewSectionsProcessors: [
        {
          id: 'broken',
          processor: () => {
            throw new Error('plugin failed');
          },
        },
        {
          id: 'custom',
          processor: (_item, sections) => [
            ...sections,
            {
              id: 'component',
              section: ({ resource }: { resource: KubeObject }) => (
                <div>Component for {resource.getName()}</div>
              ),
            },
            { id: 'empty', section: null },
            'Plain section',
          ],
        },
      ],
    });
    render(
      <TestContext store={store}>
        <ThemedContext>
          <DetailsGrid
            resourceType={ConfigMap}
            name="workload"
            noDefaultActions
            withEvents
            sectionsFunc={() => <div>Legacy details</div>}
            extraSections={extraSections}
            headerSection={item => <div>Header for {item?.getName()}</div>}
          >
            <div>Child section</div>
          </DetailsGrid>
        </ThemedContext>
      </TestContext>
    );
    for (const text of [
      'Extra details',
      'Plugin section',
      'Component for workload',
      'Plain section',
      'Legacy details',
      'Header for workload',
      'Child section',
    ]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.getByText('Events')).toBeInTheDocument();
    await waitFor(() => expect(extraSections).toHaveBeenCalledWith(resource, { events: [] }));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('plugin failed'));
    expect(logInfo).toHaveBeenCalledWith(expect.stringContaining('Using legacy sectionsFunc'));
  });

  it('uses an explicit back link, and suppresses back navigation when rendered in a side panel', () => {
    vi.spyOn(ConfigMap, 'useGet').mockReturnValue(resourceResponse(makeResource()));
    const store = makeStore();
    const view = render(
      <TestContext store={store}>
        <ThemedContext>
          <DetailsGrid
            resourceType={ConfigMap}
            name="workload"
            backLink="/custom-list"
            noDefaultActions
          />
          <LocationProbe />
        </ThemedContext>
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('Current path')).toHaveTextContent('/custom-list');
    view.unmount();
    render(
      <TestContext store={store}>
        <ThemedContext>
          <DetailsGridContext.Provider value={{ isInPanel: true }}>
            <DetailsGrid
              resourceType={ConfigMap}
              name="workload"
              backLink="/custom-list"
              noDefaultActions
            />
          </DetailsGridContext.Provider>
        </ThemedContext>
      </TestContext>
    );
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
  });

  it('shows loading and fetch errors without a resource, and tolerates a false extra-sections result', () => {
    const get = vi.spyOn(ConfigMap, 'useGet').mockReturnValue(resourceResponse(null));
    const store = makeStore();
    const content = () => (
      <TestContext store={store}>
        <ThemedContext>
          <DetailsGrid
            resourceType={ConfigMap}
            name="workload"
            noDefaultActions
            extraSections={() => false}
          />
        </ThemedContext>
      </TestContext>
    );
    const view = render(content());
    expect(screen.getByRole('progressbar', { name: 'Loading resource data' })).toBeInTheDocument();
    get.mockReturnValue(resourceResponse(null, new ApiError('Access denied')));
    view.rerender(content());
    expect(screen.getByText('Error: Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
});

describe('SecretField', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reveals UTF-8 data on demand and copies the decoded value without exposing it by default', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const secret = 'pässword 🔑';
    render(
      <TestContext>
        <span id="token-label">Token</span>
        <SecretField value={Base64.encode(secret)} nameID="token-label" />
      </TestContext>
    );
    expect(screen.getByDisplayValue('••••••••')).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: 'toggle field visibility' }));
    expect(screen.getByDisplayValue(secret)).not.toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: 'toggle field visibility' }));
    expect(screen.getByDisplayValue('••••••••')).toHaveAttribute('readonly');

    const copy = screen.getByRole('button', { name: 'Copy to clipboard' });
    await act(async () => fireEvent.click(copy));
    expect(writeText).toHaveBeenCalledWith(secret);
    fireEvent.mouseOver(copy);
    await act(async () => vi.advanceTimersByTime(200));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Copied');
    await act(async () => vi.advanceTimersByTime(1200));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Copy to clipboard');
    expect(screen.getByDisplayValue('••••••••')).toBeInTheDocument();
  });

  it('disables copying empty secrets and reports clipboard rejection without exposing the value', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('clipboard denied'));
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = render(<SecretField value="" />);
    expect(screen.getByRole('button', { name: 'Copy to clipboard' })).toBeDisabled();
    view.rerender(<SecretField value={Base64.encode('private')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
    await waitFor(() =>
      expect(log).toHaveBeenCalledWith('Error copying secret to clipboard: Error: clipboard denied')
    );
    expect(screen.queryByDisplayValue('private')).not.toBeInTheDocument();
  });
});

describe('ConditionsTable', () => {
  const gate: KubeCondition = {
    type: 'www.example.com/gate-1',
    status: 'True',
    reason: 'GateOpen',
    lastProbeTime: null,
  };

  it.each([
    ['null', { ...gate, lastTransitionTime: null }],
    ['missing', gate],
  ])('shows a dash, not a date, when lastTransitionTime is %s', (_, condition) => {
    render(
      <TestContext>
        <ThemedContext>
          <ConditionsTable
            resource={{ ...pod, status: { ...pod.status, conditions: [condition] } }}
            showLastUpdate={false}
          />
        </ThemedContext>
      </TestContext>
    );
    expect(screen.getAllByRole('cell').map(cell => cell.textContent)).toEqual([
      'www.example.com/gate-1',
      'True',
      '-',
      'GateOpen',
    ]);
  });
});

describe('ContainersSection', () => {
  const initContainer: KubeContainer = {
    name: 'wait-for-config',
    image: 'busybox',
    imagePullPolicy: 'IfNotPresent',
  };
  const sidecar: KubeContainer = {
    name: 'log-shipper',
    image: 'busybox',
    imagePullPolicy: 'IfNotPresent',
    restartPolicy: 'Always',
  };

  function renderSection(resource: any) {
    render(
      <TestContext>
        <ThemedContext>
          <ContainersSection resource={resource} />
        </ThemedContext>
      </TestContext>
    );
  }

  it('shows the init and sidecar containers from a workload pod template', () => {
    renderSection({
      kind: 'Deployment',
      metadata,
      spec: {
        template: {
          spec: { containers: [container], initContainers: [initContainer, sidecar] },
        },
      },
    });

    expect(screen.getByRole('heading', { name: 'Container Spec' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Init Containers' })).toBeInTheDocument();
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(screen.getByText('wait-for-config')).toBeInTheDocument();
    expect(screen.getByText('log-shipper')).toBeInTheDocument();
  });

  it('shows the init containers of a pod', () => {
    renderSection({ ...pod, spec: { ...pod.spec, initContainers: [initContainer] } });

    expect(screen.getByRole('heading', { name: 'Init Containers' })).toBeInTheDocument();
    expect(screen.getByText('wait-for-config')).toBeInTheDocument();
  });

  it('has no Init Containers section when the workload has none', () => {
    renderSection({
      kind: 'Deployment',
      metadata,
      spec: { template: { spec: { containers: [container] } } },
    });

    expect(screen.getByText('app')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Init Containers' })).not.toBeInTheDocument();
  });
});

describe('ContainerInfo status', () => {
  const startedAt = '2025-01-01T00:00:00Z';
  const finishedAt = '2025-01-01T00:00:05Z';

  function renderStatus(status: any) {
    render(
      <TestContext>
        <ThemedContext>
          <ContainerInfo container={container} resource={null} status={status} />
        </ThemedContext>
      </TestContext>
    );
  }

  it('does not repeat the reason of a container that completed', () => {
    renderStatus({
      name: 'app',
      restartCount: 0,
      state: { terminated: { exitCode: 0, reason: 'Completed', startedAt, finishedAt } },
    });

    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.queryByText('Completed (Completed)')).not.toBeInTheDocument();
  });

  it('does not repeat the reason of a container that failed with reason Error', () => {
    renderStatus({
      name: 'app',
      restartCount: 0,
      state: { terminated: { exitCode: 1, reason: 'Error', startedAt, finishedAt } },
    });

    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.queryByText('Error (Error)')).not.toBeInTheDocument();
  });

  it('keeps a reason that adds information', () => {
    renderStatus({
      name: 'app',
      restartCount: 1,
      state: { waiting: { reason: 'CrashLoopBackOff' } },
      lastState: { terminated: { exitCode: 137, reason: 'OOMKilled', startedAt, finishedAt } },
    });

    expect(screen.getByText('Waiting (CrashLoopBackOff)')).toBeInTheDocument();
    expect(screen.getByText('Error (OOMKilled)')).toBeInTheDocument();
  });

  it('does not repeat the reason in the last state of a restarted container', () => {
    renderStatus({
      name: 'app',
      restartCount: 2,
      state: { running: { startedAt } },
      lastState: { terminated: { exitCode: 0, reason: 'Completed', startedAt, finishedAt } },
    });

    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.queryByText('Completed (Completed)')).not.toBeInTheDocument();
  });

  it('shows Terminated for a container that exited 0 without a reason', () => {
    renderStatus({
      name: 'app',
      restartCount: 0,
      state: { terminated: { exitCode: 0, startedAt, finishedAt } },
    });

    expect(screen.getByText('Terminated')).toBeInTheDocument();
    expect(screen.queryByText('undefined')).not.toBeInTheDocument();
  });
});

it('renders volume mount permissions and arranges all section grid items', () => {
  render(
    <TestContext>
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <SectionGrid
          items={[
            <VolumeMounts key="empty" />,
            <VolumeMounts
              key="mounts"
              mounts={[
                { name: 'settings', mountPath: '/etc/app', readOnly: true },
                { name: 'data', mountPath: '/data', readOnly: false },
              ]}
            />,
            <div key="extra">Extra section</div>,
          ]}
        />
      </ThemeProvider>
    </TestContext>
  );
  expect(screen.getByText('/etc/app')).toBeInTheDocument();
  expect(screen.getByText('ReadOnly')).toBeInTheDocument();
  expect(screen.getByText('/data')).toBeInTheDocument();
  expect(screen.getByText('ReadWrite')).toBeInTheDocument();
  expect(screen.getByText('Extra section')).toBeInTheDocument();
});

describe('ContainerInfo', () => {
  it('shows container Ready row as No when ready is false', () => {
    render(
      <TestContext>
        <ThemedContext>
          <ContainerInfo
            container={container}
            resource={null}
            status={
              {
                ready: false,
                state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
              } as any
            }
          />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(screen.getByText('No')).toBeInTheDocument();
  });

  it('shows container Ready row as Yes when ready is true', () => {
    render(
      <TestContext>
        <ThemedContext>
          <ContainerInfo
            container={container}
            resource={null}
            status={
              {
                ready: true,
                state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
              } as any
            }
          />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
  });

  it('hides the Ready row when ready is undefined', () => {
    render(
      <TestContext>
        <ThemedContext>
          <ContainerInfo
            container={container}
            resource={null}
            status={
              {
                state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
              } as any
            }
          />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
  });

  it('hides the Ready row when isEphemeral is true even if ready is false', () => {
    render(
      <TestContext>
        <ThemedContext>
          <ContainerInfo
            container={container}
            resource={null}
            status={
              {
                ready: false,
                state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
              } as any
            }
            isEphemeral
          />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
  });
});

describe('ContainersSection', () => {
  function makePodResource(spec: Record<string, any>, status: Record<string, any>) {
    return {
      kind: 'Pod',
      spec,
      status,
    } as any;
  }

  it('shows Ready Yes/No for regular containers', () => {
    const pod = makePodResource(
      {
        containers: [
          { ...container, name: 'app-ready' },
          { ...container, name: 'app-not-ready' },
        ],
      },
      {
        containerStatuses: [
          {
            name: 'app-ready',
            ready: true,
            restartCount: 0,
            state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
          },
          {
            name: 'app-not-ready',
            ready: false,
            restartCount: 0,
            state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
          },
        ],
      }
    );

    render(
      <TestContext>
        <ThemedContext>
          <ContainersSection resource={pod} />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.getAllByText('Ready')).toHaveLength(2);
    expect(screen.getByText('Yes')).toBeInTheDocument();
    expect(screen.getByText('No')).toBeInTheDocument();
  });

  it('shows Ready row for init containers', () => {
    const pod = makePodResource(
      {
        containers: [],
        initContainers: [{ ...container, name: 'init-c' }],
      },
      {
        initContainerStatuses: [
          {
            name: 'init-c',
            ready: true,
            restartCount: 0,
            state: { terminated: { exitCode: 0, reason: 'Completed' } },
          },
        ],
      }
    );

    render(
      <TestContext>
        <ThemedContext>
          <ContainersSection resource={pod} />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.getByText('Init Containers')).toBeInTheDocument();
    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
  });

  it('hides Ready row in Ephemeral Containers section even when ready is false', () => {
    const pod = makePodResource(
      {
        containers: [],
        ephemeralContainers: [{ ...container, name: 'debug-c' }],
      },
      {
        ephemeralContainerStatuses: [
          {
            name: 'debug-c',
            ready: false,
            restartCount: 0,
            state: { running: { startedAt: '2025-01-01T00:00:00Z' } },
          },
        ],
      }
    );

    render(
      <TestContext>
        <ThemedContext>
          <ContainersSection resource={pod} />
        </ThemedContext>
      </TestContext>
    );

    expect(screen.getByText('Ephemeral Containers')).toBeInTheDocument();
    expect(screen.getByText('debug-c')).toBeInTheDocument();
    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
  });
});
