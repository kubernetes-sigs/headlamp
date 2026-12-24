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
import ValidatingAdmissionPolicy from '../../lib/k8s/validatingAdmissionPolicy';
import { ConditionsTable, DetailsGrid } from '../common/Resource';
import { MatchExpressions } from '../common/Resource/MatchExpressions';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

function ruleRows(
  includeRules?: KubeRuleWithOperations[] | null,
  excludeRules?: KubeRuleWithOperations[] | null
) {
  return [
    ...(includeRules ?? []).map(rule => ({ ...rule, ruleType: 'include' })),
    ...(excludeRules ?? []).map(rule => ({ ...rule, ruleType: 'exclude' })),
  ];
}

// The API server defaults both selectors to {}, which matches everything, so
// only a selector with labels or expressions narrows what the policy validates.
function isRestrictive(selector?: LabelSelector) {
  return (
    Object.keys(selector?.matchLabels ?? {}).length > 0 ||
    (selector?.matchExpressions?.length ?? 0) > 0
  );
}

export default function ValidatingAdmissionPolicyDetails(props: {
  name?: string;
  cluster?: string;
}) {
  const params = useParams<{ name: string }>();
  const { name = params.name, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={ValidatingAdmissionPolicy}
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
            name: t('Failure Policy'),
            value: item.spec?.failurePolicy,
          },
          {
            name: t('translation|Param Kind'),
            value:
              [item.spec?.paramKind?.apiVersion, item.spec?.paramKind?.kind]
                .filter(Boolean)
                .join(' ') || '-',
          },
          {
            name: t('Match Policy'),
            value: item.spec?.matchConstraints?.matchPolicy,
            hide: !item.spec?.matchConstraints?.matchPolicy,
          },
          {
            name: t('Namespace Selector'),
            value: (
              <MatchExpressions
                matchLabels={item.spec?.matchConstraints?.namespaceSelector?.matchLabels}
                matchExpressions={item.spec?.matchConstraints?.namespaceSelector?.matchExpressions}
              />
            ),
            hide: !isRestrictive(item.spec?.matchConstraints?.namespaceSelector),
          },
          {
            name: t('Object Selector'),
            value: (
              <MatchExpressions
                matchLabels={item.spec?.matchConstraints?.objectSelector?.matchLabels}
                matchExpressions={item.spec?.matchConstraints?.objectSelector?.matchExpressions}
              />
            ),
            hide: !isRestrictive(item.spec?.matchConstraints?.objectSelector),
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.validating-admission-policy-validations',
            section: (
              <SectionBox title={t('translation|Validations')}>
                <SimpleTable
                  data={item.spec?.validations || []}
                  columns={[
                    {
                      label: t('translation|Expression'),
                      getter: validation => validation.expression,
                    },
                    {
                      label: t('translation|Message'),
                      getter: validation => validation.messageExpression ?? validation.message,
                    },
                    {
                      label: t('translation|Reason'),
                      getter: validation => validation.reason,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.validating-admission-policy-match-constraints',
            section: (
              <SectionBox title={t('translation|Match Constraints')}>
                <SimpleTable
                  data={ruleRows(
                    item.spec?.matchConstraints?.resourceRules,
                    item.spec?.matchConstraints?.excludeResourceRules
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
          {
            id: 'headlamp.validating-admission-policy-match-conditions',
            section: (
              <SectionBox title={t('translation|Match Conditions')}>
                <SimpleTable
                  data={item.spec?.matchConditions || []}
                  columns={[
                    {
                      label: t('translation|Name'),
                      getter: condition => condition.name,
                    },
                    {
                      label: t('translation|Expression'),
                      getter: condition => condition.expression,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.validating-admission-policy-variables',
            section: !!item.spec?.variables?.length && (
              <SectionBox title={t('translation|Variables')}>
                <SimpleTable
                  data={item.spec.variables}
                  columns={[
                    {
                      label: t('translation|Name'),
                      getter: variable => variable.name,
                    },
                    {
                      label: t('translation|Expression'),
                      getter: variable => variable.expression,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.validating-admission-policy-audit-annotations',
            section: !!item.spec?.auditAnnotations?.length && (
              <SectionBox title={t('translation|Audit Annotations')}>
                <SimpleTable
                  data={item.spec.auditAnnotations}
                  columns={[
                    {
                      label: t('translation|Key'),
                      getter: annotation => annotation.key,
                    },
                    {
                      label: t('translation|Value Expression'),
                      getter: annotation => annotation.valueExpression,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.validating-admission-policy-conditions',
            section: (
              <SectionBox title={t('translation|Conditions')}>
                <ConditionsTable resource={item.jsonData} showLastUpdate={false} />
              </SectionBox>
            ),
          },
        ]
      }
    />
  );
}
