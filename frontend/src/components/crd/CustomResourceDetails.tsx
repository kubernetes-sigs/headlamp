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
import { JSONPath } from 'jsonpath-plus';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import CustomResourceDefinition, { KubeCRD, makeCustomResourceClass } from '../../lib/k8s/crd';
import type { KubeObject } from '../../lib/k8s/KubeObject';
import { localeDate } from '../../lib/util';
import Empty from '../common/EmptyContent';
import { HoverInfoLabel } from '../common/Label';
import Link from '../common/Link';
import Loader from '../common/Loader';
import { NameValueTableRow } from '../common/NameValueTable';
import ObjectEventList from '../common/ObjectEventList';
import { ConditionsTable, LastAppliedDiff, MainInfoSection, PageGrid } from '../common/Resource';
import {
  LAST_APPLIED_ANNOTATION,
  parseLastAppliedConfiguration,
} from '../common/Resource/lastAppliedConfiguration';
import SectionBox from '../common/SectionBox';
import DetailsViewSection from '../DetailsViewSection';

export default function CustomResourceDetailsFromURL() {
  const params = useParams<CustomResourceDetailsProps>();

  return <CustomResourceDetails {...params} />;
}

export interface CustomResourceDetailsProps {
  crd: string;
  crName: string;
  namespace: string;
  cluster?: string;
}

export function CustomResourceDetails({
  crd: crdName,
  crName,
  namespace: ns,
  cluster,
}: CustomResourceDetailsProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const [crd, error] = CustomResourceDefinition.useGet(crdName, undefined, { cluster });

  const namespace = ns === '-' ? undefined : ns;

  return !crd ? (
    !!error ? (
      <Empty color="error">
        {t(
          'translation|Error getting custom resource definition {{ crdName }}: {{ errorMessage }}',
          {
            crdName,
            errorMessage: error.message,
          }
        )}
      </Empty>
    ) : (
      <Loader title={t('translation|Loading custom resource details')} />
    )
  ) : (
    <>
      {error && <Alert severity="warning">{error.toString()}</Alert>}
      <CustomResourceDetailsRenderer
        crd={crd}
        crName={crName}
        namespace={namespace}
        cluster={cluster}
      />
    </>
  );
}

type AdditionalPrinterColumns = KubeCRD['spec']['versions'][0]['additionalPrinterColumns'];

function getExtraColumns(crd: CustomResourceDefinition, apiVersion: string) {
  const version = (crd.jsonData as KubeCRD).spec?.versions?.find(
    version => version.name === apiVersion
  );
  return version?.additionalPrinterColumns;
}

function getExtraInfo(extraInfoSpec: AdditionalPrinterColumns, item: KubeCRD) {
  const extraInfo: NameValueTableRow[] = [];
  extraInfoSpec.forEach(spec => {
    // Skip creation date because we already show it by default
    if (spec.jsonPath === '.metadata.creationTimestamp') {
      return;
    }

    let value: string | undefined;
    try {
      // Extract the value from the json item
      value = JSONPath({ path: '$' + spec.jsonPath, json: item });
    } catch (err) {
      console.error(`Failed to get value from JSONPath ${spec.jsonPath} on CR item ${item}`);
      return;
    }

    // Make sure the value will be represented in string form (to account for
    // e.g. cases where we may get an array). JSONPath returns an empty array
    // for a missing field, which becomes '' here.
    value = value?.toString();

    if (spec.type === 'date' && !!value) {
      value = localeDate(new Date(value));
    }

    const desc = spec.description;

    extraInfo.push({
      name: spec.name,
      value: !!desc ? <HoverInfoLabel label={value || ''} hoverInfo={desc} /> : value,
      hide: value === '' || value === undefined,
    });
  });

  return extraInfo;
}

export interface CustomResourceDetailsRendererProps {
  crd: CustomResourceDefinition;
  crName: string;
  namespace?: string;
  cluster?: string;
}

function CustomResourceDetailsRenderer(props: CustomResourceDetailsRendererProps) {
  const { crd } = props;
  // Outer renderer only emits the incomplete-spec message from the
  // `translation` namespace; the inner `CustomResourceDetailsItem`
  // loads both namespaces because it also reads `glossary|Definition`.
  const { t } = useTranslation('translation');

  // Memoized on the CRD instance: the get hook returns a fresh CRD object on
  // every update, so a spec that arrives later comes in as a new `crd`
  // reference and the memo recomputes rather than going stale. Memoizing also
  // keeps the constructed class identity stable across renders.
  const CRClass = React.useMemo(() => crd.makeCRClassOrNull(), [crd]);

  if (!CRClass) {
    // The outer `CustomResourceDetails` already resolved `crd` from the API,
    // so reaching here means the CRD object is loaded but its spec is missing
    // required fields. This is a persistent state, not in-flight loading;
    // show a non-loading empty message so users aren't stuck on an indefinite
    // spinner (#4824).
    return <Empty>{t('translation|This CustomResourceDefinition has an incomplete spec.')}</Empty>;
  }

  return <CustomResourceDetailsItem {...props} CRClass={CRClass} />;
}

function CustomResourceDetailsItem(
  props: CustomResourceDetailsRendererProps & {
    CRClass: NonNullable<ReturnType<CustomResourceDefinition['makeCRClassOrNull']>>;
  }
) {
  const { crd, crName, namespace, cluster, CRClass } = props;

  const { t } = useTranslation(['glossary', 'translation']);

  const [item, error] = CRClass.useGet(crName, namespace, { cluster });

  const apiVersion = item?.jsonData.apiVersion?.split('/').pop() || '';
  const extraColumns: AdditionalPrinterColumns = getExtraColumns(crd, apiVersion) || [];

  return !item ? (
    !!error ? (
      <Empty color="error">
        {t('translation|Error getting custom resource {{ crName }}: {{ errorMessage }}', {
          crName,
          errorMessage: error.message,
        })}
      </Empty>
    ) : (
      <Loader title={t('translation|Loading custom resource details')} />
    )
  ) : (
    <PageGrid>
      {error && (
        <SectionBox>
          <Alert severity="warning">{error.toString()}</Alert>
        </SectionBox>
      )}
      <MainInfoSection
        resource={item}
        extraInfo={[
          {
            name: t('glossary|Definition'),
            value: (
              <Link
                routeName="crd"
                params={{
                  name: crd.metadata.name,
                }}
                activeCluster={crd.cluster}
              >
                {crd.metadata.name}
              </Link>
            ),
          },
          ...getExtraInfo(extraColumns, item!.jsonData as KubeCRD),
        ]}
        backLink=""
      />
      {item!.jsonData.status?.conditions && (
        <SectionBox>
          <ConditionsTable resource={item.jsonData} showLastUpdate={false} />
        </SectionBox>
      )}
      <DetailsViewSection resource={item} />
      {item.metadata?.annotations?.[LAST_APPLIED_ANNOTATION] && (
        <CustomResourceLastAppliedDiff crd={crd} item={item} cluster={cluster} />
      )}
      {item && <ObjectEventList object={item} />}
    </PageGrid>
  );
}

interface CustomResourceLastAppliedDiffProps {
  crd: CustomResourceDefinition;
  item: KubeObject;
  cluster?: string;
}

/**
 * Shows the last applied configuration diff of a custom resource. A custom resource can be served
 * in several versions, so when it was applied in another served version than the one it is shown
 * in, it is fetched in the applied version, which the API server converts it to (with the
 * conversion webhook of the CRD, if any), so both sides are compared in the same version. If the
 * applied version is no longer served, LastAppliedDiff shows that they cannot be compared.
 */
function CustomResourceLastAppliedDiff(props: CustomResourceLastAppliedDiffProps) {
  const { crd, item } = props;
  const appliedApiVersion = React.useMemo(
    () => parseLastAppliedConfiguration(item.jsonData)?.apiVersion,
    [item.jsonData]
  );

  const spec = (crd.jsonData as KubeCRD | undefined)?.spec;
  const [appliedGroup, appliedVersion] =
    typeof appliedApiVersion === 'string' ? appliedApiVersion.split('/') : [];
  const isAppliedVersionServed =
    !!spec &&
    appliedApiVersion !== item.jsonData.apiVersion &&
    appliedGroup === spec.group &&
    !!spec.versions?.some(version => version.name === appliedVersion && version.served);

  if (!isAppliedVersionServed) {
    return <LastAppliedDiff item={item.jsonData} />;
  }
  return <AppliedVersionLastAppliedDiff {...props} version={appliedVersion} />;
}

/** Fetches the custom resource in the given version and shows its last applied configuration diff. */
function AppliedVersionLastAppliedDiff(
  props: CustomResourceLastAppliedDiffProps & { version: string }
) {
  const { crd, item, cluster, version } = props;
  const spec = (crd.jsonData as KubeCRD).spec;

  const AppliedVersionClass = React.useMemo(
    () =>
      makeCustomResourceClass({
        apiInfo: [{ group: spec.group, version }],
        isNamespaced: spec.scope === 'Namespaced',
        singularName: spec.names.singular || spec.names.kind.toLowerCase(),
        pluralName: spec.names.plural,
        customResourceDefinition: crd,
        kind: spec.names.kind,
      }),
    [crd, spec, version]
  );
  const [appliedVersionItem, error] = AppliedVersionClass.useGet(
    item.getName(),
    item.getNamespace(),
    { cluster }
  );

  if (appliedVersionItem) {
    return (
      <>
        {error && (
          <SectionBox>
            <Alert severity="warning">{error.toString()}</Alert>
          </SectionBox>
        )}
        <LastAppliedDiff item={appliedVersionItem.jsonData} />
      </>
    );
  }
  // Without the object in the applied version, LastAppliedDiff shows that they cannot be compared.
  return error ? <LastAppliedDiff item={item.jsonData} /> : null;
}
