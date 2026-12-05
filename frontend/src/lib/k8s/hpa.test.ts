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
              current: { value: '5k' },
              metric: { name: 'requests_per_second' } as any,
              describedObject: { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', name: 'web' },
            },
          },
          {
            type: 'Pods',
            pods: {
              current: { averageValue: '42' },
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
        value: '42/1k',
        shortValue: '42/1k',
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

  it('matches metrics by identifier when status.currentMetrics is in different order than spec.metrics', () => {
    const data = {
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Resource',
            resource: {
              name: 'cpu',
              target: {
                type: 'Utilization',
                averageUtilization: 80,
              },
            },
          },
          {
            type: 'Resource',
            resource: {
              name: 'memory',
              target: {
                type: 'AverageValue',
                averageValue: '500Mi',
              },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'Resource',
            resource: {
              name: 'memory',
              current: {
                averageValue: '250Mi',
              },
            },
          },
          {
            type: 'Resource',
            resource: {
              name: 'cpu',
              current: {
                averageUtilization: 45,
                averageValue: '450m',
              },
            },
          },
        ],
      },
    };
    const hpa = new HPA(data as any);
    const mockT = (key: string) => key.replace('translation|', '');
    const metrics = hpa.metrics(mockT);

    expect(metrics).toHaveLength(2);
    expect(metrics[0].name).toBe('cpu');
    expect(metrics[0].value).toBe('45% (450m)/80%');
    expect(metrics[0].shortValue).toBe('45% /80%');

    expect(metrics[1].name).toBe('memory');
    expect(metrics[1].value).toBe('250Mi/500Mi');
    expect(metrics[1].shortValue).toBe('250Mi/500Mi');
  });

  it('handles partially reported or missing currentMetrics gracefully with <unknown>', () => {
    const data = {
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Resource',
            resource: {
              name: 'cpu',
              target: {
                type: 'Utilization',
                averageUtilization: 80,
              },
            },
          },
          {
            type: 'Resource',
            resource: {
              name: 'memory',
              target: {
                type: 'AverageValue',
                averageValue: '500Mi',
              },
            },
          },
        ],
      },
      status: {
        ...mockHpaData.status,
        currentMetrics: [
          {
            type: 'Resource',
            resource: {
              name: 'memory',
              current: {
                averageValue: '250Mi',
              },
            },
          },
        ],
      },
    };
    const hpa = new HPA(data as any);
    const mockT = (key: string) => key.replace('translation|', '');
    const metrics = hpa.metrics(mockT);

    expect(metrics).toHaveLength(2);
    expect(metrics[0].name).toBe('cpu');
    expect(metrics[0].value).toBe('<unknown>/80%');
    expect(metrics[0].shortValue).toBe('<unknown>/80%');

    expect(metrics[1].name).toBe('memory');
    expect(metrics[1].value).toBe('250Mi/500Mi');
  });

  it('matches Pods, Object, External, and ContainerResource metrics by identifier', () => {
    const data = {
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Pods',
            pods: {
              metric: { name: 'packets-per-second' },
              target: { type: 'AverageValue', averageValue: '1k' },
            },
          },
          {
            type: 'Object',
            object: {
              describedObject: {
                apiVersion: 'networking.k8s.io/v1',
                kind: 'Ingress',
                name: 'main-ingress',
              },
              metric: { name: 'requests-per-second' },
              target: { type: 'Value', value: '10k' },
            },
          },
          {
            type: 'External',
            external: {
              metric: { name: 'queue-depth' },
              target: { type: 'Value', value: '30' },
            },
          },
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'cpu',
              target: { type: 'AverageValue', averageValue: '200m' },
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
              current: { averageValue: '120m' },
            },
          },
          {
            type: 'Object',
            object: {
              describedObject: {
                apiVersion: 'networking.k8s.io/v1',
                kind: 'Ingress',
                name: 'main-ingress',
              },
              metric: { name: 'requests-per-second' },
              current: { value: '2k' },
            },
          },
          {
            type: 'External',
            external: {
              metric: { name: 'queue-depth' },
              current: { value: '15' },
            },
          },
          {
            type: 'Pods',
            pods: {
              metric: { name: 'packets-per-second' },
              current: { averageValue: '800' },
            },
          },
        ],
      },
    };
    const hpa = new HPA(data as any);
    const mockT = (key: string) => key.replace('translation|', '');
    const metrics = hpa.metrics(mockT);

    expect(metrics).toHaveLength(4);
    expect(metrics[0].name).toBe('packets-per-second');
    expect(metrics[0].value).toBe('800/1k');

    expect(metrics[1].name).toBe('requests-per-second');
    expect(metrics[1].value).toBe('2k/10k');

    expect(metrics[2].name).toBe('queue-depth');
    expect(metrics[2].value).toBe('15/30');

    expect(metrics[3].name).toBe('cpu');
    expect(metrics[3].value).toBe('120m/200m');
  });

  it('pairs metrics that share a name by selector and described object', () => {
    const data = {
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Pods',
            pods: {
              metric: { name: 'requests', selector: { matchLabels: { route: 'a' } } },
              target: { type: 'AverageValue', averageValue: '100' },
            },
          },
          {
            type: 'Pods',
            pods: {
              metric: { name: 'requests', selector: { matchLabels: { route: 'b' } } },
              target: { type: 'AverageValue', averageValue: '200' },
            },
          },
          {
            type: 'Object',
            object: {
              describedObject: { apiVersion: 'v1', kind: 'Service', name: 'first' },
              metric: { name: 'latency' },
              target: { type: 'Value', value: '10' },
            },
          },
          {
            type: 'Object',
            object: {
              describedObject: { apiVersion: 'v1', kind: 'Service', name: 'second' },
              metric: { name: 'latency' },
              target: { type: 'Value', value: '20' },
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
              describedObject: { apiVersion: 'v1', kind: 'Service', name: 'second' },
              metric: { name: 'latency' },
              current: { value: '15' },
            },
          },
          {
            type: 'Pods',
            pods: {
              metric: { name: 'requests', selector: { matchLabels: { route: 'b' } } },
              current: { averageValue: '150' },
            },
          },
          {
            type: 'Object',
            object: {
              describedObject: { apiVersion: 'v1', kind: 'Service', name: 'first' },
              metric: { name: 'latency' },
              current: { value: '5' },
            },
          },
          {
            type: 'Pods',
            pods: {
              metric: { name: 'requests', selector: { matchLabels: { route: 'a' } } },
              current: { averageValue: '50' },
            },
          },
        ],
      },
    };
    const hpa = new HPA(data as any);
    const mockT = (key: string) => key.replace('translation|', '');
    const metrics = hpa.metrics(mockT);

    expect(metrics.map(m => m.value)).toEqual(['50/100', '150/200', '5/10', '15/20']);
  });

  it('matches selectors whose matchExpressions and values are in a different order', () => {
    const specSelector = {
      matchExpressions: [
        { key: 'route', operator: 'In', values: ['a', 'b'] },
        { key: 'tier', operator: 'Exists' },
      ],
    };
    const statusSelector = {
      matchExpressions: [
        { key: 'tier', operator: 'Exists', values: [] },
        { key: 'route', operator: 'In', values: ['b', 'a'] },
      ],
    };
    const data = {
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'External',
            external: {
              metric: { name: 'queue', selector: specSelector },
              target: { type: 'Value', value: '10' },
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
              metric: { name: 'queue', selector: statusSelector },
              current: { value: '4' },
            },
          },
        ],
      },
    };
    const hpa = new HPA(data as any);
    const mockT = (key: string) => key.replace('translation|', '');

    expect(hpa.metrics(mockT).map(m => m.value)).toEqual(['4/10']);
  });

  describe('metrics that share an identifier but have different targets', () => {
    const mockT = (key: string) => key.replace('translation|', '');
    const hpaWith = (metrics: any[], currentMetrics: any[]) =>
      new HPA({
        ...mockHpaData,
        spec: { ...mockHpaData.spec, metrics },
        status: { ...mockHpaData.status, currentMetrics },
      } as any);
    // Both orders of two entries; the fixtures differ in shape, so they are typed loosely.
    const orders = (a: any, b: any): [any, any][] => [
      [a, b],
      [b, a],
    ];

    // The utilization status also carries averageValue, so it is a candidate for both targets.
    const cpuUtilization = {
      type: 'Resource',
      resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } },
    };
    const cpuAverage = {
      type: 'Resource',
      resource: { name: 'cpu', target: { type: 'AverageValue', averageValue: '500m' } },
    };
    const cpuUtilizationStatus = {
      type: 'Resource',
      resource: { name: 'cpu', current: { averageUtilization: 60, averageValue: '300m' } },
    };
    const cpuAverageStatus = {
      type: 'Resource',
      resource: { name: 'cpu', current: { averageValue: '450m' } },
    };

    it.each(
      orders(cpuUtilization, cpuAverage).flatMap(spec =>
        orders(cpuUtilizationStatus, cpuAverageStatus).map(status => ({ spec, status }))
      )
    )('pairs Resource cpu by target form in every spec and status order', ({ spec, status }) => {
      const hpa = hpaWith(spec, status);
      const values = hpa.metrics(mockT).map(m => m.value);

      expect(values).toHaveLength(2);
      expect(values).toContain('60% (300m)/80%');
      expect(values).toContain('450m/500m');
    });

    it.each(
      orders(
        { type: 'External', external: { metric: { name: 'queue' }, current: { value: '40' } } },
        {
          type: 'External',
          external: { metric: { name: 'queue' }, current: { averageValue: '4' } },
        }
      )
    )('pairs External metrics by target form in either status order', (first, second) => {
      const hpa = hpaWith(
        [
          {
            type: 'External',
            external: { metric: { name: 'queue' }, target: { type: 'Value', value: '100' } },
          },
          {
            type: 'External',
            external: {
              metric: { name: 'queue' },
              target: { type: 'AverageValue', averageValue: '10' },
            },
          },
        ],
        [first, second]
      );

      expect(hpa.metrics(mockT).map(m => m.value)).toEqual(['40/100', '4/10']);
    });

    it.each(
      orders(
        {
          type: 'ContainerResource',
          containerResource: {
            container: 'app',
            name: 'cpu',
            current: { averageUtilization: 60, averageValue: '300m' },
          },
        },
        {
          type: 'ContainerResource',
          containerResource: { container: 'app', name: 'cpu', current: { averageValue: '450m' } },
        }
      )
    )('pairs ContainerResource metrics by target form in either status order', (first, second) => {
      const hpa = hpaWith(
        [
          {
            type: 'ContainerResource',
            containerResource: {
              container: 'app',
              name: 'cpu',
              target: { type: 'AverageValue', averageValue: '500m' },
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
        [first, second]
      );

      expect(hpa.metrics(mockT).map(m => m.value)).toEqual(['450m/500m', '60%/80%']);
    });

    it('reads the field that matches the target, not the first one present', () => {
      const hpa = hpaWith(
        [cpuAverage],
        [
          {
            type: 'Resource',
            resource: { name: 'cpu', current: { averageUtilization: 60, averageValue: '300m' } },
          },
        ]
      );

      expect(hpa.metrics(mockT).map(m => m.value)).toEqual(['300m/500m']);
    });

    it('shows <unknown> when the status has no reading in the target form', () => {
      const hpa = hpaWith(
        [
          {
            type: 'External',
            external: { metric: { name: 'queue' }, target: { type: 'Value', value: '10' } },
          },
        ],
        [
          {
            type: 'External',
            external: { metric: { name: 'queue' }, current: { averageValue: '4' } },
          },
        ]
      );

      expect(hpa.metrics(mockT).map(m => m.value)).toEqual(['<unknown>/10']);
    });
  });

  it('safely handles HPA with undefined status or null currentMetrics', () => {
    const data = {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: { name: 'unready-hpa', namespace: 'default' },
      spec: {
        maxReplicas: 5,
        scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'app' },
        metrics: [
          {
            type: 'Resource',
            resource: {
              name: 'cpu',
              target: { type: 'Utilization', averageUtilization: 70 },
            },
          },
        ],
      },
    };
    const hpa = new HPA(data as any);
    const mockT = (key: string) => key.replace('translation|', '');
    const metrics = hpa.metrics(mockT);

    expect(metrics).toHaveLength(1);
    expect(metrics[0].name).toBe('cpu');
    expect(metrics[0].value).toBe('<unknown>/70%');
  });
  it('matches an Object status whose describedObject omits apiVersion', () => {
    const hpa = new HPA({
      ...mockHpaData,
      spec: {
        ...mockHpaData.spec,
        metrics: [
          {
            type: 'Object',
            object: {
              metric: { name: 'requests_per_second' },
              describedObject: { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', name: 'web' },
              target: { type: 'Value', value: '10k' },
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
              metric: { name: 'requests_per_second' },
              describedObject: { kind: 'Ingress', name: 'web' },
              current: { value: '5k' },
            },
          },
        ],
      },
    } as any);
    const mockT = (key: string) => key.replace('translation|', '');

    expect(hpa.metrics(mockT)[0].value).toBe('5k/10k');
  });

  it('gives a shared cpu status to the Utilization target in either spec order', () => {
    const averageValue = {
      type: 'Resource',
      resource: { name: 'cpu', target: { type: 'AverageValue', averageValue: '500m' } },
    };
    const utilization = {
      type: 'Resource',
      resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } },
    };
    const status = {
      ...mockHpaData.status,
      currentMetrics: [
        {
          type: 'Resource',
          resource: { name: 'cpu', current: { averageUtilization: 60, averageValue: '300m' } },
        },
      ],
    };
    const mockT = (key: string) => key.replace('translation|', '');

    for (const metrics of [
      [averageValue, utilization],
      [utilization, averageValue],
    ]) {
      const values = new HPA({
        ...mockHpaData,
        spec: { ...mockHpaData.spec, metrics },
        status,
      } as any)
        .metrics(mockT)
        .map(m => m.value);
      expect(values).toContain('60% (300m)/80%');
      expect(values).toContain('<unknown>/500m');
    }
  });
});
