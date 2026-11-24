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

import Alert from '@mui/material/Alert';
import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import MutatingWebhookConfiguration, {
  getExcludedAdmissionWebhookResources,
  KubeRuleWithOperations,
  type KubeWebhookMatchCondition,
} from '../../lib/k8s/mutatingWebhookConfiguration';
import ValidatingWebhookConfiguration from '../../lib/k8s/validatingWebhookConfiguration';
import Link from '../common/Link';
import NameValueTable from '../common/NameValueTable';
import { DetailsGrid, SecretField } from '../common/Resource';
import { MatchExpressions } from '../common/Resource/MatchExpressions';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

export interface WebhookConfigurationDetailsProps {
  resourceClass: typeof ValidatingWebhookConfiguration | typeof MutatingWebhookConfiguration;
  name: string;
  cluster?: string;
}

/**
 * Warns when a webhook's rules target virtual review resources that admission webhooks
 * no longer receive. It is rendered per webhook so the warning sits next to the
 * webhook it applies to.
 *
 * @param props.rules - The webhook's admission rules.
 */
function ExcludedResourcesWarning(props: { rules?: KubeRuleWithOperations[] }) {
  const { t } = useTranslation();
  const excludedResources = getExcludedAdmissionWebhookResources([{ rules: props.rules }]);

  if (excludedResources.length === 0) {
    return null;
  }

  return (
    <Alert severity="warning" sx={{ mb: 2 }}>
      {t(
        'translation|When ExcludeAdmissionWebhookVirtualResources is enabled (the default since Kubernetes 1.37), admission webhooks do not receive requests for these virtual review resources: {{resources}}.',
        { resources: excludedResources.join(', ') }
      )}
    </Alert>
  );
}

/**
 * The match conditions of a webhook: CEL expressions that all have to be true for a
 * request to be sent to it.
 */
export function WebhookMatchConditions(props: { matchConditions: KubeWebhookMatchCondition[] }) {
  const { matchConditions } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <SimpleTable
      data={matchConditions}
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
  );
}

export default function WebhookConfigurationDetails(props: WebhookConfigurationDetailsProps) {
  const { resourceClass, name, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={resourceClass}
      name={name}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('API Version'),
            value: item.jsonData.apiVersion,
          },
          {
            name: t('Webhooks'),
            value: item.webhooks?.length || 0,
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.webhooks-data',
            section: () => (
              <SectionBox title={t('Webhooks')}>
                {item.webhooks?.map(
                  (
                    webhook:
                      | ValidatingWebhookConfiguration['webhooks'][number]
                      | MutatingWebhookConfiguration['webhooks'][number]
                  ) => (
                    <Fragment key={webhook.name}>
                      <ExcludedResourcesWarning rules={webhook.rules} />
                      <NameValueTable
                        rows={[
                          {
                            name: t('translation|Name'),
                            value: webhook.name,
                          },
                          {
                            name: t('translation|Admission Review Versions'),
                            value: webhook.admissionReviewVersions?.join(', '),
                          },
                          {
                            name: webhook.clientConfig?.url
                              ? t('translation|Client Config: URL')
                              : t('translation|Client Config: Service'),
                            value: webhook.clientConfig?.url ? (
                              webhook.clientConfig?.url
                            ) : (
                              <>
                                <Link
                                  routeName="service"
                                  params={{
                                    name: webhook.clientConfig?.service?.name,
                                    namespace: webhook.clientConfig?.service?.namespace,
                                  }}
                                  activeCluster={item.cluster}
                                >
                                  {t('translation|Service: {{namespace}}/{{name}}', {
                                    namespace: webhook.clientConfig?.service?.namespace,
                                    name: webhook.clientConfig?.service?.name,
                                  })}
                                </Link>
                                <br />
                                {t('translation|Port: {{ port }}', {
                                  port: webhook.clientConfig?.service?.port || 443,
                                })}
                                {webhook.clientConfig?.service?.path && (
                                  <>
                                    <br />
                                    {t('translation|Path: {{ path }}', {
                                      path: webhook.clientConfig.service.path,
                                    })}
                                  </>
                                )}
                              </>
                            ),
                          },
                          {
                            name: t('Client Config: Ca Bundle'),
                            value: <SecretField value={webhook.clientConfig?.caBundle} />,
                          },
                          {
                            name: t('Failure Policy'),
                            value: webhook.failurePolicy,
                          },
                          {
                            name: t('Match Policy'),
                            value: webhook.matchPolicy,
                          },
                          {
                            name: t('Side Effects'),
                            value: webhook.sideEffects,
                          },
                          {
                            name: t('Timeout Seconds'),
                            value: webhook.timeoutSeconds?.toString(),
                          },
                          {
                            name: t('Namespace Selector'),
                            value: (
                              <MatchExpressions
                                matchLabels={webhook.namespaceSelector?.matchLabels}
                                matchExpressions={webhook.namespaceSelector?.matchExpressions}
                              />
                            ),
                          },
                          {
                            name: t('Object Selector'),
                            value: (
                              <MatchExpressions
                                matchLabels={webhook.objectSelector?.matchLabels}
                                matchExpressions={webhook.objectSelector?.matchExpressions}
                              />
                            ),
                          },
                          {
                            name: t('Reinvocation Policy'),
                            value: (webhook as MutatingWebhookConfiguration['webhooks'][number])
                              .reinvocationPolicy,
                            hide: !(webhook as MutatingWebhookConfiguration['webhooks'][number])
                              .reinvocationPolicy,
                          },
                          {
                            name: t('translation|Match Conditions'),
                            value: (
                              <WebhookMatchConditions
                                matchConditions={webhook.matchConditions ?? []}
                              />
                            ),
                            hide: !webhook.matchConditions?.length,
                          },
                          {
                            name: t('Rules'),
                            value: (
                              <SimpleTable
                                data={webhook.rules || []}
                                columns={[
                                  {
                                    label: t('API Groups'),
                                    // "" is the core API group, which the resource map also calls core.
                                    getter: rule =>
                                      rule.apiGroups
                                        ?.map((group: string) => group || 'core')
                                        .join(', '),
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
                                    label: t('Scope'),
                                    getter: rule => rule.scope,
                                  },
                                ]}
                              />
                            ),
                          },
                        ]}
                      />
                    </Fragment>
                  )
                )}
              </SectionBox>
            ),
          },
        ]
      }
    />
  );
}
