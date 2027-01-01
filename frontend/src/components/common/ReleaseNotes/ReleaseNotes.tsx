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

import React from 'react';
import semver from 'semver';
import UpdatePopup from './UpdatePopup';

// Keep the markdown renderer and its dependency graph out of memory until the modal opens.
const ReleaseNotesModal = React.lazy(() => import('./ReleaseNotesModal'));

/** Releases used when the desktop build does not name its own repository. */
const defaultReleaseRepository = 'kinvolk/headlamp';

function getAppVersion(): string | null {
  try {
    return localStorage.getItem('app_version');
  } catch (error) {
    console.warn('Failed to read app_version from localStorage:', error);
    return null;
  }
}

function setAppVersion(value: string): void {
  try {
    localStorage.setItem('app_version', value);
  } catch (error) {
    console.warn('Failed to store app_version in localStorage:', error);
  }
}

function getIsUpdateCheckingDisabled(): boolean {
  try {
    const rawValue = localStorage.getItem('disable_update_check');
    if (!rawValue) {
      return false;
    }
    return Boolean(JSON.parse(rawValue));
  } catch (error) {
    console.warn('Failed to read disable_update_check from localStorage:', error);
    return false;
  }
}

/**
 * Show notes for the installed desktop version and offer only stable app updates.
 * @returns The release notes modal or update prompt, depending on the installed version.
 */
export default function ReleaseNotes() {
  const [releaseNotes, setReleaseNotes] = React.useState<string>('');
  const [releaseNotesRepository, setReleaseNotesRepository] = React.useState<string>();
  const [releaseNotesAppVersion, setReleaseNotesAppVersion] = React.useState<string | null>(null);
  const [releaseDownloadURL, setReleaseDownloadURL] = React.useState<string | null>(null);
  const [updateVersions, setUpdateVersions] = React.useState<{ current: string; latest: string }>();
  const [fetchingRelease, setFetchingRelease] = React.useState<boolean>(false);
  const [releaseFetchFailed, setReleaseFetchFailed] = React.useState<boolean>(false);
  const [skipFetch, setSkipFetch] = React.useState(false);

  // Holds the controller for whichever fetch is currently in flight, so
  // skipUpdateHandler below can always abort the real request. A plain
  // `const controller = new AbortController()` in the render body would be
  // re-created every render; by the time a user actually clicks Skip (after
  // the 5s timeout has already triggered a re-render), that variable would
  // point at a controller that was never passed to any fetch() call, and
  // abort() on it would silently do nothing to the request actually in
  // flight.
  const controllerRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    const { desktopApi } = window;
    if (desktopApi) {
      desktopApi.receive(
        'appConfig',
        (config: { appVersion: string; checkForUpdates: boolean; releaseRepository?: string }) => {
          const {
            appVersion: currentBuildAppVersion,
            checkForUpdates = true,
            releaseRepository = defaultReleaseRepository,
          } = config;
          if (!checkForUpdates) {
            console.debug("Skipping update check because config's checkForUpdates is false");
            return;
          }

          /**
           * Find the highest stable application version, ignoring package releases
           * and prereleases even if GitHub's prerelease flag is missing. Fetch
           * the installed version's notes separately after an upgrade.
           * @returns A promise that settles after the lookup updates the component state.
           */
          async function fetchRelease() {
            // attach a timeout which checks after 5 seconds of fetching release
            // if the release request was not successful
            const timeoutID = setTimeout(() => {
              setFetchingRelease(true);
            }, 5000);

            const controller = new AbortController();
            controllerRef.current = controller;
            const signal = controller.signal;

            const githubReleaseURL = `https://api.github.com/repos/${releaseRepository}/releases`;

            try {
              // get all the releases -> default decreasing order of releases
              const response = await fetch(githubReleaseURL, {
                method: 'GET',
                headers: {
                  'Content-Type': 'application/json',
                },
                signal,
              });

              if (!response.ok) {
                throw new Error('Network response was not ok');
              }

              /** Fields used to separate app releases from packages in the shared feed. */
              type GithubRelease = {
                /** Display name used only when no tag is available. */
                name: string;
                /** Canonical tag, including the leading `v` for application releases. */
                tag_name?: string;
                /** Explicit opt-out from stable updates, independent of the tag suffix. */
                prerelease?: boolean;
                /** Release page offered as the download destination. */
                html_url: string;
                /** Markdown notes for the installed version. */
                body: string;
              };

              const releases: GithubRelease[] = await response.json();

              // Only stable application releases are update targets. The tag
              // is authoritative; prerelease display names are also hidden
              // from older clients by a "headlamp-" prefix.
              let latestRelease: GithubRelease | undefined;
              let latestVersion = currentBuildAppVersion;
              for (const release of releases) {
                if (release.prerelease) {
                  continue;
                }
                const version = (release.tag_name || release.name)?.replace(/^v/, '');
                if (
                  semver.valid(version) &&
                  semver.prerelease(version) === null &&
                  semver.gt(version, latestVersion)
                ) {
                  latestRelease = release;
                  latestVersion = version;
                }
              }

              if (latestRelease && !import.meta.env.FLATPAK_ID) {
                setReleaseDownloadURL(latestRelease.html_url);
                setUpdateVersions({ current: currentBuildAppVersion, latest: latestVersion });
              }

              // check if there is already a version in store, if it exists don't store the current version
              // this check will help us later in determining whether we are on the latest release or not.
              const storedAppVersion = getAppVersion();
              let releaseNotes = '';

              if (storedAppVersion && semver.lt(storedAppVersion, currentBuildAppVersion)) {
                // get the release notes for the version with which the app was built
                const tagReleaseURL = `${githubReleaseURL}/tags/v${currentBuildAppVersion}`;

                try {
                  const tagResponse = await fetch(tagReleaseURL, {
                    method: 'GET',
                    headers: {
                      'Content-Type': 'application/json',
                    },
                    signal,
                  });

                  if (!tagResponse.ok) {
                    throw new Error('Network response was not ok');
                  }

                  const tagData = await tagResponse.json();
                  const [notes] = tagData.body.split('<!-- end-release-notes -->');
                  if (notes) {
                    releaseNotes = notes;
                  }
                } catch (err) {
                  if ((err as Error)?.name === 'AbortError') {
                    throw err;
                  }
                  setReleaseFetchFailed(true);
                  console.error(
                    `Error getting release notes for version ${currentBuildAppVersion}:`,
                    err
                  );
                }
              }

              // If all of the above was done before we need to warn the user, we don't need to warn them.
              clearTimeout(timeoutID);
              setFetchingRelease(false);

              // set the store version to the current so that we don't show release notes on
              // every start of the app
              setAppVersion(currentBuildAppVersion);

              // Calling this after setting the version above, so the release notes have the right version
              // set when they show it.
              if (releaseNotes) {
                setReleaseNotesRepository(config.releaseRepository);
                setReleaseNotesAppVersion(currentBuildAppVersion);
                setReleaseNotes(releaseNotes);
              }
            } catch (error) {
              if ((error as Error)?.name !== 'AbortError') {
                setReleaseFetchFailed(true);
                console.error('Failed to fetch release:', error);
              }
              clearTimeout(timeoutID);
              setFetchingRelease(false);
            }
          }

          const isUpdateCheckingDisabled = getIsUpdateCheckingDisabled();
          if (!isUpdateCheckingDisabled && !fetchingRelease && !skipFetch) {
            fetchRelease();
          }
        }
      );
    }
  }, [fetchingRelease, skipFetch]);

  React.useEffect(() => {
    window.desktopApi?.send('appConfig');
  }, []);

  return (
    <>
      {/* Suppressed while the modal is open: both can be set from the same
          fetch, but the Snackbar's default z-index (theme.zIndex.snackbar)
          sits above the dialog's (theme.zIndex.modal), so it would render on
          top of — and remain mouse-clickable behind — a modal that's
          otherwise supposed to be exclusive. */}
      {!releaseNotes && (
        <UpdatePopup
          releaseDownloadURL={releaseDownloadURL || ''}
          currentVersion={updateVersions?.current}
          latestVersion={updateVersions?.latest}
          fetchingRelease={fetchingRelease}
          releaseFetchFailed={releaseFetchFailed}
          skipUpdateHandler={() => {
            // abort the github release fetch that's actually in flight
            controllerRef.current?.abort();
            setSkipFetch(true);
            setFetchingRelease(false);
          }}
        />
      )}
      {releaseNotes && (
        <React.Suspense fallback={null}>
          <ReleaseNotesModal
            releaseNotes={releaseNotes}
            releaseRepository={releaseNotesRepository}
            appVersion={releaseNotesAppVersion ?? getAppVersion()}
            onClose={() => setReleaseNotes('')}
          />
        </React.Suspense>
      )}
    </>
  );
}
