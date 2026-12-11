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

import { describe, expect, it } from 'vitest';
import App from '../../App';
import { makeCustomResourceClass } from './crd';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

describe('makeCustomResourceClass', () => {
  it('keeps the plural name of the deprecated tuple arguments', () => {
    const WidgetClass = makeCustomResourceClass([['example.com', 'v1', 'widgets']], true);

    expect(WidgetClass.apiName).toBe('widgets');
    expect(WidgetClass.listRoute).toBe('widgets');
    expect(WidgetClass.apiVersion).toEqual(['example.com/v1']);
    expect(WidgetClass.isNamespaced).toBe(true);
  });

  it('uses the names of the object arguments', () => {
    const WidgetClass = makeCustomResourceClass({
      apiInfo: [{ group: 'example.com', version: 'v1' }],
      kind: 'Widget',
      pluralName: 'widgets',
      singularName: 'widget',
      isNamespaced: false,
    });

    expect(WidgetClass.apiName).toBe('widgets');
    expect(WidgetClass.kind).toBe('Widget');
    expect(WidgetClass.isNamespaced).toBe(false);
  });
});
