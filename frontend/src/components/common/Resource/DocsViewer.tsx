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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import type { TreeItem as TreeItemComponent } from '@mui/x-tree-view/TreeItem';
import type { TreeView as TreeViewComponent } from '@mui/x-tree-view/TreeView';
import React from 'react';
import { useTranslation } from 'react-i18next';
import getDocDefinitions from '../../../lib/docs';
import Empty from '../EmptyContent';
import Loader from '../Loader';

type TreeComponents = {
  TreeItem: typeof TreeItemComponent;
  TreeView: typeof TreeViewComponent;
};

export interface DocsViewerProps {
  docSpecs: { apiVersion?: string; kind: string }[];
}

function DocsViewer(props: DocsViewerProps) {
  const { docSpecs } = props;
  const [docs, setDocs] = React.useState<
    (
      | {
          data: null;
          error: any;
          kind: string;
        }
      | {
          data: any;
          error: null;
          kind: string;
        }
      | undefined
    )[]
  >([]);
  const [treeComponents, setTreeComponents] = React.useState<TreeComponents | null>(null);
  const [docsLoading, setDocsLoading] = React.useState(false);
  const [treeFailed, setTreeFailed] = React.useState(false);
  const { t } = useTranslation();

  React.useEffect(() => {
    let cancelled = false;
    setDocsLoading(true);
    setTreeFailed(false);
    // Load @mui/x-tree-view alongside OpenAPI docs so the tree view stays out of initial startup.
    const treePromise =
      docSpecs.length > 0
        ? Promise.all([
            import('@mui/x-tree-view/TreeView'),
            import('@mui/x-tree-view/TreeItem'),
          ]).then(([{ TreeView }, { TreeItem }]) => ({ TreeView, TreeItem }))
        : Promise.resolve(null);

    // fetch docSpecs for all the resources specified
    Promise.all([
      Promise.allSettled(
        docSpecs.map(docSpec => {
          return getDocDefinitions(docSpec.apiVersion ?? '', docSpec.kind);
        })
      ),
      treePromise,
    ])
      .then(([values, loadedTree]) => {
        if (cancelled) {
          return;
        }
        const docSpecsFromApi = values.map((value, index) => {
          if (value.status === 'fulfilled') {
            return {
              data: value.value,
              error: null,
              kind: docSpecs[index].kind,
            };
          } else if (value.status === 'rejected') {
            return {
              data: null,
              error: value.reason,
              kind: docSpecs[index].kind,
            };
          }
        });
        if (loadedTree) {
          setTreeComponents(loadedTree);
        }
        setDocsLoading(false);
        setDocs(docSpecsFromApi);
      })
      .catch(error => {
        if (!cancelled) {
          console.error('Failed to load the documentation tree view:', error);
          setTreeFailed(true);
          setDocsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [docSpecs]);

  function makeItems(TreeItem: typeof TreeItemComponent, name: string, value: any, key: string) {
    return (
      <TreeItem
        key={key}
        nodeId={`${key}`}
        label={
          <div>
            <Typography display="inline">{name}</Typography>&nbsp;
            <Typography display="inline" color="textSecondary" variant="caption">
              ({value.type})
            </Typography>
          </div>
        }
      >
        <Typography color="textSecondary">{value.description}</Typography>
        {Object.entries(value.properties || {}).map(([name, value], i) =>
          makeItems(TreeItem, name, value, `${key}_${i}`)
        )}
      </TreeItem>
    );
  }

  return (
    <>
      {docsLoading ? (
        <Loader title={t('Loading documentation')} />
      ) : treeFailed ? (
        <Empty color="error">{t('Failed to load this view. Please try reloading the app.')}</Empty>
      ) : docs.length === 0 ? (
        <Empty>{t('No documentation available.')}</Empty>
      ) : (
        docs.map((docSpec: any, idx: number) => {
          if (!docSpec.error && !docSpec.data) {
            return (
              <Empty key={`empty_msg_${idx}`}>
                {t('No documentation for type {{ docsType }}.', {
                  docsType: docSpec?.kind?.trim() || '""',
                })}
              </Empty>
            );
          }
          if (docSpec.error) {
            return (
              <Empty color="error" key={`empty_msg_${idx}`}>
                {docSpec.error.message}
              </Empty>
            );
          }
          if (docSpec.data && treeComponents) {
            const { TreeView, TreeItem } = treeComponents;
            return (
              <Box p={2} key={`docs_${idx}`}>
                <Typography>
                  {t('Showing documentation for: {{ docsType }}', {
                    docsType: docSpec.kind.trim(),
                  })}
                </Typography>
                <TreeView
                  sx={{ flexGrow: 1, maxWidth: 400 }}
                  defaultCollapseIcon={<Icon icon="mdi:chevron-down" />}
                  defaultExpandIcon={<Icon icon="mdi:chevron-right" />}
                >
                  {Object.entries(docSpec.data.properties || {}).map(([name, value], i) =>
                    makeItems(TreeItem, name, value, i.toString())
                  )}
                </TreeView>
              </Box>
            );
          }
        })
      )}
    </>
  );
}

export default DocsViewer;
