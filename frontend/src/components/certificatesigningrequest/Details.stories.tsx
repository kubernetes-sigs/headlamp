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

import { Decorator, Meta, StoryFn } from '@storybook/react';
import { http, HttpResponse } from 'msw';
import { useLayoutEffect } from 'react';
import type { KubeCertificateSigningRequest } from '../../lib/k8s/certificateSigningRequest';
import { API_BASE, TestContext } from '../../test';
import CertificateSigningRequestDetails from './Details';
import { CSR_DUMMY_DATA } from './storyHelper';

const pendingCSR = CSR_DUMMY_DATA[0];
const issuedCSR = CSR_DUMMY_DATA[1];
const deniedCSR = CSR_DUMMY_DATA[2];

const collectionPath = '/apis/certificates.k8s.io/v1/certificatesigningrequests';
const collectionUrl = `${API_BASE}${collectionPath}`;
const detailsUrl = (name: string) => `${collectionUrl}/${name}`;
const approvalUrl = (name: string) => `${detailsUrl(name)}/approval`;

/** The details view also watches the collection for the object it shows. */
const collectionWatch = http.get(collectionUrl, () => HttpResponse.error());

const emptyEvents = http.get(`${API_BASE}/api/v1/events`, () =>
  HttpResponse.json({
    kind: 'EventList',
    items: [],
    metadata: {},
  })
);

type WatchDelivery = (updated: KubeCertificateSigningRequest) => void;

interface CSRStoryMock {
  readonly csrName: string;
  getCurrent: () => KubeCertificateSigningRequest;
  update: (updated: KubeCertificateSigningRequest) => void;
  reset: () => void;
  registerWatch: (deliver: WatchDelivery) => () => void;
}

function createCSRStoryMock(initialCSR: KubeCertificateSigningRequest): CSRStoryMock {
  let currentCSR = initialCSR;
  const watchDeliveries = new Set<WatchDelivery>();

  return {
    csrName: initialCSR.metadata.name,
    getCurrent: () => currentCSR,
    update: updated => {
      currentCSR = updated;
      watchDeliveries.forEach(deliver => deliver(updated));
    },
    reset: () => {
      currentCSR = initialCSR;
    },
    registerWatch: deliver => {
      watchDeliveries.add(deliver);
      return () => {
        watchDeliveries.delete(deliver);
      };
    },
  };
}

function isCSRWatchUrl(rawUrl: string | URL, csrName: string): boolean {
  try {
    const parsed = new URL(String(rawUrl));
    return (
      parsed.pathname.endsWith(collectionPath) &&
      parsed.searchParams.get('watch') === '1' &&
      parsed.searchParams.get('fieldSelector') === `metadata.name=${csrName}`
    );
  } catch {
    return false;
  }
}

function isMultiplexerUrl(rawUrl: string | URL): boolean {
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.pathname.endsWith('/wsMultiplexer');
  } catch {
    return false;
  }
}

class MockCSRWatchWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly protocol = '';
  readonly extensions = '';
  readonly bufferedAmount = 0;

  binaryType: BinaryType = 'blob';
  readyState: number = MockCSRWatchWebSocket.CONNECTING;

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  private readonly mock: CSRStoryMock;
  private readonly isMultiplexer: boolean;
  private readonly unsubscribers = new Map<string, () => void>();

  constructor(url: string | URL, mock: CSRStoryMock, isMultiplexer: boolean) {
    super();
    this.url = String(url);
    this.mock = mock;
    this.isMultiplexer = isMultiplexer;

    queueMicrotask(() => {
      if (this.readyState !== MockCSRWatchWebSocket.CONNECTING) {
        return;
      }
      this.readyState = MockCSRWatchWebSocket.OPEN;

      if (!this.isMultiplexer) {
        const unsubscribe = this.mock.registerWatch(updated => {
          this.emitMessage(JSON.stringify({ type: 'MODIFIED', object: updated }));
        });
        this.unsubscribers.set('direct', unsubscribe);
      }

      const openEvent = new Event('open');
      this.onopen?.(openEvent);
      this.dispatchEvent(openEvent);
    });
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (!this.isMultiplexer || typeof data !== 'string') {
      return;
    }

    try {
      const msg = JSON.parse(data) as {
        type?: string;
        clusterId?: string;
        path?: string;
        query?: string;
      };
      const subKey = `${msg.clusterId ?? ''}:${msg.path ?? ''}:${msg.query ?? ''}`;

      if (
        msg.type === 'REQUEST' &&
        msg.path?.endsWith(collectionPath) &&
        new URLSearchParams(msg.query ?? '').get('fieldSelector') ===
          `metadata.name=${this.mock.csrName}`
      ) {
        this.unsubscribers.get(subKey)?.();
        const unsubscribe = this.mock.registerWatch(updated => {
          this.emitMessage(
            JSON.stringify({
              type: 'DATA',
              clusterId: msg.clusterId ?? '',
              path: msg.path ?? '',
              query: msg.query ?? '',
              data: JSON.stringify({ type: 'MODIFIED', object: updated }),
            })
          );
        });
        this.unsubscribers.set(subKey, unsubscribe);
      } else if (msg.type === 'CLOSE') {
        this.unsubscribers.get(subKey)?.();
        this.unsubscribers.delete(subKey);
      }
    } catch {
      // Ignore non-JSON frames.
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === MockCSRWatchWebSocket.CLOSED) {
      return;
    }
    this.readyState = MockCSRWatchWebSocket.CLOSED;
    this.unsubscribers.forEach(unsubscribe => unsubscribe());
    this.unsubscribers.clear();

    const closeEvent = new CloseEvent('close', { code, reason, wasClean: true });
    this.onclose?.(closeEvent);
    this.dispatchEvent(closeEvent);
  }

  private emitMessage(payload: string): void {
    if (this.readyState !== MockCSRWatchWebSocket.OPEN) {
      return;
    }
    const messageEvent = new MessageEvent('message', { data: payload });
    this.onmessage?.(messageEvent);
    this.dispatchEvent(messageEvent);
  }
}

function withCSRWatchMock(mock: CSRStoryMock): Decorator {
  return Story => {
    useLayoutEffect(() => {
      mock.reset();
      const OriginalWebSocket = globalThis.WebSocket;
      if (!OriginalWebSocket) {
        return;
      }

      globalThis.WebSocket = new Proxy(OriginalWebSocket, {
        construct(target, args, newTarget) {
          const [rawUrl] = args as [string | URL, (string | string[])?];
          if (isCSRWatchUrl(rawUrl, mock.csrName)) {
            return new MockCSRWatchWebSocket(rawUrl, mock, false) as unknown as WebSocket;
          }
          if (isMultiplexerUrl(rawUrl)) {
            return new MockCSRWatchWebSocket(rawUrl, mock, true) as unknown as WebSocket;
          }
          return Reflect.construct(target, args, newTarget);
        },
      });

      return () => {
        globalThis.WebSocket = OriginalWebSocket;
        mock.reset();
      };
    }, []);

    return <Story />;
  };
}

export default {
  title: 'CertificateSigningRequest/Details',
  component: CertificateSigningRequestDetails,
  argTypes: {},
} as Meta;

const Template: StoryFn<{ name: string }> = args => {
  return (
    <TestContext routerMap={{ name: args.name }}>
      <CertificateSigningRequestDetails />
    </TestContext>
  );
};

const handlersFor = (csr: (typeof CSR_DUMMY_DATA)[number], mock?: CSRStoryMock) => ({
  msw: {
    handlers: {
      story: [
        http.get(detailsUrl(csr.metadata.name), () =>
          HttpResponse.json(mock ? mock.getCurrent() : csr)
        ),
        http.put(approvalUrl(csr.metadata.name), async ({ request }) => {
          const body = (await request.json()) as KubeCertificateSigningRequest;
          mock?.update(body);
          return HttpResponse.json(body);
        }),
        collectionWatch,
        emptyEvents,
      ],
    },
  },
});

const pendingCSRMock = createCSRStoryMock(pendingCSR);

export const Pending = Template.bind({});
Pending.args = { name: pendingCSR.metadata.name };
Pending.parameters = handlersFor(pendingCSR, pendingCSRMock);
Pending.decorators = [withCSRWatchMock(pendingCSRMock)];

export const Issued = Template.bind({});
Issued.args = { name: issuedCSR.metadata.name };
Issued.parameters = handlersFor(issuedCSR);

export const Denied = Template.bind({});
Denied.args = { name: deniedCSR.metadata.name };
Denied.parameters = handlersFor(deniedCSR);

export const Loading = Template.bind({});
Loading.args = { name: pendingCSR.metadata.name };
Loading.parameters = {
  storyshots: { disable: true },
  msw: {
    handlers: {
      story: [
        http.get(detailsUrl(pendingCSR.metadata.name), () => new Promise(() => {})),
        collectionWatch,
        emptyEvents,
      ],
    },
  },
};

export const Error = Template.bind({});
Error.args = { name: pendingCSR.metadata.name };
Error.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(detailsUrl(pendingCSR.metadata.name), () => HttpResponse.error()),
        collectionWatch,
        emptyEvents,
      ],
    },
  },
};
