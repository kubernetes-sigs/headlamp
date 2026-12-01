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

/**
 * This plugin listens to Headlamp events and shows a snackbar with the event type and the name of the resource,
 * except for OBJECT_EVENTS, which are ignored.
 */
import {
  DefaultHeadlampEvents,
  getPluginTranslation,
  HeadlampEvent,
  registerAppBarAction,
  registerHeadlampEventCallback,
} from '@kinvolk/headlamp-plugin/lib';
import { useSnackbar } from 'notistack';
import React from 'react';

let alreadyRegisteredEventHandler = false;
const pluginName = '@headlamp-k8s/headlamp-events';

type TranslatedEvent = {
  event: HeadlampEvent;
  message: string;
};

/**
 * Read a resource name from an event payload when one is available.
 *
 * @param event The Headlamp event whose optional `data.resource` is inspected.
 * @returns The resource name, or `undefined` for payloads without a named resource.
 */
function getResourceName(event: HeadlampEvent): string | undefined {
  if (!event.data || typeof event.data !== 'object' || !('resource' in event.data)) {
    return undefined;
  }

  const resource = event.data.resource as { getName?: () => string } | undefined;
  return resource?.getName?.();
}

function EventNotifier() {
  const { enqueueSnackbar, closeSnackbar } = useSnackbar();
  const [currentEvent, setCurrentEvent] = React.useState<TranslatedEvent | null>(null);
  const snackbarKey = React.useRef('');
  const timeoutHandler = React.useRef<NodeJS.Timeout | null>(null);

  React.useEffect(() => {
    // This should happen only once
    if (!alreadyRegisteredEventHandler) {
      registerHeadlampEventCallback(async (event: HeadlampEvent) => {
        const t = await getPluginTranslation(pluginName);
        const resourceName = getResourceName(event);
        const message = resourceName
          ? t('Headlamp Event: {{type}}, {{name}}', {
              type: event.type,
              name: resourceName,
            })
          : t('Headlamp Event: {{type}}', { type: event.type });
        setCurrentEvent({ event, message });
      });
      alreadyRegisteredEventHandler = true;
    }
  }, []);

  React.useEffect(() => {
    if (!currentEvent) {
      return;
    }

    const { event, message } = currentEvent;

    // Ignore OBJECT_EVENTS for now
    if (event.type === DefaultHeadlampEvents.OBJECT_EVENTS) {
      return;
    }

    if (snackbarKey.current !== event.type || !timeoutHandler.current) {
      if (!!snackbarKey.current) {
        closeSnackbar(snackbarKey.current);
      }
      snackbarKey.current = event.type;

      enqueueSnackbar(message, {
        key: event.type,
        anchorOrigin: {
          vertical: 'bottom',
          horizontal: 'center',
        },
        persist: true,
      });
    }

    // Handle snackbar hiding after a timeout. We do it manually because we want to
    // extend the timeout if we receive another event of the same type.
    if (!!timeoutHandler.current) {
      clearTimeout(timeoutHandler.current);
    }

    timeoutHandler.current = setTimeout(() => {
      closeSnackbar(event.type);

      timeoutHandler.current = null;

      if (snackbarKey.current === event.type) {
        snackbarKey.current = '';
      }
    }, 5000);
  }, [currentEvent]);

  return null;
}

registerAppBarAction(EventNotifier);
