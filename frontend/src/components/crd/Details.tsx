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
import CRD, { KubeCRDConversion } from '../../lib/k8s/crd';
import Link from '../common/Link';
import { ConditionsTable, DetailsGrid } from '../common/Resource';
import { SectionBox } from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';
import DetailsViewSection from '../DetailsViewSection';
import { CustomResourceListTable } from './CustomResourceList';

/**
 * Where the API server sends ConversionReview requests: a Service in the cluster or a URL.
 */
export function CRDConversionWebhook(props: { conversion?: KubeCRDConversion; cluster?: string }) {
  const { conversion, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const clientConfig = conversion?.webhook?.clientConfig;
  const service = clientConfig?.service;

  if (service) {
    return (
      <>
        <Link
          routeName="service"
          params={{ namespace: service.namespace, name: service.name }}
          activeCluster={cluster}
        >
          {t('translation|Service: {{namespace}}/{{name}}', {
            namespace: service.namespace,
            name: service.name,
          })}
        </Link>
        <br />
        {t('translation|Port: {{ port }}', { port: service.port ?? 443 })}
        {service.path && (
          <>
            <br />
            {t('translation|Path: {{ path }}', { path: service.path })}
          </>
        )}
      </>
    );
  }

  return <>{clientConfig?.url ?? ''}</>;
}

export default function CustomResourceDefinitionDetails(props: {
  name?: string;
  cluster?: string;
}) {
  const params = useParams<{ name: string }>();
  const { name = params.name, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={CRD}
      name={name}
      cluster={cluster}
      extraInfo={item =>
        item && [
          {
            name: t('translation|Group'),
            value: item.spec?.group,
          },
          {
            name: t('translation|Version'),
            value: item.spec?.version,
            hide: !item.spec?.version,
          },
          {
            name: t('Scope'),
            value: item.spec?.scope,
          },
          {
            name: t('translation|Conversion Strategy'),
            value: item.spec?.conversion?.strategy,
            hide: !item.spec?.conversion?.strategy,
          },
          {
            name: t('translation|Conversion Webhook'),
            value: (
              <CRDConversionWebhook conversion={item.spec?.conversion} cluster={item.cluster} />
            ),
            hide: !item.spec?.conversion?.webhook?.clientConfig,
          },
          {
            name: t('translation|Conversion Review Versions'),
            value: item.spec?.conversion?.webhook?.conversionReviewVersions?.join(', '),
            hide: !item.spec?.conversion?.webhook?.conversionReviewVersions?.length,
          },
          {
            // The versions that objects may still be stored as in etcd. The API server
            // refuses to drop a version from spec.versions while it is listed here.
            name: t('translation|Stored Versions'),
            value: item.status?.storedVersions?.join(', '),
            hide: !item.status?.storedVersions?.length,
          },
          {
            name: t('Resource'),
            value: (
              <Link
                routeName="customresources"
                params={{
                  crd: item.metadata.name,
                }}
                activeCluster={item.cluster}
              >
                {item.spec?.names?.kind ?? item.metadata.name}
              </Link>
            ),
          },
          {
            name: t('translation|Categories'),
            value: item.getCategories().join(', '),
            hide: item.getCategories().length === 0,
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.crd-accepted-names',
            section: (
              <SectionBox title={t('translation|Accepted Names')}>
                <SimpleTable
                  data={item.spec?.names ? [item.spec.names] : []}
                  columns={[
                    {
                      label: t('Plural'),
                      datum: 'plural',
                    },
                    {
                      label: t('Singular'),
                      datum: 'singular',
                    },
                    {
                      label: t('glossary|Kind'),
                      datum: 'kind',
                    },
                    {
                      label: t('List Kind'),
                      datum: 'listKind',
                    },
                  ]}
                  reflectInURL="acceptedNames"
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.crd-versions',
            section: (
              <SectionBox title={t('translation|Versions')}>
                <SimpleTable
                  data={item.spec?.versions || []}
                  columns={[
                    {
                      label: t('translation|Name'),
                      datum: 'name',
                    },
                    {
                      label: t('Served'),
                      getter: version => version.served.toString(),
                    },
                    {
                      label: t('Storage'),
                      getter: version => version.storage.toString(),
                    },
                    {
                      label: t('Subresources'),
                      getter: version => Object.keys(version.subresources ?? {}).join(' & ') || '-',
                    },
                    {
                      label: t('translation|Deprecated'),
                      getter: version =>
                        version.deprecated
                          ? version.deprecationWarning || t('translation|Yes')
                          : '-',
                    },
                  ]}
                  reflectInURL="versions"
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.crd-conditions',
            section: (
              <SectionBox title={t('translation|Conditions')}>
                <ConditionsTable resource={item.jsonData} showLastUpdate={false} />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.crd-list',
            section: (
              <CustomResourceListTable title={t('Objects')} crd={item} includeCRDLink={false} />
            ),
          },
          {
            id: 'headlamp.crd-details',
            section: <DetailsViewSection resource={item} />,
          },
        ]
      }
      withEvents
    />
  );
}
