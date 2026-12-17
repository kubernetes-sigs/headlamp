/*
Copyright 2026 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package kubeconfig

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
)

// ErrPersistenceOverlap indicates an unsupported alias of managed persistence.
var ErrPersistenceOverlap = errors.New("kubeconfig overlaps managed persistence; use a separate administrator file")

var errManagedPathChanged = errors.New("managed kubeconfig changed during file check")

// FilePolicy keeps administrator files separate from Headlamp-managed
// persistence. The first reserved path is owned by DynamicCluster.
type FilePolicy struct {
	// paths contains managed destinations in ownership order.
	paths []string
	// administratorPaths contains operator-trusted kubeconfig origins.
	administratorPaths []string
	// rejected remembers administrator origins rejected during this process.
	rejected sync.Map
}

// NewFilePolicy reserves paths in ownership order and returns an independent
// policy. Headlamp currently treats paths[0] as DynamicCluster-owned.
func NewFilePolicy(paths ...string) *FilePolicy {
	return &FilePolicy{paths: paths}
}

// SetAdministratorPaths records every path list entry as an operator-trusted
// kubeconfig origin. It returns path-resolution errors and retains raw parent
// components for symlink-aware comparisons.
func (p *FilePolicy) SetAdministratorPaths(paths ...string) error {
	administratorPaths := []string{}

	for _, pathList := range paths {
		for _, path := range splitKubeConfigPath(pathList) {
			if path == "" {
				continue
			}

			absolute, err := absolutePathWithoutCleaning(path)
			if err != nil {
				return err
			}

			administratorPaths = append(administratorPaths, absolute)
		}
	}

	p.administratorPaths = administratorPaths

	return nil
}

// isPathSeparatorRune reports whether r is a platform path separator without truncating Unicode runes.
func isPathSeparatorRune(r rune) bool {
	return r == os.PathSeparator || (os.PathSeparator == '\\' && r == '/')
}

// hasParentPathComponent reports whether path contains a literal ".." component.
func hasParentPathComponent(path string) bool {
	for _, component := range strings.FieldsFunc(path, isPathSeparatorRune) {
		if component == ".." {
			return true
		}
	}

	return false
}

// Rejected reports whether path (in any platform-equivalent spelling) has been
// rejected during this backend run.
func (p *FilePolicy) Rejected(path string) bool {
	_, rejected := p.rejected.Load(rejectedPathKey(path))

	return rejected
}

// reject records a KubeConfig source path (and associated managed paths) and
// returns a wrapped ErrPersistenceOverlap for callers to propagate.
func (p *FilePolicy) reject(path string, source int, managedPaths ...string) error {
	if source == KubeConfig {
		p.rejected.Store(rejectedPathKey(path), struct{}{})

		for _, managed := range managedPaths {
			p.rejected.Store(rejectedPathKey(managed), struct{}{})
		}
	}

	return fmt.Errorf("%w: %q", ErrPersistenceOverlap, path)
}

// kubeConfigPathEntry preserves the raw list spelling for filtering and the
// unquoted filesystem path for policy, loading, and watching.
type kubeConfigPathEntry struct {
	raw  string
	path string
}

// kubeConfigPathEntries splits on the platform separator, respecting Windows
// quotes. Quoted semicolons belong to their entry, not to the path list.
func kubeConfigPathEntries(path string) []kubeConfigPathEntry {
	if path == "" || os.PathListSeparator != ';' {
		parts := strings.Split(path, string(os.PathListSeparator))
		entries := make([]kubeConfigPathEntry, 0, len(parts))

		for _, raw := range parts {
			entries = append(entries, kubeConfigPathEntry{raw: raw, path: raw})
		}

		return entries
	}

	var entries []kubeConfigPathEntry

	start := 0
	quoted := false

	for index := 0; index < len(path); index++ {
		switch path[index] {
		case '"':
			quoted = !quoted
		case ';':
			if !quoted {
				entries = append(entries, windowsKubeConfigPathEntry(path[start:index]))
				start = index + 1
			}
		}
	}

	return append(entries, windowsKubeConfigPathEntry(path[start:]))
}

func windowsKubeConfigPathEntry(raw string) kubeConfigPathEntry {
	return kubeConfigPathEntry{raw: raw, path: strings.ReplaceAll(raw, `"`, "")}
}

// managedFileSnapshot captures both identity and resolved origin before open.
type managedFileSnapshot struct {
	info     os.FileInfo
	origin   string
	resolved bool
}

func snapshotManagedFile(path string) (managedFileSnapshot, error) {
	var snapshot managedFileSnapshot

	path, err := absolutePathWithoutCleaning(path)
	if err != nil {
		return snapshot, err
	}

	info, err := os.Stat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
		return snapshot, err
	}

	if info != nil {
		// os.Stat lazily resolves Windows file identity from the original path.
		// Freeze it now so a later rename or replacement cannot change this snapshot.
		_ = os.SameFile(info, info)
	}

	origin, resolved, err := resolvedPathLocation(path)
	if err != nil {
		return snapshot, err
	}

	return managedFileSnapshot{info: info, origin: origin, resolved: resolved}, nil
}

// fileCheck captures managed identities before opening a potentially trusted file.
func (p *FilePolicy) fileCheck(path string, source int, rejectOwnSymlink bool) (func(*os.File) error, error) {
	path, err := absolutePathWithoutCleaning(path)
	if err != nil {
		return nil, err
	}

	if p.Rejected(path) {
		return nil, p.reject(path, source)
	}

	if err := p.checkLocation(path, source); err != nil {
		return nil, err
	}

	before := make([]managedFileSnapshot, len(p.paths))
	for i, managed := range p.paths {
		before[i], err = snapshotManagedFile(managed)
		if err != nil {
			return nil, err
		}
	}

	var failed error

	return func(file *os.File) error {
		if failed != nil && !errors.Is(failed, errManagedPathChanged) {
			return failed
		}

		for range 3 {
			failed = p.checkOpenedFile(file, path, source, rejectOwnSymlink, before)
			if !errors.Is(failed, errManagedPathChanged) {
				return failed
			}

			for i, managed := range p.paths {
				before[i], err = snapshotManagedFile(managed)
				if err != nil {
					return err
				}
			}
		}

		return failed
	}, nil
}

// checkOpenedFile validates the opened file identity against ownership policy
// snapshots and current managed destinations.
func (p *FilePolicy) checkOpenedFile(
	file *os.File, path string, source int, rejectOwnSymlink bool, before []managedFileSnapshot,
) error {
	if p.Rejected(path) {
		return p.reject(path, source)
	}

	info, err := file.Stat()
	if err != nil {
		return err
	}

	if err := p.checkLocation(path, source); err != nil {
		return err
	}

	if err := p.checkOpenedAdministratorFile(path, source, info); err != nil {
		return err
	}

	origin, resolved, err := resolvedPathLocation(path)
	if err != nil {
		return err
	}

	for i, managed := range p.paths {
		managed, err = absolutePathWithoutCleaning(managed)
		if err != nil {
			return err
		}

		if source == DynamicCluster && i == 0 && sameFilePath(path, managed) {
			if err := p.checkOwnSymlink(path, source, rejectOwnSymlink); err != nil {
				return err
			}

			continue
		}

		if err := p.checkOpenedManagedFile(path, source, managed, info, before[i], origin, resolved); err != nil {
			return err
		}
	}

	return nil
}

// checkOpenedManagedFile compares an unowned managed path's snapshots to the
// opened descriptor and resolved origin, failing closed if the managed file changed.
func (p *FilePolicy) checkOpenedManagedFile(
	path string, source int, managed string, info os.FileInfo, before managedFileSnapshot, origin string, resolved bool,
) error {
	current, err := snapshotManagedFile(managed)
	if err != nil {
		return err
	}

	if sameFilePath(path, managed) ||
		(resolved && before.resolved && sameFilePath(origin, before.origin)) ||
		(resolved && current.resolved && sameFilePath(origin, current.origin)) ||
		(before.info != nil && os.SameFile(info, before.info)) ||
		(current.info != nil && os.SameFile(info, current.info)) {
		return p.reject(path, source, managed)
	}

	if before.changed(current) {
		return fmt.Errorf("%w: %q", errManagedPathChanged, managed)
	}

	return nil
}

// changed reports an identity or resolved-origin change between snapshots.
func (before managedFileSnapshot) changed(current managedFileSnapshot) bool {
	if before.resolved != current.resolved ||
		(before.resolved && !sameFilePath(before.origin, current.origin)) {
		return true
	}

	if before.info == nil || current.info == nil {
		return before.info != nil || current.info != nil
	}

	return !os.SameFile(before.info, current.info)
}

// checkOwnSymlink rejects path when its own managed destination is a symlink
// and rejectOwnSymlink is enabled.
func (p *FilePolicy) checkOwnSymlink(path string, source int, rejectOwnSymlink bool) error {
	if !rejectOwnSymlink {
		return nil
	}

	link, err := os.Lstat(path)
	if err != nil {
		return err
	}

	if link.Mode()&os.ModeSymlink != 0 {
		return p.reject(path, source)
	}

	return nil
}

// checkLocation rejects path when its lexical or resolved location overlaps an
// administrator or managed destination not owned by source.
func (p *FilePolicy) checkLocation(path string, source int) error {
	if err := p.checkAdministratorLocation(path, source); err != nil {
		return err
	}

	for i, managed := range p.paths {
		if source == DynamicCluster && i == 0 {
			continue
		}

		absolute, err := absolutePathWithoutCleaning(managed)
		if err != nil {
			return err
		}

		if sameFilePath(path, absolute) {
			return p.reject(path, source, absolute)
		}
	}

	target, ok, err := resolvedPathLocation(path)
	if err != nil || !ok {
		return err
	}

	for i, managed := range p.paths {
		if source == DynamicCluster && i == 0 {
			continue
		}

		managed, err = absolutePathWithoutCleaning(managed)
		if err != nil {
			return err
		}

		other, ok, err := resolvedPathLocation(managed)
		if err != nil {
			return err
		}

		if ok && sameFilePath(target, other) {
			return p.reject(path, source, managed)
		}
	}

	return nil
}

// checkAdministratorLocation rejects a DynamicCluster target that resolves to a
// configured administrator path, including missing future destinations.
func (p *FilePolicy) checkAdministratorLocation(path string, source int) error {
	if source != DynamicCluster || len(p.administratorPaths) == 0 {
		return nil
	}

	target, ok, err := resolvedPathLocation(path)
	if err != nil {
		return err
	}

	for _, administrator := range p.administratorPaths {
		if sameFilePath(path, administrator) {
			return p.reject(path, source)
		}

		other, otherOK, err := resolvedPathLocation(administrator)
		if err != nil {
			return err
		}

		if ok && otherOK && sameFilePath(target, other) {
			return p.reject(path, source)
		}
	}

	return nil
}

// checkOpenedAdministratorFile compares an opened DynamicCluster descriptor to
// all currently accessible administrator paths.
func (p *FilePolicy) checkOpenedAdministratorFile(
	path string, source int, info os.FileInfo,
) error {
	if source != DynamicCluster {
		return nil
	}

	for _, administrator := range p.administratorPaths {
		current, err := os.Stat(administrator)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
				continue
			}

			return err
		}

		_ = os.SameFile(current, current)

		if os.SameFile(info, current) {
			return p.reject(path, source)
		}
	}

	return nil
}

// resolvedPathLocation resolves parent symlinks and any dangling symlink chain on path.
func resolvedPathLocation(path string) (string, bool, error) {
	resolved, err := resolveExistingAncestor(path)
	if err != nil {
		if errors.Is(err, syscall.ENOTDIR) {
			return "", false, nil
		}

		return "", false, err
	}

	if _, err := os.Stat(resolved); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return resolved, true, nil
		}

		if errors.Is(err, syscall.ENOTDIR) {
			return "", false, nil
		}

		return "", false, err
	}

	return resolved, true, nil
}

// resolveExistingAncestor returns path after resolving existing symlink
// ancestors while preserving missing suffix components.
func resolveExistingAncestor(path string) (string, error) {
	return resolveExistingAncestorAt(normalizePathBeforeSymlinkResolution(path), 0)
}

// resolveExistingAncestorAt bounds recursive symlink resolution with
// symlinkDepth, including links in parent directories.
func resolveExistingAncestorAt(path string, symlinkDepth int) (string, error) {
	const maxSymlinkDepth = 40

	if symlinkDepth > maxSymlinkDepth {
		return "", fmt.Errorf("too many symlink levels resolving %q", path)
	}

	if hasRawSymlinkParentTraversal(path) || hasSymlinkComponent(path) {
		return resolveExistingAncestorComponents(path, symlinkDepth)
	}

	return resolveExistingAncestorWithEval(path, symlinkDepth)
}

// hasSymlinkComponent reports whether path traverses a symlink, including in a parent.
func hasSymlinkComponent(path string) bool {
	root, components, err := absolutePathComponents(path)
	if err != nil {
		return false
	}

	for _, component := range components {
		root = filepath.Join(root, component)

		info, err := os.Lstat(root)
		if err != nil {
			return false
		}

		if info.Mode()&os.ModeSymlink != 0 {
			return true
		}
	}

	return false
}

// hasSymlinkParentTraversal reports paths that need component-wise traversal
// after applying platform path normalization semantics.
func hasSymlinkParentTraversal(path string) bool {
	return hasRawSymlinkParentTraversal(normalizePathBeforeSymlinkResolution(path))
}

// hasRawSymlinkParentTraversal reports whether path contains symlink-sensitive
// parent traversal components without applying Win32 pre-normalization.
func hasRawSymlinkParentTraversal(path string) bool {
	root, components, err := absolutePathComponents(path)
	if err != nil {
		return false
	}

	resolved := root
	sawSymlink := false

	for _, component := range components {
		switch component {
		case ".", "":
			continue
		case "..":
			if sawSymlink {
				return true
			}

			resolved = filepath.Dir(resolved)

			continue
		}

		candidate := filepath.Join(resolved, component)

		info, err := os.Lstat(candidate)
		if err != nil {
			return false
		}

		if info.Mode()&os.ModeSymlink == 0 {
			resolved = candidate

			continue
		}

		link, err := os.Readlink(candidate)
		if err != nil {
			return false
		}

		if hasParentPathComponent(link) {
			return true
		}

		resolved, err = filepath.EvalSymlinks(candidate)
		if err != nil {
			return false
		}

		sawSymlink = true
	}

	return false
}

// resolveExistingAncestorComponents preserves raw parent components while
// resolving symlinks and then returns the canonical existing-ancestor path.
func resolveExistingAncestorComponents(path string, symlinkDepth int) (string, error) {
	root, components, err := absolutePathComponents(path)
	if err != nil {
		return "", err
	}

	resolved := root

	for i, component := range components {
		switch component {
		case ".", "":
			continue
		case "..":
			resolved = filepath.Dir(resolved)

			continue
		}

		candidate := filepath.Join(resolved, component)

		info, err := os.Lstat(candidate)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
				return appendPathComponents(candidate, components[i+1:]), nil
			}

			return "", err
		}

		if info.Mode()&os.ModeSymlink == 0 {
			resolved = candidate

			continue
		}

		return resolveExistingAncestorSymlink(
			candidate, resolved, components[i+1:], symlinkDepth,
		)
	}

	return resolved, nil
}

// absolutePathComponents returns a root and components without cleaning them.
func absolutePathComponents(path string) (string, []string, error) {
	absolute, err := absolutePathWithoutCleaning(path)
	if err != nil {
		return "", nil, err
	}

	path = absolute
	volume := filepath.VolumeName(path)
	root := volume + string(os.PathSeparator)
	rest := strings.TrimPrefix(path, volume)
	components := strings.FieldsFunc(
		strings.TrimLeftFunc(rest, isPathSeparatorRune),
		isPathSeparatorRune,
	)

	return root, components, nil
}

// resolveExistingAncestorSymlink follows a symlink without cleaning its target.
func resolveExistingAncestorSymlink(
	candidate, resolved string, remaining []string, symlinkDepth int,
) (string, error) {
	link, err := os.Readlink(candidate)
	if err != nil {
		return "", err
	}

	target := link
	if !filepath.IsAbs(target) {
		target = symlinkTargetPath(resolved, link)
	}

	return resolveExistingAncestorAt(
		appendPathComponentsWithoutCleaning(target, remaining),
		symlinkDepth+1,
	)
}

// appendPathComponents appends a missing suffix with normal path cleaning.
func appendPathComponents(path string, components []string) string {
	for _, component := range components {
		path = filepath.Join(path, component)
	}

	return path
}

// appendPathComponentsWithoutCleaning preserves symlink-sensitive components.
func appendPathComponentsWithoutCleaning(path string, components []string) string {
	for _, component := range components {
		path = joinPathWithoutCleaning(path, component)
	}

	return path
}

// joinPathWithoutCleaning appends one raw path component.
func joinPathWithoutCleaning(path, suffix string) string {
	if path == "" {
		return suffix
	}

	if os.IsPathSeparator(path[len(path)-1]) {
		return path + suffix
	}

	return path + string(os.PathSeparator) + suffix
}

// resolveExistingAncestorWithEval repeatedly EvalSymlinks existing prefixes
// and reconstructs the missing suffix without evaluating it.
func resolveExistingAncestorWithEval(path string, symlinkDepth int) (string, error) {
	var suffix []string

	for {
		if link, linkErr := os.Readlink(path); linkErr == nil {
			if !filepath.IsAbs(link) {
				link = symlinkTargetPath(filepath.Dir(path), link)
			}

			resolved, resolveErr := resolveExistingAncestorAt(link, symlinkDepth+1)
			if resolveErr != nil {
				return "", resolveErr
			}

			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}

			return resolved, nil
		}

		resolved, err := filepath.EvalSymlinks(path)
		if err == nil {
			return appendExistingAncestorSuffix(resolved, suffix)
		}

		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return "", err
		}

		parent, base := splitParentPathWithoutCleaning(path)
		if parent == path {
			return "", err
		}

		suffix = append(suffix, base)
		path = parent
	}
}

// appendExistingAncestorSuffix reconstructs a resolved missing suffix.
func appendExistingAncestorSuffix(path string, suffix []string) (string, error) {
	if len(suffix) == 0 {
		return path, nil
	}

	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}

	if !info.IsDir() {
		return "", syscall.ENOTDIR
	}

	for i := len(suffix) - 1; i >= 0; i-- {
		path = filepath.Join(path, suffix[i])
	}

	return path, nil
}

// splitParentPathWithoutCleaning splits a path without folding its components.
func splitParentPathWithoutCleaning(path string) (parent, base string) {
	volumeLength := len(filepath.VolumeName(path))
	end := len(path)

	for end > volumeLength+1 && os.IsPathSeparator(path[end-1]) {
		end--
	}

	trimmed := path[:end]
	for i := len(trimmed) - 1; i >= volumeLength; i-- {
		if !os.IsPathSeparator(path[i]) {
			continue
		}

		if i == volumeLength {
			return path[:volumeLength] + string(os.PathSeparator), trimmed[i+1:]
		}

		return trimTrailingPathSeparators(path[:i], volumeLength), trimmed[i+1:]
	}

	return path, trimmed
}

// trimTrailingPathSeparators removes all but the root separator.
func trimTrailingPathSeparators(path string, volumeLength int) string {
	for len(path) > volumeLength+1 && os.IsPathSeparator(path[len(path)-1]) {
		path = path[:len(path)-1]
	}

	return path
}

// CheckPath validates path for source before creation or modification. Missing
// paths are accepted unless their resolved location overlaps a reserved path.
func (p *FilePolicy) CheckPath(path string, source int) error {
	check, err := p.fileCheck(path, source, source != KubeConfig)
	if err != nil {
		return err
	}

	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}

		return err
	}

	if source != KubeConfig && info.Mode()&os.ModeSymlink != 0 {
		return p.reject(path, source)
	}

	file, err := os.Open(path) //nolint:gosec // Backend-selected persistence path.
	if err != nil {
		if source == KubeConfig && errors.Is(err, os.ErrNotExist) {
			return nil
		}

		return err
	}
	defer func() { _ = file.Close() }()

	return check(file)
}

// CheckPaths validates every path-list entry for source without short-circuiting,
// and returns all validation errors joined together.
func (p *FilePolicy) CheckPaths(paths string, source int) error {
	var errs []error

	for _, path := range splitKubeConfigPath(paths) {
		if err := p.CheckPath(path, source); err != nil {
			errs = append(errs, err)
		}
	}

	return errors.Join(errs...)
}

// absolutePathWithoutCleaning makes path absolute without collapsing symlink-
// sensitive ".." components. It returns cwd resolution errors unchanged.
func absolutePathWithoutCleaning(path string) (string, error) {
	if filepath.IsAbs(path) {
		return path, nil
	}

	return resolveRelativePathWithoutCleaning(path)
}

// rejectedPathKey returns the platform-normalized absolute key used by the
// rejection map.
func rejectedPathKey(path string) string {
	if absolute, err := absolutePathWithoutCleaning(path); err == nil {
		path = absolute
	}

	return canonicalFilePath(path)
}

// ReadFile validates path for source and reads the checked descriptor. It
// returns data, the effective source, and any open/read/post-read identity
// error; callers must not publish non-nil data when the error is non-nil.
func (p *FilePolicy) ReadFile(path string, source int) ([]byte, int, error) {
	check, err := p.fileCheck(path, source, source == DynamicCluster)
	if err != nil {
		return nil, source, err
	}

	file, err := os.Open(path) //nolint:gosec // Backend-selected kubeconfig path.
	if err != nil {
		return nil, source, err
	}
	defer func() { _ = file.Close() }()

	if err := check(file); err != nil {
		return nil, source, err
	}

	data, err := io.ReadAll(file)
	if err != nil {
		return nil, source, err
	}

	return data, source, check(file)
}
