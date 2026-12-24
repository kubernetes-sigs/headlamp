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
import { useParams } from 'react-router-dom';
import type { LabelSelector } from '../../lib/k8s/cluster';
import type { KubeRuleWithOperations } from '../../lib/k8s/mutatingWebhookConfiguration';
import ValidatingAdmissionPolicyBinding from '../../lib/k8s/validatingAdmissionPolicyBinding';
import { DetailsGrid } from '../common/Resource';
import { MatchExpressions } from '../common/Resource/MatchExpressions';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

type ParamRef = NonNullable<
  InstanceType<typeof ValidatingAdmissionPolicyBinding>['spec']['paramRef']
>;

function formatSelector(selector: ParamRef['selector']) {
  if (!selector) {
    return '-';
  }

  const labels = Object.entries(selector.matchLabels || {}).map(
    ([key, value]) => `${key}=${value}`
  );
  const expressions = (selector.matchExpressions || []).map(expression =>
    [expression.key, expression.operator, expression.values?.join(', ')].filter(Boolean).join(' ')
  );

  return [...labels, ...expressions].join(', ') || '-';
}

// The API server defaults both selectors to {}, which matches everything, so
// only a selector with labels or expressions narrows what the binding validates.
function isRestrictive(selector?: LabelSelector) {
  return (
    Object.keys(selector?.matchLabels ?? {}).length > 0 ||
    (selector?.matchExpressions?.length ?? 0) > 0
  );
}

function ruleRows(
  includeRules?: KubeRuleWithOperations[] | null,
  excludeRules?: KubeRuleWithOperations[] | null
) {
  return [
    ...(includeRules ?? []).map(rule => ({ ...rule, ruleType: 'include' })),
    ...(excludeRules ?? []).map(rule => ({ ...rule, ruleType: 'exclude' })),
  ];
}

export default function ValidatingAdmissionPolicyBindingDetails(props: {
  name?: string;
  cluster?: string;
}) {
  const params = useParams<{ name: string }>();
  const { name = params.name, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={ValidatingAdmissionPolicyBinding}
      name={name}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('API Version'),
            value: item.jsonData?.apiVersion,
          },
          {
            name: t('translation|Policy Name'),
            value: item.spec?.policyName,
          },
          {
            name: t('translation|Validation Actions'),
            value: item.spec?.validationActions?.join(', ') || '-',
          },
          {
            name: t('translation|Param Ref'),
            value: item.spec?.paramRef?.name || '-',
          },
          {
            name: t('translation|Param Namespace'),
            value: item.spec?.paramRef?.namespace || '-',
          },
          {
            name: t('translation|Param Selector'),
            value: formatSelector(item.spec?.paramRef?.selector),
          },
          {
            name: t('translation|Parameter Not Found Action'),
            value: item.spec?.paramRef?.parameterNotFoundAction || '-',
          },
          {
            name: t('Match Policy'),
            value: item.spec?.matchResources?.matchPolicy,
            hide: !item.spec?.matchResources?.matchPolicy,
          },
          {
            name: t('Namespace Selector'),
            value: (
              <MatchExpressions
                matchLabels={item.spec?.matchResources?.namespaceSelector?.matchLabels}
                matchExpressions={item.spec?.matchResources?.namespaceSelector?.matchExpressions}
              />
            ),
            hide: !isRestrictive(item.spec?.matchResources?.namespaceSelector),
          },
          {
            name: t('Object Selector'),
            value: (
              <MatchExpressions
                matchLabels={item.spec?.matchResources?.objectSelector?.matchLabels}
                matchExpressions={item.spec?.matchResources?.objectSelector?.matchExpressions}
              />
            ),
            hide: !isRestrictive(item.spec?.matchResources?.objectSelector),
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.validating-admission-policy-binding-match-resources',
            section: (
              <SectionBox title={t('translation|Match Resources')}>
                <SimpleTable
                  data={ruleRows(
                    item.spec?.matchResources?.resourceRules,
                    item.spec?.matchResources?.excludeResourceRules
                  )}
                  columns={[
                    {
                      label: t('translation|Rule Type'),
                      getter: rule =>
                        rule.ruleType === 'include'
                          ? t('translation|Include')
                          : t('translation|Exclude'),
                    },
                    {
                      label: t('API Groups'),
                      // "" is the core API group, which the resource map also calls core.
                      getter: rule =>
                        rule.apiGroups?.map((group: string) => group || 'core').join(', '),
                    },
                    {
                      label: t('API Versions'),
                      getter: rule => rule.apiVersions?.join(', '),
                    },
                    {
                      label: t('translation|Operations'),
                      getter: rule => rule.operations?.join(', '),
                    },
                    {
                      label: t('Resources'),
                      getter: rule => rule.resources?.join(', '),
                    },
                    {
                      label: t('translation|Resource Names'),
                      getter: rule => rule.resourceNames?.join(', '),
                    },
                    {
                      label: t('Scope'),
                      getter: rule => rule.scope,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
        ]
      }
    />
  );
}
