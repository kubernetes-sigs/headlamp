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

function getAppVersion() {
  return localStorage.getItem('app_version');
}

function setAppVersion(value: string) {
  localStorage.setItem('app_version', value);
}

export default function ReleaseNotes() {
  const [releaseNotes, setReleaseNotes] = React.useState<string>('');
  const [releaseDownloadURL, setReleaseDownloadURL] = React.useState<string | null>(null);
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
        (config: { appVersion: string; checkForUpdates: boolean }) => {
          const { appVersion: currentBuildAppVersion, checkForUpdates = true } = config;
          if (!checkForUpdates) {
            console.debug("Skipping update check because config's checkForUpdates is false");
            return;
          }

          /**
           * Fetches latest github release and sets the releaseNotes plus releaseDownloadURL.
           *
           * Also sets the following state whilst running:
           * - fetchingRelease
           * - releaseFetchFailed
           * - skipFetch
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

            const githubReleaseURL = `https://api.github.com/repos/kinvolk/headlamp/releases`;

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

              type GithubRelease = {
                name: string;
                html_url: string;
                body: string;
              };

              const releases: GithubRelease[] = await response.json();

              // Get the latest release that is not headlamp-plugin or headlamp-helm.
              const latestRelease = releases.find(
                release => !release.name?.startsWith('headlamp-')
              );

              if (
                latestRelease &&
                semver.gt(latestRelease.name, currentBuildAppVersion) &&
                !import.meta.env.FLATPAK_ID
              ) {
                setReleaseDownloadURL(latestRelease.html_url);
              }

              // check if there is already a version in store, if it exists don't store the current version
              // this check will help us later in determining whether we are on the latest release or not.
              const storedAppVersion = getAppVersion();
              let releaseNotes = '';
              // Set when the notes for this build could not be downloaded. The
              // stored version is only advanced once the notes are in hand, so
              // a failed download is retried on the next start instead of
              // leaving that version's notes permanently skipped.
              let releaseNotesUnavailable = false;

              if (storedAppVersion && semver.lt(storedAppVersion, currentBuildAppVersion)) {
                // get the release notes for the version with which the app was built
                const tagReleaseURL = `https://api.github.com/repos/kinvolk/headlamp/releases/tags/v${currentBuildAppVersion}`;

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
                  releaseNotesUnavailable = true;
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
              // every start of the app, but only once the notes for it have been
              // downloaded: a failed download must not skip them for good
              if (!releaseNotesUnavailable) {
                setAppVersion(currentBuildAppVersion);
              }

              // Calling this after setting the version above, so the release notes have the right version
              // set when they show it.
              if (releaseNotes) {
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

          const isUpdateCheckingDisabled = JSON.parse(
            localStorage.getItem('disable_update_check') || 'false'
          );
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
            appVersion={getAppVersion()}
            onClose={() => setReleaseNotes('')}
          />
        </React.Suspense>
      )}
    </>
  );
}
