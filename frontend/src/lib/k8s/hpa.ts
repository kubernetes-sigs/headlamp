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

import { getResourceClass } from './getResourceClass';
import type { KubeMetadata } from './KubeMetadata';
import { KubeObject, type KubeObjectInterface } from './KubeObject';
export interface CrossVersionObjectReference {
  apiVersion: string;
  kind: string;
  name: string;
}

/** A metric's label selector, in the shape `metricIdentifierKey` serializes. */
interface MetricSelector {
  matchLabels?: {
    [key: string]: string;
  };
  matchExpressions?: {
    key: string;
    operator: string;
    values?: string[];
  }[];
}

interface MetricIdentifier {
  name: string;
  selector?: MetricSelector;
}

interface MetricValueStatus {
  averageUtilization?: number;
  averageValue?: string;
  value?: string;
}

function metricValueStatus(status: MetricValueStatus, t: Function): string {
  if (status.averageUtilization !== undefined && status.averageUtilization !== null) {
    return `${status.averageUtilization}%`;
  }
  if (status.averageValue) {
    return `${status.averageValue}`;
  }
  if (status.value) {
    return `${status.value}`;
  }
  return t('translation|<unknown>');
}

interface MetricTarget {
  type: MetricType;
  averageUtilization?: number;
  averageValue?: string;
  value?: string;
}

function metricTargetValue(target: MetricTarget): string {
  switch (target.type) {
    case 'Utilization':
      if (target.averageUtilization !== null && target.averageUtilization !== undefined) {
        return `${target.averageUtilization}%`;
      }
      return '';
    case 'AverageValue':
      return `${target.averageValue}`;
    case 'Value':
      return `${target.value}`;
    default:
      return '';
  }
}

function defineMetricTarget(target: MetricTarget): string {
  switch (target.type) {
    case 'Utilization':
      return '(as a percentage of request)';
    case 'AverageValue':
      return '(target average value)';
    case 'Value':
      return '(target value)';
    default:
      return '<auto>';
  }
}

type MetricType = 'Utilization' | 'Value' | 'AverageValue';

type MetricSourceType = 'Resource' | 'Pods' | 'Object' | 'External' | 'ContainerResource';

/** One limit on how fast an HPA may scale, e.g. at most 4 pods every 60 seconds. */
export interface HPAScalingPolicy {
  type: 'Pods' | 'Percent' | string;
  value: number;
  periodSeconds: number;
}

/** How an HPA scales in one direction (`spec.behavior.scaleUp` or `scaleDown`). */
export interface HPAScalingRules {
  stabilizationWindowSeconds?: number;
  selectPolicy?: 'Max' | 'Min' | 'Disabled' | string;
  policies?: HPAScalingPolicy[];
}

export interface HPABehavior {
  scaleUp?: HPAScalingRules;
  scaleDown?: HPAScalingRules;
}

interface HpaSpec {
  maxReplicas: number;
  minReplicas: number;
  targetCPUUtilizationPercentage?: number;
  scaleTargetRef: CrossVersionObjectReference;
  metrics: {
    external?: {
      metric: MetricIdentifier;
      target: MetricTarget;
    };
    object?: {
      metric: MetricIdentifier;
      describedObject: CrossVersionObjectReference;
      target: MetricTarget;
    };
    pods?: {
      metric: MetricIdentifier;
      target: MetricTarget;
    };
    resource?: {
      name: string;
      target: MetricTarget;
    };
    containerResource?: {
      container: string;
      name: string;
      target: MetricTarget;
    };
    type: MetricSourceType;
  }[];
  behavior?: HPABehavior;
}

interface HpaStatus {
  currentCPUUtilizationPercentage?: number;
  currentReplicas: number;
  desiredReplicas: number;
  lastScaleTime: string;
  observedGeneration?: number;
  currentMetrics:
    | {
        type: string;
        external?: {
          current: MetricValueStatus;
          metric: MetricIdentifier;
        };
        object?: {
          current: MetricValueStatus;
          metric: MetricIdentifier;
          desiredObject: CrossVersionObjectReference;
        };
        pods?: {
          current: MetricValueStatus;
          metric: MetricIdentifier;
        };
        resource?: {
          name: string;
          current: MetricValueStatus;
        };
        containerResource?: {
          container: string;
          name: string;
          current: MetricValueStatus;
        };
      }[]
    | null;
  conditions: {
    type: string;
    status: string;
    lastTransitionTime: string;
    reason: string;
    message: string;
  }[];
}
export interface KubeHPA extends KubeObjectInterface {
  spec: HpaSpec;
  status: HpaStatus;
}

interface HPAMetrics {
  name: string;
  definition: string;
  value: string;
  shortValue: string;
}

type HpaCurrentMetric = NonNullable<HpaStatus['currentMetrics']>[number];

interface MetricIdentifierKey {
  name: string;
  container: string;
  selector: string | undefined;
  describedObject: string | undefined;
}

/**
 * Serialize a label selector so that two metric sources can be compared.
 *
 * The order of a selector's fields is not significant, so labels and
 * expressions are sorted before they are compared.
 */
function labelSelectorKey(selector?: MetricSelector): string | undefined {
  if (!selector) {
    return undefined;
  }

  const labels = Object.entries(selector.matchLabels ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .sort();
  const expressions = (selector.matchExpressions ?? [])
    .map(expression => {
      const values = [...(expression.values ?? [])].sort().join(',');
      return `${expression.key} ${expression.operator} ${values}`;
    })
    .sort();

  return [...labels, ...expressions].join(';');
}

/**
 * Read the identity of a metric from either side of the HPA object.
 *
 * `spec.metrics[]` and `status.currentMetrics[]` carry the same identifiers in
 * different shapes, so both are flattened to one comparable key. A name alone
 * does not identify a metric: External and Pods metrics of the same name can
 * watch different selectors, and Object metrics can describe different objects,
 * so the selector and the described object are part of the identity as well.
 */
function metricIdentifierKey(source: {
  external?: { metric?: MetricIdentifier };
  object?: { metric?: MetricIdentifier; describedObject?: CrossVersionObjectReference };
  pods?: { metric?: MetricIdentifier };
  resource?: { name?: string };
  containerResource?: { container?: string; name?: string };
}): MetricIdentifierKey {
  if (source.resource) {
    return {
      name: source.resource.name ?? '',
      container: '',
      selector: undefined,
      describedObject: undefined,
    };
  }
  if (source.containerResource) {
    return {
      name: source.containerResource.name ?? '',
      container: source.containerResource.container ?? '',
      selector: undefined,
      describedObject: undefined,
    };
  }

  const metric = source.pods?.metric ?? source.object?.metric ?? source.external?.metric;
  const described = source.object?.describedObject;

  return {
    name: metric?.name ?? '',
    container: '',
    selector: labelSelectorKey(metric?.selector),
    describedObject: described ? `${described.apiVersion}/${described.kind}/${described.name}` : undefined,
  };
}

/**
 * Find the status entry that belongs to a spec metric.
 *
 * The API does not keep `status.currentMetrics` in the order of `spec.metrics`,
 * and it omits entries whose provider is not ready, so pairing them by array
 * index reports one metric's value under another metric's target.
 */
export function findCurrentMetric(
  spec: HpaSpec['metrics'][number],
  currentMetrics: HpaStatus['currentMetrics'] | undefined
): HpaCurrentMetric | undefined {
  const wanted = metricIdentifierKey(spec);

  return (currentMetrics ?? []).find(entry => {
    if (entry.type !== spec.type) {
      return false;
    }
    const candidate = metricIdentifierKey(entry);

    if (candidate.name !== wanted.name || candidate.container !== wanted.container) {
      return false;
    }
    /* Older objects and hand-written fixtures can omit a discriminator, so it
     * only decides between entries when both sides describe one. An explicitly
     * empty selector is a discriminator too: it selects every series. */
    if (
      candidate.selector !== undefined &&
      wanted.selector !== undefined &&
      candidate.selector !== wanted.selector
    ) {
      return false;
    }
    if (
      candidate.describedObject !== undefined &&
      wanted.describedObject !== undefined &&
      candidate.describedObject !== wanted.describedObject
    ) {
      return false;
    }

    return true;
  });
}

class HPA extends KubeObject<KubeHPA> {
  static kind = 'HorizontalPodAutoscaler';
  static apiName = 'horizontalpodautoscalers';
  static apiVersion = 'autoscaling/v2';
  static isNamespaced = true;

  static getBaseObject(): KubeHPA {
    const baseObject = super.getBaseObject() as KubeHPA;
    baseObject.spec = {
      // The API rejects maxReplicas 0 and, without the HPAScaleToZero alpha gate,
      // minReplicas 0. These are the values of the Kubernetes HPA walkthrough.
      maxReplicas: 10,
      minReplicas: 1,
      scaleTargetRef: { apiVersion: '', kind: '', name: '' },
      metrics: [],
    };
    return baseObject;
  }

  get spec(): HpaSpec {
    return this.jsonData.spec;
  }

  get status(): HpaStatus {
    return this.jsonData.status;
  }

  metrics(t: Function): HPAMetrics[] {
    const metrics: HPAMetrics[] = [];
    const specMetrics = this.spec?.metrics || [];
    for (let iter = 0; iter < specMetrics.length; iter++) {
      const spec = specMetrics[iter];
      const status = findCurrentMetric(spec, this.status?.currentMetrics);
      switch (spec.type) {
        case 'External':
          {
            if (spec.external) {
              const value = `${
                status && status.external
                  ? metricValueStatus(status.external.current, t)
                  : t('translation|<unknown>')
              }/${metricTargetValue(spec.external.target)}`;
              const metricName = spec.external.metric?.name || t('translation|<unknown>');
              const definition = `"${metricName}" ${defineMetricTarget(spec.external.target)}`;
              metrics.push({
                name: metricName,
                definition,
                value,
                shortValue: value,
              });
            }
          }
          break;
        case 'Object':
          {
            if (spec.object) {
              const value = `${
                status && status.object
                  ? metricValueStatus(status.object.current, t)
                  : t('translation|<unknown>')
              }/${metricTargetValue(spec.object.target)}`;
              const metricName = spec.object.metric?.name || t('translation|<unknown>');
              const definition = t(
                'translation|"{{metricName}}" on {{objectKind}}/{{objectName}} {{metricTarget}}',
                {
                  metricName,
                  objectKind: spec.object.describedObject?.kind || t('translation|<unknown>'),
                  objectName: spec.object.describedObject?.name || t('translation|<unknown>'),
                  metricTarget: defineMetricTarget(spec.object.target),
                }
              );
              metrics.push({
                name: metricName,
                definition,
                value,
                shortValue: value,
              });
            }
          }
          break;
        case 'Pods':
          {
            if (spec.pods) {
              const value = `${
                status && status.pods
                  ? metricValueStatus(status.pods.current, t)
                  : t('translation|<unknown>')
              }/${metricTargetValue(spec.pods.target)}`;
              const metricName = spec.pods.metric?.name || t('translation|<unknown>');
              const definition = t('translation|"{{metricName}}" on pods', {
                metricName,
              });
              metrics.push({
                name: metricName,
                definition,
                value,
                shortValue: value,
              });
            }
          }
          break;
        case 'Resource':
          {
            if (spec.resource) {
              let definition = t('translation|resource {{resourceName}} on pods', {
                resourceName: spec.resource.name,
              });
              let value = ``;
              let shortValue = ``;
              if (spec.resource.target.type === 'AverageValue') {
                value = `${
                  status && status.resource
                    ? metricValueStatus(status.resource.current, t)
                    : t('translation|<unknown>')
                }/${metricTargetValue(spec.resource.target)}`;
                shortValue = `${
                  status && status.resource
                    ? metricValueStatus(status.resource.current, t)
                    : t('translation|<unknown>')
                }/${metricTargetValue(spec.resource.target)}`;
              }
              if (spec.resource.target.type === 'Utilization') {
                definition = `${definition} ${defineMetricTarget(spec.resource.target)}`;
                if (status?.resource) {
                  value = `${
                    status.resource.current?.averageUtilization ?? t('translation|<unknown>')
                  }% (${
                    status.resource.current?.averageValue ?? t('translation|<unknown>')
                  })/${metricTargetValue(spec.resource.target)}`;
                  shortValue = `${
                    status.resource.current?.averageUtilization ?? t('translation|<unknown>')
                  }% /${metricTargetValue(spec.resource.target)}`;
                } else {
                  value = `${t('translation|<unknown>')}/${metricTargetValue(
                    spec.resource.target
                  )}`;
                  shortValue = `${t('translation|<unknown>')}/${metricTargetValue(
                    spec.resource.target
                  )}`;
                }
              }
              metrics.push({
                name: spec.resource.name,
                definition,
                value,
                shortValue: shortValue,
              });
            }
          }
          break;
        case 'ContainerResource':
          {
            if (spec.containerResource) {
              const value = `${
                status && status.containerResource
                  ? metricValueStatus(status.containerResource.current, t)
                  : t('translation|<unknown>')
              }/${metricTargetValue(spec.containerResource.target)}`;
              const definition = t(
                'translation|resource {{resourceName}} of container {{containerName}} on pods',
                {
                  resourceName: spec.containerResource.name,
                  containerName: spec.containerResource.container,
                }
              );
              metrics.push({
                name: spec.containerResource.name,
                definition,
                value,
                shortValue: value,
              });
            }
          }
          break;
      }
    }
    return metrics;
  }

  get referenceObject(): KubeObject | null {
    const target = this.jsonData.spec?.scaleTargetRef;
    if (!target) {
      return null;
    }

    const TargetObjectClass = getResourceClass(target.kind, target.apiVersion);
    let objInstance: KubeObject | null = null;
    if (!!TargetObjectClass) {
      objInstance = new TargetObjectClass(
        {
          kind: target.kind,
          metadata: {
            name: target.name,
            namespace: this.getNamespace(),
          } as KubeMetadata,
        },
        this.cluster
      );
    }

    return objInstance;
  }
}

export default HPA;
