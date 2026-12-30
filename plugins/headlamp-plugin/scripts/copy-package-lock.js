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

const fs = require('fs');
const path = require('path');
const child_process = require('child_process');

/**
 * Run a required maintenance command and stop if it does not complete successfully.
 *
 * @param {string} command - Executable name.
 * @param {string[]} args - Command arguments.
 * @param {import('child_process').SpawnSyncOptions} [options] - Optional process settings.
 */
function run(command, args, options = {}) {
  const result = child_process.spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}.`);
  }
}

/**
 * Run npm through its JavaScript entry point to avoid platform-specific shell wrappers.
 *
 * @param {string[]} args - npm arguments.
 * @param {import('child_process').SpawnSyncOptions} [options] - Optional process settings.
 */
function runNpm(args, options = {}) {
  if (process.env.npm_execpath) {
    run(process.execPath, [process.env.npm_execpath, ...args], options);
  } else {
    run('npm', args, options);
  }
}

/**
 * Copies the package-lock.json file to the template folder and modifies its contents.
 */
function copyPackageLock() {
  // Remove all kinvolk-headlamp-plugin*.tgz
  const oldTgzFiles = fs.readdirSync('.').filter(file => file.startsWith('kinvolk-headlamp-plugin') && file.endsWith('.tgz'));
  oldTgzFiles.forEach(file => {
    console.log(`copy_package_lock: Removing old package file ${file}`);
    fs.rmSync(file, { force: true })
  });

  // Build a .tgz package. "npm run build && npm pack"
  console.log('copy_package_lock: Building kinvolk-headlamp-plugin package...');
  runNpm(['run', 'build']);
  runNpm(['pack']);

  // Get filename of new kinvolk-headlamp-plugin*.tgz
  const tgzFiles = fs.readdirSync('.').filter(file => file.startsWith('kinvolk-headlamp-plugin') && file.endsWith('.tgz'));
  if (tgzFiles.length === 0) {
    console.error('copy_package_lock: Error: No kinvolk-headlamp-plugin*.tgz file found after npm pack');
    process.exit(1);
  }
  const tgzFile = tgzFiles[0];
  console.log(`copy_package_lock: Found package file ${tgzFile}`);

  // Make a tmp mypkgtmp with bin/headlamp-plugin.js create mypkgtmp
  // If mypkgtmp exists remove it first
  const packageName = 'mypkgtmp';
  if (fs.existsSync(packageName)) {
    fs.rmSync(packageName, { recursive: true, force: true });
  }
  run(process.execPath, ['bin/headlamp-plugin.js', 'create', packageName, '--noinstall']);

  // npm i the .tgz into mypkgtmp
  console.log(`copy_package_lock: Installing package ${tgzFile} into temporary folder...`);
  runNpm(['install', path.join('..', tgzFile)], { cwd: packageName });

  // Remove the node_modules inside packageName, and run npm install again.
  // This is necessary to ensure that the package-lock.json file is stabalized.
  console.log('copy_package_lock: Removing node_modules and reinstalling to stabalize packages...');
  fs.rmSync(path.join(packageName, 'node_modules'), { recursive: true, force: true });
  runNpm(['install'], { cwd: packageName });

  // Remove the node_modules and run "npm ci" to confirm it's ok.
  console.log('copy_package_lock: Removing node_modules and running "npm ci" to confirm it is ok...');
  fs.rmSync(path.join(packageName, 'node_modules'), { recursive: true, force: true });
  runNpm(['ci'], { cwd: packageName });

  // copy mypkgtmp/package-lock.json into template/package-lock.json
  fs.copyFileSync(`${packageName}/package-lock.json`, 'template/package-lock.json');

  // Clean up temporary package
  console.log('copy_package_lock: Cleaning up temporary package...');
  fs.rmSync(packageName, { recursive: true, force: true });

  // replace in file template/package-lock.json  packageName with $${name}
  // just do a search / replace in the file
  let packageLockContent = fs.readFileSync('template/package-lock.json', 'utf8');
  // Use a replacer function so the replacement string is inserted literally as $${name}
  packageLockContent = packageLockContent.replace(new RegExp(packageName, 'g'), () => '$${name}');

  // Replace the packed dependency with the version placeholder used by generated plugins.
  const mainPackageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const pluginVersion = mainPackageJson.version;
  const tgzPattern = new RegExp(`"@kinvolk/headlamp-plugin": "file:\\.\\./${tgzFile.replace(/\./g, '\\.')}"`, 'g');
  packageLockContent = packageLockContent.replace(
    tgzPattern,
    () => '"@kinvolk/headlamp-plugin": "^$${headlamp-plugin-version}"'
  );

  // Also replace the resolved fields for @kinvolk/headlamp-plugin in 
  // template/package-lock.json to match the version from main package.json
  //
  // Example of the change:
  //    "packages": {
  //      ...
  //      "node_modules/@kinvolk/headlamp-plugin": {
  //        ...
  // -      "resolved": "file:../kinvolk-headlamp-plugin-0.13.0-alpha.13.tgz",
  // +      "resolved": "https://registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-0.13.0-alpha.13.tgz",
  const resolvedPattern = new RegExp(`"resolved": "file:\\.\\./${tgzFile.replace(/\./g, '\\.')}"`, 'g');
  const resolvedReplacement = `"resolved": "https://registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-${pluginVersion}.tgz"`;
  packageLockContent = packageLockContent.replace(resolvedPattern, resolvedReplacement);

  // Leave out the integrity of @kinvolk/headlamp-plugin. It's the one of the local
  // "npm pack" above, and the published package never matches it (it even contains
  // this file), so "npm ci" would fail with EINTEGRITY after "create --noinstall".
  // "create" sets the integrity from the npm registry when it installs.
  const packageLock = JSON.parse(packageLockContent);
  const headlampPluginLock = packageLock.packages?.['node_modules/@kinvolk/headlamp-plugin'];
  if (headlampPluginLock) {
    delete headlampPluginLock.integrity;
  }
  packageLockContent = JSON.stringify(packageLock, null, 2) + '\n';

  fs.writeFileSync('template/package-lock.json', packageLockContent);
  console.log('copy_package_lock: Updated template/package-lock.json');
}

copyPackageLock();
