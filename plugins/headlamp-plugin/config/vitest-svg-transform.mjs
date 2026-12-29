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

import { transform } from '@svgr/core';
import { transform as transformJavaScript } from 'esbuild';
import { readFileSync } from 'node:fs';

/**
 * Provide the SVG module shapes that Vitest needs to match the production Rsbuild configuration.
 *
 * @param {{ componentByDefault?: boolean }} options - Whether a plain SVG import is a component.
 * @returns {import('vite').Plugin} Vitest transform plugin.
 */
export function svgTestTransform({ componentByDefault = false } = {}) {
  return {
    name: 'headlamp-vitest-svg',
    enforce: 'pre',
    async transform(_source, id) {
      const [filePath, query = ''] = id.split('?', 2);
      if (!filePath.endsWith('.svg')) return null;
      if (!query.split('&').includes('react') && (!componentByDefault || query)) return null;

      const component = await transform(
        readFileSync(filePath, 'utf8'),
        {
          plugins: ['@svgr/plugin-jsx'],
          prettier: false,
          svgo: false,
          titleProp: true,
          ref: true,
        },
        { componentName: 'SvgComponent', filePath }
      );
      const result = await transformJavaScript(component, {
        format: 'esm',
        jsx: 'automatic',
        loader: 'jsx',
        sourcemap: 'inline',
        target: 'es2020',
      });
      return {
        code: result.code,
        map: null,
      };
    },
  };
}
