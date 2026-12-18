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
import AlertTitle from '@mui/material/AlertTitle';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import CRD from '../../lib/k8s/crd';
import { KubeObject } from '../../lib/k8s/KubeObject';
import { useNamespaces } from '../../redux/filterSlice';
import { ClusterGroupErrorMessage } from '../cluster/ClusterGroupErrorMessage';
import { EmptyContent as Empty, Link, Loader, ResourceListView, ShowHideLabel } from '../common/';
import { EmptyStateActions } from '../common/Resource/EmptyStateActions';
import { hasCompleteListSnapshot, hasListSnapshot } from '../common/Resource/hasListSnapshot';
import { fingerprint, sortKey } from './crInstancesKey';

interface ClassifiedCrd {
  crd: CRD;
  crdClass: NonNullable<ReturnType<CRD['makeCRClassOrNull']>>;
  // Computed once per CRD during classification so the O(n log n) sort
  // comparisons and the remount-key fingerprint share the same cached key
  // instead of recomputing `sortKey(crd)` over and over. Named distinctly
  // from the imported helper so reading the field can't be confused with
  // a function call.
  crdSortKey: string;
}

function CrInstancesView({ classified }: { classified: ClassifiedCrd[] }) {
  const { t } = useTranslation(['glossary', 'translation']);

  const namespaces = useNamespaces();
  const dataClassCrds = classified.map(({ crd, crdClass }) => {
    const data = crdClass.useList({ cluster: crd.cluster, namespace: namespaces });
    return { data, crdClass, crd };
  });

  const crds = classified.map(it => it.crd);
  const queries = dataClassCrds.map(it => it.data);
  const errors = queries.flatMap(query => query.errors ?? []);
  const watchErrors = queries.flatMap(query => query.watchErrors ?? []);

  const [isWarningClosed, setIsWarningClosed] = useState(false);

  const hasSnapshot = queries.some(hasListSnapshot);
  const crInstancesList = queries.flatMap(it => it.items ?? []);
  const isLoading =
    crInstancesList.length === 0 &&
    queries.some(query => query.isLoading || (!hasCompleteListSnapshot(query) && query.isFetching));

  // Collect the names of CRDs that failed to load lists
  const crdsFailedToLoad: string[] = [];
  queries.forEach((it, i) => {
    if (it.isError) {
      crdsFailedToLoad.push(crds[i].metadata.name);
    }
  });
  const allFailed = queries.length > 0 && crdsFailedToLoad.length === queries.length;

  // Map each CR instance (and its cluster/group/kind) to its originating CRD
  // so multiple CRDs sharing the same kind don't overwrite each other.
  const crInstanceToCRDMap = new WeakMap<KubeObject, CRD>();
  const crKeyToCRDMap = new Map<string, CRD>();
  queries.forEach(({ items }, index) => {
    const crd = crds[index];
    if (!crd) return;
    const group = crd.jsonData?.spec?.group;
    const kind = crd.jsonData?.spec?.names?.kind;
    if (group !== undefined && kind !== undefined) {
      crKeyToCRDMap.set(`${crd.cluster ?? ''}\0${group}\0${kind}`, crd);
    }
    items?.forEach(item => {
      crInstanceToCRDMap.set(item, crd);
    });
  });
  const getCRDForCR = (cr: KubeObject): CRD | undefined => {
    const direct = crInstanceToCRDMap.get(cr);
    if (direct) return direct;
    const apiVersion = cr.jsonData?.apiVersion ?? '';
    const group = apiVersion.includes('/') ? apiVersion.slice(0, apiVersion.indexOf('/')) : '';
    return crKeyToCRDMap.get(`${cr.cluster ?? ''}\0${group}\0${cr.kind}`);
  };

  if (isLoading) {
    return <Loader title={t('translation|Loading custom resource instances')} />;
  }

  const hasBlockingFailure =
    queries.some(query => query.isError && !hasCompleteListSnapshot(query)) &&
    crInstancesList.length === 0;

  if ((allFailed && !hasSnapshot) || hasBlockingFailure) {
    return (
      <>
        <ClusterGroupErrorMessage errors={errors} watchErrors={watchErrors} />
        <div role="status" aria-live="polite">
          <Empty color="error">{t('translation|Failed to load custom resource instances')}</Empty>
        </div>
      </>
    );
  }

  if (crInstancesList.length === 0) {
    return (
      <>
        <ClusterGroupErrorMessage errors={errors} watchErrors={watchErrors} />
        <Empty actions={<EmptyStateActions />}>
          {t('translation|No custom resources instances found.')}
        </Empty>
      </>
    );
  }

  return (
    <>
      {crdsFailedToLoad.length > 0 && !isWarningClosed && (
        <Alert
          severity="warning"
          variant="outlined"
          onClose={() => setIsWarningClosed(true)}
          sx={theme => ({ margin: theme.spacing(2, 2, 0, 2) })}
        >
          <AlertTitle>{t('translation|Failed to load custom resource instances')}</AlertTitle>
          <ShowHideLabel>{crdsFailedToLoad.join(', ')}</ShowHideLabel>
        </Alert>
      )}
      <ResourceListView
        title={t('translation|Custom Resource Instances')}
        headerProps={{
          noNamespaceFilter: false,
        }}
        data={crInstancesList}
        errors={errors}
        watchErrors={watchErrors}
        columns={[
          {
            label: t('translation|Instance name'),
            getValue: cr => {
              return cr.metadata.name;
            },
            render: cr => {
              return (
                <Link
                  routeName="customresource"
                  params={{
                    crName: cr.metadata.name,
                    crd: getCRDForCR(cr)?.metadata.name,
                    namespace: cr.metadata.namespace ?? '-',
                  }}
                  activeCluster={cr.cluster}
                >
                  {cr.metadata.name}
                </Link>
              );
            },
          },
          {
            label: t('translation|CRD'),
            filterVariant: 'multi-select',
            getValue: cr => cr.kind,
            render: cr => {
              return (
                <Link
                  routeName="crd"
                  params={{
                    name: getCRDForCR(cr)?.metadata.name,
                  }}
                  activeCluster={cr.cluster}
                >
                  {cr.kind}
                </Link>
              );
            },
          },
          'cluster',
          {
            label: t('translation|Categories'),
            getValue: cr => {
              const categories = getCRDForCR(cr)?.jsonData?.status?.acceptedNames?.categories;
              return categories !== undefined ? categories.toString().split(',').join(', ') : '';
            },
          },
          'namespace',
          'labels',
          'age',
        ]}
      />
    </>
  );
}

export function CrInstanceList() {
  const { t } = useTranslation(['glossary', 'translation']);
  const crdQuery = CRD.useList({ namespace: useNamespaces() });
  const {
    items: crds,
    error: crdsError,
    errors: crdErrors,
    watchErrors: crdWatchErrors,
  } = crdQuery;

  // The child calls `useList` per entry, so iteration order must be stable
  // across fetches, otherwise hook state shuffles. Sort by cluster-qualified
  // id and derive `remountKey` from the same sorted list so a reorder doesn't
  // remount and a real membership change does (#4824).
  const classified = useMemo<ClassifiedCrd[]>(() => {
    if (!crds) return [];
    const result: ClassifiedCrd[] = [];
    for (const crd of crds) {
      const crdClass = crd.makeCRClassOrNull();
      if (crdClass) result.push({ crd, crdClass, crdSortKey: sortKey(crd) });
    }
    result.sort((a, b) => (a.crdSortKey < b.crdSortKey ? -1 : a.crdSortKey > b.crdSortKey ? 1 : 0));
    return result;
  }, [crds]);

  const remountKey = useMemo(() => fingerprint(classified.map(it => it.crdSortKey)), [classified]);

  if (crdsError && (crds?.length ?? 0) === 0 && !hasCompleteListSnapshot(crdQuery)) {
    return (
      <div role="status" aria-live="polite">
        <Empty color="error">
          {t('translation|Error getting custom resource definitions: {{ errorMessage }}', {
            errorMessage: crdsError,
          })}
        </Empty>
      </div>
    );
  }

  if (
    !crds ||
    crdQuery.isLoading ||
    ((crds?.length ?? 0) === 0 && !hasCompleteListSnapshot(crdQuery) && crdQuery.isFetching)
  ) {
    return <Loader title={t('translation|Loading custom resource definitions')} />;
  }

  return (
    <>
      <ClusterGroupErrorMessage errors={crdErrors} watchErrors={crdWatchErrors} />
      {crds.length > 0 && classified.length === 0 ? (
        <Empty>{t('translation|No CustomResourceDefinitions with usable specs were found.')}</Empty>
      ) : (
        <CrInstancesView key={remountKey} classified={classified} />
      )}
    </>
  );
}
