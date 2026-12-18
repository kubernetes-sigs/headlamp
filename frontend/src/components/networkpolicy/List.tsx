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

import { useTranslation } from 'react-i18next';
import { matchExpressionSimplifier, matchLabelsSimplifier } from '../../lib/k8s';
import NetworkPolicy from '../../lib/k8s/networkpolicy';
import { MatchExpressions } from '../common/Resource/MatchExpressions';
import ResourceListView from '../common/Resource/ResourceListView';

export function getNetworkPolicyType(networkpolicy: NetworkPolicy): string {
  const spec = networkpolicy.jsonData.spec;
  const policyTypes = spec?.policyTypes;
  const hasExplicitPolicyTypes = Boolean(policyTypes && policyTypes.length > 0);

  // Explicit policyTypes takes precedence over ingress/egress rule arrays.
  // The API server (SetDefaults_NetworkPolicy) always populates policyTypes on
  // stored objects, so this fallback only applies to hand-constructed objects
  // such as test fixtures.
  const isIngress = hasExplicitPolicyTypes ? policyTypes!.includes('Ingress') : true;
  const isEgress = hasExplicitPolicyTypes
    ? policyTypes!.includes('Egress')
    : (spec?.egress?.length ?? 0) > 0;

  if (isIngress && isEgress) {
    return 'Ingress and Egress';
  }
  if (isIngress) {
    return 'Ingress';
  }
  if (isEgress) {
    return 'Egress';
  }
  return 'None';
}

export function NetworkPolicyList() {
  const { t } = useTranslation(['glossary']);
  return (
    <ResourceListView
      title={t('Network Policies')}
      resourceClass={NetworkPolicy}
      columns={[
        'name',
        'namespace',
        'cluster',
        {
          id: 'type',
          gridTemplate: 'auto',
          label: t('translation|Type'),
          getValue: getNetworkPolicyType,
        },
        {
          id: 'podSelector',
          gridTemplate: 'auto',
          label: t('Pod Selector'),
          getValue: networkpolicy => {
            const podSelector = networkpolicy.jsonData.spec.podSelector || {};
            const { matchLabels, matchExpressions } = podSelector;
            const labels = matchLabelsSimplifier(matchLabels, true);
            const expressions = matchExpressionSimplifier(matchExpressions);
            const parts = [
              ...(Array.isArray(labels) ? labels : []),
              ...(Array.isArray(expressions) ? expressions : []),
            ];
            return parts.join(', ');
          },
          render: networkpolicy => {
            const podSelector = networkpolicy.jsonData.spec.podSelector || {};
            const { matchLabels, matchExpressions } = podSelector;
            if (!matchLabels && !matchExpressions) {
              return null;
            }

            return (
              <MatchExpressions matchLabels={matchLabels} matchExpressions={matchExpressions} />
            );
          },
        },
        'labels',
        'age',
      ]}
    />
  );
}
