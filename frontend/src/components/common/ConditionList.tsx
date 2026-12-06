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

import React from 'react';
import { useTranslation } from 'react-i18next';
import { KubeCondition } from '../../lib/k8s/cluster';
import { DateLabel, HoverInfoLabel, StatusLabel, StatusLabelProps } from './Label';
import SimpleTable from './SimpleTable';

/**
 * Returns the condition from the given array whose type is 'Ready',
 * or undefined if no such condition exists.
 *
 * This utility is provided because the pattern
 *   conditions.find(c => c.type === 'Ready')
 * appears at least 9 times across the codebase. Centralising it here
 * makes call-sites shorter and keeps the semantics in one place.
 *
 * @param conditions - Array of KubeCondition objects to search.
 */
export function getReadyCondition(
  conditions: KubeCondition[] | undefined | null
): KubeCondition | undefined {
  return conditions?.find(c => c.type === 'Ready');
}

/**
 * Condition types whose polarity is negative: a status of 'True' indicates a
 * problem, while 'False' indicates the healthy state. This is the inverse of
 * the default rule (where 'True' is a success). Matching is case-insensitive.
 *
 * These are standard Kubernetes condition types that report pressure or
 * failure, so 'True' means something is wrong:
 * - MemoryPressure, DiskPressure, PIDPressure (node conditions)
 * - NetworkUnavailable (node condition)
 * - ReplicaFailure (workload condition)
 */
const negativePolarityConditionTypes = new Set([
  'memorypressure',
  'diskpressure',
  'pidpressure',
  'networkunavailable',
  'replicafailure',
]);

export interface ConditionListProps {
  /**
   * The conditions array, typically from resource.status.conditions.
   * Renders nothing when null, undefined, or empty.
   */
  conditions: KubeCondition[] | undefined | null;
  /**
   * When true, a Last Update column is shown in addition to Last Transition.
   * Defaults to false because most callers do not need it.
   */
  showLastUpdate?: boolean;
  /** Condition types whose True status indicates an error. */
  errorConditionTypes?: readonly string[];
}

/**
 * ConditionList renders a Kubernetes conditions array as a consistent table.
 *
 * The component is intended to replace several existing condition renderers across the UI,
 * including common/Resource/Resource.tsx, gateway/ClassList.tsx, gateway/GatewayDetails.tsx, and
 * crd/CustomResourceDetails.tsx, which currently derive status colour in different ways.
 * The rules used here are:
 *
 * - status === 'True'  -> 'success'
 * - status === 'False' -> 'error'
 * - for negative-polarity conditions (e.g. ReplicaFailure, MemoryPressure,
 *   DiskPressure, PIDPressure, NetworkUnavailable): 'False' -> 'success',
 *   'True' -> 'error'
 * - anything else      -> '' (neutral chip)
 *
 * @example
 * // Basic usage
 * <ConditionList conditions={resource.status?.conditions} />
 *
 * @example
 * // With the extra Last Update column
 * <ConditionList conditions={resource.status?.conditions} showLastUpdate />
 */
export function ConditionList({
  conditions,
  showLastUpdate = false,
  errorConditionTypes,
}: ConditionListProps) {
  const { t } = useTranslation(['glossary', 'translation']);

  if (!conditions || conditions.length === 0) {
    return null;
  }

  function statusFromCondition(condition: KubeCondition): StatusLabelProps['status'] {
    const type = condition.type?.toLowerCase();
    // Negative-polarity conditions are True when something is wrong, so invert
    // the usual mapping: 'False' is healthy (success) and 'True' is an error.
    if (type !== undefined && negativePolarityConditionTypes.has(type)) {
      return condition.status === 'False' ? 'success' : condition.status === 'True' ? 'error' : '';
    }

    if (condition.status === 'True')
      return errorConditionTypes?.includes(condition.type) ? 'error' : 'success';
    if (condition.status === 'False') return 'error';
    return '';
  }

  const columns: {
    label: string;
    getter: (c: KubeCondition) => React.ReactNode;
    hide?: boolean;
  }[] = [
    {
      label: t('glossary|Condition'),
      getter: condition => (
        <StatusLabel status={statusFromCondition(condition)}>{condition.type}</StatusLabel>
      ),
    },
    {
      label: t('translation|Status'),
      getter: condition => condition.status,
    },
    {
      label: t('glossary|Last Transition'),
      getter: condition =>
        condition.lastTransitionTime !== null && condition.lastTransitionTime !== undefined ? (
          <DateLabel date={condition.lastTransitionTime} />
        ) : (
          '-'
        ),
    },
    {
      label: t('glossary|Last Update'),
      getter: condition =>
        condition.lastUpdateTime !== null && condition.lastUpdateTime !== undefined ? (
          <DateLabel date={condition.lastUpdateTime} />
        ) : (
          '-'
        ),
      hide: !showLastUpdate,
    },
    {
      label: t('translation|Reason'),
      getter: condition =>
        condition.reason ? (
          <HoverInfoLabel label={condition.reason} hoverInfo={condition.message} />
        ) : (
          condition.message || '-'
        ),
    },
  ];

  return <SimpleTable data={conditions} columns={columns.filter(col => !col.hide)} />;
}
