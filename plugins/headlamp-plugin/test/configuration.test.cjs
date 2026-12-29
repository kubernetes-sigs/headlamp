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

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { removeFixture } = require('./helpers/cleanup.cjs');
const { load } = require('./helpers/source.cjs');

function fixture(t) {
  const cwd = process.cwd();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-config-')));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    removeFixture(dir);
  });
  return dir;
}

test('translation configuration prefers explicit locales, otherwise scans folders or falls back to English', t => {
  const dir = fixture(t);
  const config = () => load('config/i18next.config.cjs');
  assert.equal(config().locales.join(), 'en');
  fs.mkdirSync('locales/fr', { recursive: true });
  assert.equal(config().locales.join(), 'fr');
  fs.writeFileSync('package.json', JSON.stringify({ headlamp: { i18n: ['en', 'de'] } }));
  const explicit = config();
  assert.equal(explicit.locales.join(), 'en,de');
  assert.equal(explicit.extract.output, path.join(dir, 'locales/{{language}}/{{namespace}}.json'));
  assert.equal(explicit.extract.defaultValue('Name//context:menu', 'translation', 'en'), 'Name');
  assert.equal(explicit.extract.defaultValue('Name', 'translation', 'en'), 'Name');
  assert.equal(explicit.extract.defaultValue('Name', 'translation', 'en', 'Explicit'), 'Explicit');
  assert.equal(explicit.extract.defaultValue('Name', 'translation', 'fr'), '');
  fs.writeFileSync('package.json', '{');
  const warnings = [];
  assert.equal(
    load('config/i18next.config.cjs', {
      console: { ...console, warn: (...args) => warnings.push(args) },
    }).locales.join(),
    'fr'
  );
  assert.equal(warnings.length, 1);
});

test('name injection walks from source files, skips malformed parents, and preserves explicit namespaces', t => {
  const dir = fixture(t);
  fs.writeFileSync('package.json', JSON.stringify({ name: '@example/parent' }));
  fs.mkdirSync('nested/src', { recursive: true });
  fs.writeFileSync('nested/package.json', '{');
  const loader = load('config/plugin-name-injection-loader.cjs');
  const file = path.join(dir, 'nested/src/component.tsx');
  assert.equal(
    loader.call({ resourcePath: file }, 'useTranslation()'),
    'useTranslation("@example/parent")'
  );
  assert.equal(
    loader.call({ resourcePath: file }, 'useTranslation("explicit")'),
    'useTranslation("explicit")'
  );
  assert.equal(loader.call({ resourcePath: file }, 'const x = 1;'), 'const x = 1;');
  fs.unlinkSync('package.json');
  assert.equal(
    load('config/plugin-name-injection-loader.cjs').call(
      { resourcePath: path.join(path.parse(dir).root, 'orphan.ts') },
      'useTranslation()'
    ),
    'useTranslation()'
  );
  fs.writeFileSync('package.json', JSON.stringify({ version: '1.0.0' }));
  assert.equal(
    loader.call(
      { resourcePath: file },
      'useTranslation()'
    ),
    'useTranslation()'
  );
  fs.writeFileSync('package.json', JSON.stringify({ name: '@example/default' }));
  assert.equal(
    load('config/plugin-name-injection-loader.cjs').call({}, 'useTranslation()'),
    'useTranslation("@example/default")'
  );
});

test('Rsbuild configuration keeps external globals compatible with plugin consumers', () => {
  const marker = () => ({ name: 'marker' });
  let svgrConfiguration;
  const module = load('config/rsbuild.config.mjs', {
    mocks: {
      '@rsbuild/core': { defineConfig: value => value },
      '@rsbuild/plugin-react': { pluginReact: marker },
      '@rsbuild/plugin-node-polyfill': { pluginNodePolyfill: marker },
      '@rsbuild/plugin-svgr': {
        pluginSvgr(options) {
          svgrConfiguration = options;
          return marker();
        },
      },
      '@rsbuild/plugin-umd': { pluginUmd: marker },
    },
  });
  assert.equal(module.resolveExternal('react'), 'pluginLib.React');
  assert.equal(module.resolveExternal('@mui/material/Button'), 'pluginLib.MuiMaterial.Button');
  assert.equal(module.resolveExternal('unrecognized'), undefined);
  assert.equal(module.resolveExternal(undefined), undefined);
  assert.equal(module.default.output.filename.js, 'main.js');
  assert.equal(module.default.output.injectStyles, true);
  assert.equal(svgrConfiguration.svgrOptions.exportType, 'default');
});

test('Storybook Rsbuild setup configures environment definitions and aliases', () => {
  const marker = () => ({ name: 'marker' });
  const config = load('config/.storybook/main.mjs', {
    mocks: {
      '@rsbuild/plugin-react': { pluginReact: marker },
      '@rsbuild/plugin-node-polyfill': { pluginNodePolyfill: marker },
    },
  }).default;
  const input = { plugins: [], resolve: { alias: { keep: 'kept' } } };
  return config.rsbuildFinal(input).then(result => {
    assert.equal(result, input);
    assert.equal(result.resolve.alias.keep, 'kept');
    assert.ok(
      result.resolve.alias['@kinvolk/headlamp-plugin/lib/k8s'].endsWith(
        path.join('lib', 'lib', 'k8s')
      )
    );
    assert.ok(result.source.define['import.meta.env']);
    assert.equal(JSON.stringify(result.plugins.map(plugin => plugin.name)), '["marker","marker"]');
  });
});

test('Storybook preview selects themes and provides query and mock contexts', () => {
  const initialize = [];
  const makeTheme = [];
  const theme = load('config/.storybook/HeadlampTheme.js', {
    mocks: {
      'storybook/theming/create': { create: options => options },
      './headlamp_light.svg': 'logo.svg',
    },
  }).default;
  let configured;
  load('config/.storybook/manager.js', {
    mocks: {
      'storybook/manager-api': {
        addons: {
          setConfig: config => {
            configured = config;
          },
        },
      },
      './HeadlampTheme': theme,
    },
  });
  assert.equal(configured.theme.brandImage, 'logo.svg');
  class QueryClient {
    constructor(options) {
      this.options = options;
    }
  }
  const view = load('config/.storybook/preview.tsx', {
    mocks: {
      './index.css': {},
      './baseMocks': { baseMocks: ['base'], fallbackMocks: ['fallback'] },
      '@mui/material/styles': { ThemeProvider: 'theme' },
      '@tanstack/react-query': { QueryClient, QueryClientProvider: 'query' },
      'msw-storybook-addon': {
        initialize: options => initialize.push(options),
        mswLoader: 'loader',
      },
      '@storybook/addon-docs/blocks': {
        Title: 'title',
        Subtitle: 'subtitle',
        Description: 'description',
        Primary: 'primary',
        Controls: 'controls',
      },
      '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes': {
        darkTheme: 'dark',
        lightTheme: 'light',
      },
      '@kinvolk/headlamp-plugin/lib/lib/themes': {
        createMuiTheme: theme => {
          makeTheme.push(theme);
          return theme;
        },
      },
    },
  });
  for (const value of ['#1f1f1f', '#FFF'])
    view.decorators[0](() => null, { globals: { backgrounds: { value } } });
  assert.deepEqual(makeTheme, ['dark', 'light']);
  assert.equal(initialize[0].onUnhandledRequest, 'warn');
  assert.equal(view.queryClient.options.defaultOptions.queries.retry, false);
  assert.equal(view.parameters.msw.handlers.base[0], 'base');
  assert.ok(view.parameters.docs.page());
});
