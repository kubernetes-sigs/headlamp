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

import { describe, expect, it } from 'vitest';
import App from '../../App';
import HPA from './hpa';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

describe('HPA class', () => {
  const mockHpaData = {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: {
      name: 'test-hpa',
      namespace: 'default',
      resourceVersion: '123',
    },
    spec: {
      maxReplicas: 10,
      minReplicas: 1,
      scaleTargetRef: {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        name: 'test-deployment',
      },
      metrics: [
        {
          type: 'Resource',
          resource: {
            name: 'cpu',
            target: {
              type: 'Utilization',
              averageUtilization: 0,
            },
          },
        },
      ],
    },
    status: {
      currentReplicas: 1,
      desiredReplicas: 1,
      lastScaleTime: '2020-01-01T00:00:00Z',
      conditions: [],
      currentMetrics: [
        {
          type: 'Resource',
          resource: {
            name: 'cpu',
            current: {
              averageUtilization: 0,
              averageValue: '0m',
            },
          },
        },
      ],
    },
  };

  it('correctly handles averageUtilization of 0 in metrics', () => {
    const data = JSON.parse(JSON.stringify(mockHpaData));
    const hpa = new HPA(data);
    const mockT = (key: string) => {
      if (key.includes('translation|')) {
        return key.replace('translation|', '');
      }
      return key;
    };
    const metrics = hpa.metrics(mockT);
    expect(metrics).toHaveLength(1);
    expect(metrics[0].value).toBe('0% (0m)/0%');
    expect(metrics[0].shortValue).toBe('0% /0%');
  });

  const mockT = (key: string, opts?: Record<string, string>) => {
    let res = key.includes('translation|') ? key.replace('translation|', '') : key;
    if (opts) {
      for (const [k, v] of Object.entries(opts)) {
        res = res.replace(`{{${k}}}`, v);
      }
    }
    return res;
  };

  it('returns base object and status getter', () => {
    const base = HPA.getBaseObject();
    expect(base.spec).toEqual({
      maxReplicas: 10,
      minReplicas: 1,
      scaleTargetRef: { apiVersion: '', kind: '', name: '' },
      metrics: [],
    });
    // What the API server accepts: 1 <= minReplicas <= maxReplicas.
    expect(base.spec.minReplicas).toBeGreaterThanOrEqual(1);
    expect(base.spec.maxReplicas).toBeGreaterThanOrEqual(base.spec.minReplicas);

    const hpa = new HPA(JSON.parse(JSON.stringify(mockHpaData)));
    expect(hpa.status.currentReplicas).toBe(1);
  });

  it('formats External, Object, Pods, Resource, and ContainerResource metrics with and without status', () => {
    const hpaWithStatus = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'External',
            external: {
              metric: { name: 'queue_messages' } as any,
              target: { type: 'Value', value: '30' },
            },
          },
          {
            type: 'Object',
            object: {
              metric: { name: 'requests_per_second' } as any,
              describedObject: { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', name: 'web' },
              target: { type: 'Value', value: '10k' },
            },
          },
          {
            type: 'Pods',
            pods: {
              metric: { name: 'packets_per_second' } as any,
              target: { type: 'AverageValue', averageValue: '1k' },
            },
          },
          {
            type: 'Resource',
            resource: {
              name: 'memory',
              target: { type: 'AverageValue', averageValue: '500Mi' },
            },
          },
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'cpu',
              target: { type: 'Utilization', averageUtilization: 80 },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'External',
            external: { current: { value: '15' }, metric: { name: 'queue_messages' } as any },
          },
          {
            type: 'Object',
            object: {
              current: { averageValue: '5k' },
              metric: { name: 'requests_per_second' } as any,
              desiredObject: {} as any,
            },
          },
          {
            type: 'Pods',
            pods: {
              current: { averageUtilization: 42 },
              metric: { name: 'packets_per_second' } as any,
            },
          },
          { type: 'Resource', resource: { name: 'memory', current: {} } },
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'cpu',
              current: { averageUtilization: 50 },
            },
          },
        ],
      },
    } as any);

    const metrics = hpaWithStatus.metrics(mockT);
    expect(metrics).toEqual([
      {
        name: 'queue_messages',
        definition: '"queue_messages" (target value)',
        value: '15/30',
        shortValue: '15/30',
      },
      {
        name: 'requests_per_second',
        definition: '"requests_per_second" on Ingress/web (target value)',
        value: '5k/10k',
        shortValue: '5k/10k',
      },
      {
        name: 'packets_per_second',
        definition: '"packets_per_second" on pods',
        value: '42%/1k',
        shortValue: '42%/1k',
      },
      {
        name: 'memory',
        definition: 'resource memory on pods',
        value: '<unknown>/500Mi',
        shortValue: '<unknown>/500Mi',
      },
      {
        name: 'cpu',
        definition: 'resource cpu of container app on pods',
        value: '50%/80%',
        shortValue: '50%/80%',
      },
    ]);
  });

  it('handles missing currentMetrics, unknown target types, and Resource Utilization edge cases', () => {
    const hpaNoStatus = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'External',
            external: { metric: {} as any, target: { type: 'Unknown' as any } },
          },
          {
            type: 'Object',
            object: {
              metric: {} as any,
              describedObject: {} as any,
              target: { type: 'Utilization' },
            },
          },
          {
            type: 'Pods',
            pods: { metric: {} as any, target: { type: 'AverageValue', averageValue: '10' } },
          },
          {
            type: 'Resource',
            resource: { name: 'memory', target: { type: 'AverageValue', averageValue: '1Gi' } },
          },
          {
            type: 'Resource',
            resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 75 } },
          },
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'memory',
              target: { type: 'AverageValue', averageValue: '256Mi' },
            },
          },
        ],
      },
      status: { ...mockHpaData.status, currentMetrics: null },
    } as any);

    const noStatusMetrics = hpaNoStatus.metrics(mockT);
    expect(noStatusMetrics[0]).toMatchObject({
      name: '<unknown>',
      definition: '"<unknown>" <auto>',
      value: '<unknown>/',
    });
    expect(noStatusMetrics[1].definition).toContain('<unknown>/<unknown>');
    expect(noStatusMetrics[2].value).toBe('<unknown>/10');
    expect(noStatusMetrics[3].value).toBe('<unknown>/1Gi');
    expect(noStatusMetrics[4]).toMatchObject({
      value: '<unknown>/75%',
      shortValue: '<unknown>/75%',
    });
    expect(noStatusMetrics[5].value).toBe('<unknown>/256Mi');

    // Resource Utilization when status entry exists but status.resource is missing
    const hpaPartialStatus = new HPA({
      ...mockHpaData,
      status: {
        ...mockHpaData.status,
        currentMetrics: [{ type: 'Resource' }],
      },
    } as any);
    const partialMetrics = hpaPartialStatus.metrics(mockT);
    expect(partialMetrics[0].value).toBe('<unknown>/0%');
    expect(partialMetrics[0].shortValue).toBe('<unknown>/0%');

    // ContainerResource Utilization with averageUtilization of 0 should show 0%, not <unknown>
    const hpaContainerZero = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'cpu',
              target: { type: 'Utilization', averageUtilization: 50 },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'cpu',
              current: { averageUtilization: 0 },
            },
          },
        ],
      },
    } as any);
    const containerZeroMetrics = hpaContainerZero.metrics(mockT);
    expect(containerZeroMetrics[0].value).toBe('0%/50%');
    expect(containerZeroMetrics[0].shortValue).toBe('0%/50%');
  });

  it('resolves referenceObject when target kind is known and returns null otherwise', () => {
    const hpaKnown = new HPA(JSON.parse(JSON.stringify(mockHpaData)), 'my-cluster');
    const ref = hpaKnown.referenceObject;
    expect(ref).not.toBeNull();
    expect(ref?.getName()).toBe('test-deployment');
    expect(ref?.getNamespace()).toBe('default');

    const hpaUnknown = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        scaleTargetRef: { apiVersion: 'v1', kind: 'UnknownKind', name: 'x' },
      },
    } as any);
    expect(hpaUnknown.referenceObject).toBeNull();

    const hpaGroupMismatch = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        scaleTargetRef: {
          apiVersion: 'example.com/v1',
          kind: 'Deployment',
          name: 'custom-deployment',
        },
      },
    } as any);
    expect(hpaGroupMismatch.referenceObject).toBeNull();

    const hpaNoRef = new HPA({
      ...mockHpaData,
      spec: { ...mockHpaData.spec, scaleTargetRef: undefined as any },
    } as any);
    expect(hpaNoRef.referenceObject).toBeNull();
  });
  it('pairs status entries by metric identity, not by array position', () => {
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Resource',
            resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } },
          },
          {
            type: 'Resource',
            resource: { name: 'memory', target: { type: 'Utilization', averageUtilization: 70 } },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        // the controller reports memory first, and cpu is the second entry
        currentMetrics: [
          { type: 'Resource', resource: { name: 'memory', current: { averageUtilization: 25 } } },
          { type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 10 } } },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => [metric.name, metric.shortValue])).toEqual([
      ['cpu', '10% /80%'],
      ['memory', '25% /70%'],
    ]);
  });

  it('reports a metric the controller has not published yet as unknown', () => {
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Resource',
            resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } },
          },
          {
            type: 'Resource',
            resource: { name: 'memory', target: { type: 'Utilization', averageUtilization: 70 } },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        // only memory is ready, and it is the second spec metric, so an index-based
        // pairing would report it under cpu
        currentMetrics: [
          { type: 'Resource', resource: { name: 'memory', current: { averageUtilization: 25 } } },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => [metric.name, metric.shortValue])).toEqual([
      ['cpu', '<unknown>/80%'],
      ['memory', '25% /70%'],
    ]);
  });

  it('keeps containerResource metrics apart by container name', () => {
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'api',
              name: 'cpu',
              target: { type: 'Utilization', averageUtilization: 80 },
            },
          },
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'worker',
              name: 'cpu',
              target: { type: 'Utilization', averageUtilization: 60 },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'worker',
              name: 'cpu',
              current: { averageUtilization: 30 },
            },
          },
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'api',
              name: 'cpu',
              current: { averageUtilization: 20 },
            },
          },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => [metric.definition, metric.shortValue])).toEqual([
      ['resource cpu of container api on pods', '20%/80%'],
      ['resource cpu of container worker on pods', '30%/60%'],
    ]);
  });

  it('keeps external metrics apart by label selector', () => {
    const selector = (queue: string) => ({ matchLabels: { queue }, matchExpressions: [] });
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'External',
            external: {
              metric: { name: 'queue_depth', selector: selector('orders') },
              target: { type: 'Value', value: '10' },
            },
          },
          {
            type: 'External',
            external: {
              metric: { name: 'queue_depth', selector: selector('emails') },
              target: { type: 'Value', value: '100' },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'External',
            external: {
              metric: { name: 'queue_depth', selector: selector('orders') },
              current: { value: '5' },
            },
          },
          {
            type: 'External',
            external: {
              metric: { name: 'queue_depth', selector: selector('emails') },
              current: { value: '50' },
            },
          },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => metric.shortValue)).toEqual(['5/10', '50/100']);
  });

  it('keeps object metrics apart by described object', () => {
    const described = (name: string) => ({ apiVersion: 'v1', kind: 'Service', name });
    const metric = {
      name: 'requests_per_second',
      selector: { matchLabels: {}, matchExpressions: [] },
    };
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('api'),
              target: { type: 'Value', value: '10' },
            },
          },
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('worker'),
              target: { type: 'Value', value: '100' },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('api'),
              current: { value: '5' },
            },
          },
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('worker'),
              current: { value: '50' },
            },
          },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => metric.shortValue)).toEqual(['5/10', '50/100']);
  });
  it('does not read a filtered selector value for an unfiltered metric of the same name', () => {
    // An explicitly empty selector means every series, not "no discriminator".
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'External',
            external: {
              metric: { name: 'queue_depth', selector: { matchLabels: {}, matchExpressions: [] } },
              target: { type: 'Value', value: '10' },
            },
          },
          {
            type: 'External',
            external: {
              metric: {
                name: 'queue_depth',
                selector: { matchLabels: { queue: 'orders' }, matchExpressions: [] },
              },
              target: { type: 'Value', value: '100' },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'External',
            external: {
              metric: {
                name: 'queue_depth',
                selector: { matchLabels: { queue: 'orders' }, matchExpressions: [] },
              },
              current: { value: '5' },
            },
          },
          {
            type: 'External',
            external: {
              metric: { name: 'queue_depth', selector: { matchLabels: {}, matchExpressions: [] } },
              current: { value: '50' },
            },
          },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => metric.shortValue)).toEqual(['50/10', '5/100']);
  });

  it('keeps object metrics apart by the described object api version', () => {
    const described = (apiVersion: string) => ({ apiVersion, kind: 'Service', name: 'api' });
    const metric = { name: 'requests_per_second', selector: { matchLabels: {}, matchExpressions: [] } };
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('example.com/v1'),
              target: { type: 'Value', value: '10' },
            },
          },
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('other.io/v1'),
              target: { type: 'Value', value: '100' },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('other.io/v1'),
              current: { value: '50' },
            },
          },
          {
            type: 'Object',
            object: {
              metric,
              describedObject: described('example.com/v1'),
              current: { value: '5' },
            },
          },
        ],
      },
    } as any);

    const metrics = hpa.metrics(mockT);

    expect(metrics.map(metric => metric.shortValue)).toEqual(['5/10', '50/100']);
  });
});
