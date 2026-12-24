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
import ValidatingAdmissionPolicyBinding from '../../lib/k8s/validatingAdmissionPolicyBinding';
import ResourceListView from '../common/Resource/ResourceListView';

type ParamRef = NonNullable<
  InstanceType<typeof ValidatingAdmissionPolicyBinding>['spec']['paramRef']
>;

// A paramRef selects parameters either by name or by label selector. An empty
// selector ({}) matches every parameter, so it is shown rather than hidden.
function formatSelector(selector: NonNullable<ParamRef['selector']>) {
  const labels = Object.entries(selector.matchLabels || {}).map(
    ([key, value]) => `${key}=${value}`
  );
  const expressions = (selector.matchExpressions || []).map(expression =>
    [expression.key, expression.operator, expression.values?.join(', ')].filter(Boolean).join(' ')
  );

  return `{${[...labels, ...expressions].join(', ')}}`;
}

export default function ValidatingAdmissionPolicyBindingList() {
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <ResourceListView
      title={t('glossary|Validating Admission Policy Bindings')}
      resourceClass={ValidatingAdmissionPolicyBinding}
      columns={[
        'name',
        {
          id: 'policyName',
          label: t('translation|Policy Name'),
          getValue: item => item.spec?.policyName,
        },
        {
          id: 'validationActions',
          label: t('translation|Validation Actions'),
          getValue: item => item.spec?.validationActions?.join(', ') || t('translation|N/A'),
        },
        {
          id: 'paramRef',
          label: t('translation|Param Ref'),
          getValue: item => {
            const paramRef = item.spec?.paramRef;

            const target =
              paramRef?.name || (paramRef?.selector && formatSelector(paramRef.selector));

            if (!target) {
              return t('translation|N/A');
            }

            return paramRef.namespace ? `${paramRef.namespace}/${target}` : target;
          },
        },
        'labels',
        'age',
      ]}
    />
  );
}
