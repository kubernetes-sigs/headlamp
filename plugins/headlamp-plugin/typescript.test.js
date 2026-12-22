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

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const {
  assertSupportedLegacyTypeScript,
  getLegacyTypeScriptError,
  getNativeTypeScriptCommand,
  getUpgradeOverrides,
  usesNativeTypeScript,
} = require('./bin/typescript');

function fixture(t, packageJson = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-typescript-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(packageJson));
  fs.mkdirSync(path.join(directory, 'node_modules'));
  return directory;
}

function installNative(directory, metadata = {}) {
  const installed = path.join(directory, 'node_modules', '@typescript', 'native');
  fs.mkdirSync(path.join(installed, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(installed, 'package.json'),
    JSON.stringify({ name: 'typescript', version: '7.0.2', bin: { tsc: 'bin/tsc' }, ...metadata })
  );
  fs.writeFileSync(
    path.join(installed, 'bin', 'tsc'),
    'console.log(JSON.stringify(process.argv.slice(2)));'
  );
  return installed;
}

const nativeDependency = { '@typescript/native': 'npm:typescript@^7.0.2' };

function installLegacyTypeScript(directory, version) {
  const installed = path.join(directory, 'node_modules', 'typescript');
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(
    path.join(installed, 'package.json'),
    JSON.stringify({ name: 'typescript', version })
  );
  return path.join(installed, 'package.json');
}

const templateOverrides = { typescript: '5.6.2', vitest: '^5.0.4' };

test('accepts supported legacy TypeScript versions for plugin tooling', t => {
  for (const version of ['4.8.4', '5.6.2', '6.0.2']) {
    const directory = fixture(t);
    installLegacyTypeScript(directory, version);
    assert.equal(getLegacyTypeScriptError(directory), undefined);
    assert.doesNotThrow(() => assertSupportedLegacyTypeScript(directory));
  }
});

test('ignores projects without a resolved TypeScript package', t => {
  const directory = fixture(t);
  assert.equal(getLegacyTypeScriptError(directory), undefined);
});

test('explains unsupported TypeScript overrides before plugin tooling runs', t => {
  for (const version of ['4.8.3', '6.1.0', '7.0.2']) {
    const directory = fixture(t);
    const packagePath = installLegacyTypeScript(directory, version);
    const error = getLegacyTypeScriptError(directory);
    assert.match(error, new RegExp(`Unsupported TypeScript ${version.replace(/\./g, '\\.')}`));
    assert.ok(error.includes(packagePath));
    assert.match(error, />=4\.8\.4 <6\.1\.0/);
    assert.match(error, /@typescript\/native/);
    assert.match(error, /getting-started#typescript-versions/);
    assert.throws(() => assertSupportedLegacyTypeScript(directory), /Unsupported TypeScript/);
  }
});

test('shared plugin config provides ES2022 and iterable DOM APIs', t => {
  const directory = fixture(t);
  const scope = path.join(directory, 'node_modules', '@kinvolk');
  fs.mkdirSync(scope);
  fs.symlinkSync(__dirname, path.join(scope, 'headlamp-plugin'), 'junction');
  const template = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'template', 'tsconfig.json'), 'utf8')
  );
  const configPath = path.join(directory, 'tsconfig.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ...template,
      // Avoid third-party ambient libraries masking the shared lib defaults.
      compilerOptions: { ...template.compilerOptions, types: [], noEmit: true },
    })
  );
  fs.mkdirSync(path.join(directory, 'src'));
  fs.writeFileSync(
    path.join(directory, 'src', 'index.ts'),
    `const last: number | undefined = [1, 2, 3].at(-1);
const letter: string | undefined = 'plugin'.at(-1);
for (const element of document.querySelectorAll('div')) {
  element.dataset.last = String(last);
  element.textContent = letter ?? '';
}
export {};
`
  );

  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(configFile.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    directory,
    undefined,
    configPath
  );
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  assert.equal(
    diagnostics.length,
    0,
    diagnostics
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
      .join('\n')
  );
  assert.equal(parsed.options.target, ts.ScriptTarget.ES2017);
  assert.deepEqual(parsed.options.lib, [
    'lib.es2022.d.ts',
    'lib.dom.d.ts',
    'lib.dom.iterable.d.ts',
  ]);
});

test('plugin consumers infer the public cluster pre-open hook and context from the SDK', () => {
  const directory = path.join(__dirname, 'test', 'fixtures');
  const sdk = path.join(__dirname, 'lib', 'index.d.ts');
  const entry = fs.existsSync(sdk) ? sdk : path.join(__dirname, 'src', 'index.ts');
  const dependencyPaths = [path.join(__dirname, 'node_modules', '*')];
  if (!fs.existsSync(path.join(__dirname, 'node_modules'))) {
    dependencyPaths.push(path.join(__dirname, '..', '..', 'frontend', 'node_modules', '*'));
  }
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
    resolveJsonModule: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    types: [],
    baseUrl: __dirname,
    paths: { '@kinvolk/headlamp-plugin/lib': [entry], '*': dependencyPaths },
  };
  const host = ts.createCompilerHost(options);
  if (entry !== sdk) {
    // The SDK build copies frontend sources alongside its public entry point.
    const publicEntry = path.join(__dirname, 'src', 'index.ts');
    host.resolveModuleNames = (moduleNames, containingFile) =>
      moduleNames.map(moduleName => {
        const name =
          path.resolve(containingFile) === publicEntry && moduleName.startsWith('./')
            ? path.resolve(__dirname, '..', '..', 'frontend', 'src', moduleName)
            : moduleName;
        return ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
      });
  }
  const fixtureFile = path.join(directory, 'cluster-pre-open.ts');
  const program = ts.createProgram([fixtureFile], options, host);
  // Source-only builds can traverse frontend ambient declarations that the SDK build supplies.
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(
      diagnostic => !diagnostic.file || path.resolve(diagnostic.file.fileName) === fixtureFile
    );
  assert.equal(
    diagnostics.length,
    0,
    diagnostics
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
      .join('\n')
  );
});

test('default upgrades retain the full template overrides', () => {
  assert.deepEqual(getUpgradeOverrides({}, templateOverrides), {
    typescript: '5.6.2',
    vitest: '^5.0.4',
  });
});

for (const section of ['dependencies', 'devDependencies']) {
  test(`native upgrades with ${section} omit only the TypeScript template override`, () => {
    const packageJson = { [section]: nativeDependency, overrides: { custom: '1.0.0' } };
    const result = getUpgradeOverrides(packageJson, templateOverrides);
    assert.deepEqual(result, { vitest: '^5.0.4' });
    assert.deepEqual(templateOverrides, { typescript: '5.6.2', vitest: '^5.0.4' });
    assert.deepEqual(
      getUpgradeOverrides({ ...packageJson, overrides: result }, templateOverrides),
      {
        vitest: '^5.0.4',
      }
    );
    assert.deepEqual(packageJson[section], nativeDependency);
  });
}

test('default projects leave binary lookup unchanged', t => {
  const directory = fixture(t, { devDependencies: { typescript: '5.6.2' } });
  assert.equal(getNativeTypeScriptCommand(directory), undefined);
  assert.equal(usesNativeTypeScript({}), false);
  assert.equal(usesNativeTypeScript({ optionalDependencies: nativeDependency }), false);
});

for (const section of ['dependencies', 'devDependencies']) {
  test(`recognizes native compiler in ${section}`, t => {
    const directory = fixture(t, { [section]: nativeDependency });
    const installed = installNative(directory);
    assert.equal(usesNativeTypeScript({ [section]: nativeDependency }), true);
    assert.deepEqual(getNativeTypeScriptCommand(directory), {
      file: process.execPath,
      args: [path.join(installed, 'bin', 'tsc'), '--noEmit'],
    });
  });
}

test('uses project native bin rather than a competing legacy .bin', t => {
  const directory = fixture(t, { devDependencies: nativeDependency });
  const installed = installNative(directory);
  fs.mkdirSync(path.join(directory, 'node_modules', '.bin'));
  fs.writeFileSync(
    path.join(directory, 'node_modules', '.bin', 'tsc'),
    'throw new Error("legacy");'
  );
  const { file, args } = getNativeTypeScriptCommand(directory);
  assert.equal(args[0], path.join(installed, 'bin', 'tsc'));
  assert.equal(execFileSync(file, args, { encoding: 'utf8' }).trim(), '["--noEmit"]');
});

test('resolves workspace-hoisted native package from the target project', t => {
  const workspace = fixture(t);
  const installed = installNative(workspace);
  const project = path.join(workspace, 'packages', 'plugin');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({ dependencies: nativeDependency })
  );
  assert.equal(getNativeTypeScriptCommand(project).args[0], path.join(installed, 'bin', 'tsc'));
});

test('rejects a missing native package despite an installed legacy bin', t => {
  const directory = fixture(t, { devDependencies: nativeDependency });
  fs.mkdirSync(path.join(directory, 'node_modules', '.bin'));
  fs.writeFileSync(path.join(directory, 'node_modules', '.bin', 'tsc'), 'process.exit(0);');
  assert.throws(
    () => getNativeTypeScriptCommand(directory),
    error =>
      error.message.includes(directory) &&
      /@typescript\/native/.test(error.message) &&
      /npm install/.test(error.message)
  );
});

for (const version of ['5.6.2', '6.0.3', '7.1.0-beta', '8.0.0', 'not-a-version']) {
  test(`rejects unsupported native compiler version ${version}`, t => {
    const directory = fixture(t, { dependencies: nativeDependency });
    installNative(directory, { version });
    assert.throws(() => getNativeTypeScriptCommand(directory), /stable TypeScript 7/);
  });
}

test('rejects a missing compiler bin without falling back', t => {
  const directory = fixture(t, { dependencies: nativeDependency });
  const installed = installNative(directory);
  fs.unlinkSync(path.join(installed, 'bin', 'tsc'));
  assert.throws(() => getNativeTypeScriptCommand(directory), /npm install/);
});

test('rejects a package without a tsc bin', t => {
  const directory = fixture(t, { dependencies: nativeDependency });
  installNative(directory, { bin: {} });
  assert.throws(() => getNativeTypeScriptCommand(directory), /tsc/);
});

test('folder invocation succeeds after all target compilers succeed', t => {
  const root = fixture(t);
  fs.unlinkSync(path.join(root, 'package.json'));
  for (const name of ['first', 'second']) {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ dependencies: nativeDependency })
    );
    installNative(directory);
  }
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'bin', 'headlamp-plugin.js'), 'tsc', root],
    {
      encoding: 'utf8',
    }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('keeps compiler paths containing spaces as one argument', t => {
  const root = fixture(t);
  const directory = path.join(root, 'parent with spaces', 'plugin');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ dependencies: nativeDependency })
  );
  installNative(directory);
  const { file, args } = getNativeTypeScriptCommand(directory);
  assert.equal(execFileSync(file, args, { encoding: 'utf8' }).trim(), '["--noEmit"]');
});
