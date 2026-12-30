/*
 * Copyright 2026 The Kubernetes Authors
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

import { act } from '@testing-library/react';
import { Server, type ServerOptions } from 'mock-socket';

type ConnectionOptions = ServerOptions & {
  jsonProtocol?: boolean;
};

class Queue<T> {
  private items: T[] = [];
  private waiters: Array<(value: T) => void> = [];

  put(item: T) {
    const resolve = this.waiters.shift();
    if (resolve) resolve(item);
    else this.items.push(item);
  }

  get(): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise(resolve => this.waiters.push(resolve));
  }
}

export default class WebSocketMock {
  static instances: WebSocketMock[] = [];

  readonly server: Server;
  readonly messages: unknown[] = [];
  readonly messagesToConsume = new Queue<unknown>();
  private readonly connectedPromise: Promise<unknown>;
  private readonly closedPromise: Promise<void>;
  private readonly serialize: (value: unknown) => unknown;
  private readonly deserialize: (value: unknown) => unknown;

  static clean() {
    for (const instance of WebSocketMock.instances) instance.close();
    WebSocketMock.instances = [];
  }

  constructor(url: string, options: ConnectionOptions = {}) {
    WebSocketMock.instances.push(this);
    const { jsonProtocol = false, ...serverOptions } = options;
    this.serialize = jsonProtocol ? JSON.stringify : value => value;
    this.deserialize = jsonProtocol ? value => JSON.parse(String(value)) : value => value;
    this.server = new Server(url, serverOptions);
    this.connectedPromise = new Promise(resolve => this.server.on('connection', resolve));
    this.closedPromise = new Promise(resolve => this.server.on('close', () => resolve()));
    this.server.on('connection', socket => {
      socket.on('message', message => {
        const parsed = this.deserialize(message);
        this.messages.push(parsed);
        this.messagesToConsume.put(parsed);
      });
    });
  }

  get connected() {
    return act(async () => this.connectedPromise);
  }

  get closed() {
    return act(async () => this.closedPromise);
  }

  get nextMessage() {
    return this.messagesToConsume.get();
  }

  on(eventName: string, callback: (...args: any[]) => void) {
    this.server.on(eventName, callback);
  }

  send(message: unknown) {
    act(() => this.server.emit('message', this.serialize(message)));
  }

  close(options?: Parameters<Server['close']>[0]) {
    act(() => this.server.close(options));
  }

  error(options?: Parameters<Server['close']>[0]) {
    act(() => this.server.emit('error', null));
    this.server.close(options);
  }
}
