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
import type Node from '../../lib/k8s/node';
import { SectionBox } from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

export interface RuntimeHandlersSectionProps {
  node: Node;
}

/**
 * The container runtime handlers a node offers, with the features each one supports.
 * A RuntimeClass refers to a handler by name, and pods with hostUsers: false need a
 * handler that supports user namespaces.
 */
export default function RuntimeHandlersSection({ node }: RuntimeHandlersSectionProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const handlers = node.status?.runtimeHandlers ?? [];

  if (handlers.length === 0) {
    return null;
  }

  function supported(value?: boolean) {
    if (value === undefined) {
      return t('translation|Unknown');
    }
    return value ? t('translation|Yes') : t('translation|No');
  }

  return (
    <SectionBox title={t('glossary|Runtime Handlers')}>
      <SimpleTable
        data={handlers}
        columns={[
          {
            label: t('translation|Name'),
            // The handler with an empty name is the runtime's default handler.
            getter: handler => handler.name || t('translation|Default'),
          },
          {
            label: t('translation|Recursive Read-Only Mounts'),
            getter: handler => supported(handler.features?.recursiveReadOnlyMounts),
          },
          {
            label: t('translation|User Namespaces'),
            getter: handler => supported(handler.features?.userNamespaces),
          },
        ]}
      />
    </SectionBox>
  );
}
