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

// FilePolicy keeps administrator files separate from Headlamp-managed
// persistence. The first reserved path is owned by DynamicCluster.
type FilePolicy struct {
	paths              []string
	administratorPaths []string
	rejected           sync.Map
}

// NewFilePolicy reserves paths in ownership order. Headlamp currently uses the
// first path for DynamicCluster persistence.
func NewFilePolicy(paths ...string) *FilePolicy {
	return &FilePolicy{paths: paths}
}

// SetAdministratorPaths records the configured administrator kubeconfig
// paths so managed mutations can detect later directory-alias changes.
func (p *FilePolicy) SetAdministratorPaths(paths ...string) error {
	administratorPaths := []string{}

	for _, pathList := range paths {
		for _, path := range filepath.SplitList(pathList) {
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

func hasParentPathComponent(path string) bool {
	for _, component := range strings.FieldsFunc(path, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if component == ".." {
			return true
		}
	}

	return false
}

// Rejected reports whether an administrator path was rejected during this backend run.
func (p *FilePolicy) Rejected(path string) bool {
	_, rejected := p.rejected.Load(rejectedPathKey(path))

	return rejected
}

func (p *FilePolicy) reject(path string, source int, managedPaths ...string) error {
	if source == KubeConfig {
		p.rejected.Store(rejectedPathKey(path), struct{}{})

		for _, managed := range managedPaths {
			p.rejected.Store(rejectedPathKey(managed), struct{}{})
		}
	}

	return fmt.Errorf("%w: %q", ErrPersistenceOverlap, path)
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

	before := make([]os.FileInfo, len(p.paths))
	for i, managed := range p.paths {
		info, err := os.Stat(managed)
		if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return nil, err
		}

		if info != nil {
			// os.Stat lazily resolves Windows file identity from the original path.
			// Freeze it now so a later rename or replacement cannot change this snapshot.
			_ = os.SameFile(info, info)
		}

		before[i] = info
	}

	return func(file *os.File) error {
		return p.checkOpenedFile(file, path, source, rejectOwnSymlink, before)
	}, nil
}

func (p *FilePolicy) checkOpenedFile(
	file *os.File, path string, source int, rejectOwnSymlink bool, before []os.FileInfo,
) error {
	if p.Rejected(path) {
		return p.reject(path, source)
	}

	info, err := file.Stat()
	if err != nil {
		return err
	}

	if err := p.checkOpenedAdministratorFile(path, source, info); err != nil {
		return err
	}

	for i, managed := range p.paths {
		ownsPath := source == DynamicCluster && i == 0

		var err error

		managed, err = absolutePathWithoutCleaning(managed)
		if err != nil {
			return err
		}

		if ownsPath && sameFilePath(path, managed) {
			if err := p.checkOwnSymlink(path, source, rejectOwnSymlink); err != nil {
				return err
			}

			continue
		}

		current, err := os.Stat(managed)
		if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return err
		}

		if sameFilePath(path, managed) ||
			(before[i] != nil && os.SameFile(info, before[i])) ||
			(current != nil && os.SameFile(info, current)) {
			return p.reject(path, source, managed)
		}
	}

	return nil
}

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

func (p *FilePolicy) checkOpenedAdministratorFile(
	path string, source int, info os.FileInfo,
) error {
	if source != DynamicCluster {
		return nil
	}

	if err := p.checkAdministratorLocation(path, source); err != nil {
		return err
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

func resolveExistingAncestor(path string) (string, error) {
	return resolveExistingAncestorAt(path, 0)
}

func resolveExistingAncestorAt(path string, symlinkDepth int) (string, error) {
	const maxSymlinkDepth = 40

	if symlinkDepth >= maxSymlinkDepth {
		return "", fmt.Errorf("too many symlink levels resolving %q", path)
	}

	if hasSymlinkParentTraversal(path) {
		return resolveExistingAncestorComponents(path, symlinkDepth)
	}

	return resolveExistingAncestorWithEval(path, symlinkDepth)
}

// hasSymlinkParentTraversal reports paths that need component-wise traversal.
func hasSymlinkParentTraversal(path string) bool {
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
	components := strings.FieldsFunc(
		strings.TrimPrefix(path, root),
		func(r rune) bool { return r == '/' || r == '\\' },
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

// CheckPath rejects persistence aliases before a file is created or modified.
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

// CheckPaths validates every configured path, including missing files that a
// later administrator mount or dynamic write could otherwise make active.
func (p *FilePolicy) CheckPaths(paths string, source int) error {
	var errs []error

	for _, path := range splitKubeConfigPath(paths) {
		if err := p.CheckPath(path, source); err != nil {
			errs = append(errs, err)
		}
	}

	return errors.Join(errs...)
}

func absolutePathWithoutCleaning(path string) (string, error) {
	if filepath.IsAbs(path) {
		return path, nil
	}

	workingDirectory, err := os.Getwd()
	if err != nil {
		return "", err
	}

	return symlinkTargetPath(workingDirectory, path), nil
}

func rejectedPathKey(path string) string {
	if absolute, err := absolutePathWithoutCleaning(path); err == nil {
		path = absolute
	}

	return canonicalFilePath(path)
}

// ReadFile rejects managed aliases and reads the checked descriptor without
// changing source. The second return is the effective source. Data is nil when
// the file cannot be opened or read; after a successful read, the post-read
// identity check may return data together with an error, and callers must not
// publish that data.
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
