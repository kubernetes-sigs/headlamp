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

package terminal

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"
)

const sessionTokenPrefix = "hlterm_"

const (
	maxTerminalSessions  = 64
	maxSessionsPerUser   = 2
	maxRevocationEntries = 4096
	revocationTTL        = 30 * time.Second
)

type sessionTokenEntry struct {
	userToken   string
	credentials map[string]struct{}
	clusterName string
	username    string
	expiresAt   time.Time
}

type localSessionEntry struct {
	key   string
	close func()
}

// SessionReservation binds a pending terminal to the credential generation in
// which it was authorized.
type SessionReservation struct {
	userToken   string
	clusterName string
	username    string
	generation  uint64
}

// SessionTokenStore maps short-lived, revocable Headlamp terminal session tokens
// to the originating user's cluster bearer token.
type SessionTokenStore struct {
	mu          sync.RWMutex
	entries     map[string]sessionTokenEntry
	active      int
	perUser     map[string]int
	pending     map[string]int
	revoked     map[string]time.Time
	generations map[string]uint64
	local       map[uint64]localSessionEntry
	nextLocalID uint64
}

func (s *SessionTokenStore) pruneRevocationsLocked(now time.Time) {
	for key, expiry := range s.revoked {
		if now.Before(expiry) {
			continue
		}

		delete(s.revoked, key)

		if s.pending[key] == 0 {
			delete(s.generations, key)
		}
	}
}

// IsSessionToken reports whether token uses the terminal-session alias format.
func IsSessionToken(token string) bool {
	return strings.HasPrefix(token, sessionTokenPrefix)
}

// NewSessionTokenStore creates an empty SessionTokenStore.
func NewSessionTokenStore() *SessionTokenStore {
	return &SessionTokenStore{
		entries:     make(map[string]sessionTokenEntry),
		perUser:     make(map[string]int),
		pending:     make(map[string]int),
		revoked:     make(map[string]time.Time),
		generations: make(map[string]uint64),
		local:       make(map[uint64]localSessionEntry),
	}
}

// Reserve accounts for a pending or active session and enforces shared capacity.
func (s *SessionTokenStore) Reserve(username, userToken, clusterName string) bool {
	_, ok := s.ReserveSession(username, userToken, clusterName)

	return ok
}

// ReserveSession reserves capacity and returns the authentication generation
// that must still be current when the terminal token is issued.
func (s *SessionTokenStore) ReserveSession(
	username, userToken, clusterName string,
) (*SessionReservation, bool) {
	reservation := s.ReserveSessionAuthentication(userToken, clusterName)
	if reservation == nil {
		return nil, false
	}

	if !s.PromotePodSession(reservation, username) {
		s.ReleaseLocalSession(reservation)
		return nil, false
	}

	return reservation, true
}

// ReserveSessionAuthentication binds the current login generation before
// Kubernetes verifies the requester. Logout can therefore fence in-flight
// handshakes as well as active sessions.
func (s *SessionTokenStore) ReserveSessionAuthentication(
	userToken, clusterName string,
) *SessionReservation {
	if s == nil || userToken == "" {
		return nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := clusterName + "\x00" + userToken
	now := time.Now()
	s.pruneRevocationsLocked(now)

	if expiresAt, revoked := s.revoked[key]; revoked && now.Before(expiresAt) {
		return nil
	}

	s.pending[key]++

	return &SessionReservation{
		userToken:   userToken,
		clusterName: clusterName,
		generation:  s.generations[key],
	}
}

// PromotePodSession reserves Pod capacity only after the requester's identity is verified.
func (s *SessionTokenStore) PromotePodSession(
	reservation *SessionReservation,
	username string,
) bool {
	if s == nil || reservation == nil || username == "" {
		return false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := reservation.clusterName + "\x00" + reservation.userToken
	if reservation.generation != s.generations[key] ||
		s.active >= maxTerminalSessions ||
		s.perUser[username] >= maxSessionsPerUser {
		return false
	}

	reservation.username = username
	s.active++
	s.perUser[username]++

	return true
}

// ReserveLocalSession binds a pending local terminal to the current login generation.
func (s *SessionTokenStore) ReserveLocalSession(
	userToken, clusterName string,
) *SessionReservation {
	return s.ReserveSessionAuthentication(userToken, clusterName)
}

// ReleaseLocalSession releases a reservation that never became an active local terminal.
func (s *SessionTokenStore) ReleaseLocalSession(reservation *SessionReservation) {
	if s == nil || reservation == nil {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := reservation.clusterName + "\x00" + reservation.userToken
	if s.pending[key] > 1 {
		s.pending[key]--
	} else {
		delete(s.pending, key)
	}
}

// RegisterLocalSession records a local terminal only if its reservation survived logout.
func (s *SessionTokenStore) RegisterLocalSession(
	reservation *SessionReservation,
	closeSession func(),
) (func(), error) {
	if s == nil || reservation == nil || closeSession == nil {
		return nil, errors.New("local terminal registration is required")
	}

	s.mu.Lock()

	key := reservation.clusterName + "\x00" + reservation.userToken
	if s.generations[key] != reservation.generation {
		s.mu.Unlock()
		return nil, errors.New("authentication session has been revoked")
	}

	s.pending[key]--
	if s.pending[key] == 0 {
		delete(s.pending, key)
	}

	s.nextLocalID++
	id := s.nextLocalID
	s.local[id] = localSessionEntry{key: key, close: closeSession}
	s.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			s.mu.Lock()
			delete(s.local, id)
			s.mu.Unlock()
		})
	}, nil
}

// Release frees a reserved session slot once terminal provisioning or closure completes.
func (s *SessionTokenStore) Release(username, userToken, clusterName string) {
	if s == nil || username == "" {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.perUser[username] > 0 {
		s.perUser[username]--
		if s.perUser[username] == 0 {
			delete(s.perUser, username)
		}
	}

	if s.active > 0 {
		s.active--
	}

	key := clusterName + "\x00" + userToken
	if s.pending[key] > 1 {
		s.pending[key]--
	} else {
		delete(s.pending, key)

		if _, revoked := s.revoked[key]; !revoked {
			delete(s.generations, key)
		}
	}
}

// Issue creates a new revocable session token scoped to clusterName and username.
func (s *SessionTokenStore) Issue(userToken, clusterName, username string, ttl time.Duration) (string, error) {
	return s.issue(userToken, clusterName, username, ttl, nil)
}

// IssueReserved creates a session token only when reservation still belongs to
// the current, explicitly allowed login generation.
func (s *SessionTokenStore) IssueReserved(
	reservation *SessionReservation,
	ttl time.Duration,
) (string, error) {
	if reservation == nil {
		return "", errors.New("terminal session reservation is required")
	}

	return s.issue(
		reservation.userToken,
		reservation.clusterName,
		reservation.username,
		ttl,
		&reservation.generation,
	)
}

func (s *SessionTokenStore) issue(
	userToken, clusterName, username string,
	ttl time.Duration,
	expectedGeneration *uint64,
) (string, error) {
	if ttl <= 0 {
		ttl = DefaultMaxDuration
	}

	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}

	token := sessionTokenPrefix + hex.EncodeToString(raw)

	s.mu.Lock()

	s.pruneRevocationsLocked(time.Now())

	key := clusterName + "\x00" + userToken
	if expectedGeneration != nil && s.generations[key] != *expectedGeneration {
		s.mu.Unlock()
		return "", errors.New("authentication session has been revoked")
	}

	if expiresAt, revoked := s.revoked[key]; revoked {
		if time.Now().Before(expiresAt) {
			s.mu.Unlock()
			return "", errors.New("authentication session has been revoked")
		}

		delete(s.revoked, key)
	}

	if _, revoked := s.revoked[key]; revoked {
		s.mu.Unlock()
		return "", errors.New("authentication session has been revoked")
	}

	s.entries[token] = sessionTokenEntry{
		userToken:   userToken,
		credentials: map[string]struct{}{userToken: {}},
		clusterName: clusterName,
		username:    username,
		expiresAt:   time.Now().Add(ttl),
	}
	s.mu.Unlock()

	return token, nil
}

// Resolve returns the underlying user token if sessionToken is valid, unexpired,
// and matches clusterName.
func (s *SessionTokenStore) Resolve(sessionToken, clusterName string) (string, bool) {
	if s == nil || sessionToken == "" {
		return "", false
	}

	s.mu.RLock()
	entry, ok := s.entries[sessionToken]
	s.mu.RUnlock()

	if !ok || entry.clusterName != clusterName {
		return "", false
	}

	if time.Now().After(entry.expiresAt) {
		s.Revoke(sessionToken)
		return "", false
	}

	return entry.userToken, true
}

// Update replaces the underlying user credential while preserving the terminal
// token's cluster scope and expiry.
func (s *SessionTokenStore) Update(sessionToken, clusterName, userToken string) bool {
	if s == nil || sessionToken == "" || userToken == "" {
		return false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	entry, ok := s.entries[sessionToken]
	if !ok || entry.clusterName != clusterName || time.Now().After(entry.expiresAt) {
		return false
	}

	entry.userToken = userToken
	entry.credentials[userToken] = struct{}{}
	s.entries[sessionToken] = entry

	return true
}

// ReplaceCurrentUserToken updates every session for an authentication session
// after the browser or another terminal rotates its underlying credential.
func (s *SessionTokenStore) ReplaceCurrentUserToken(
	previousToken, currentToken, clusterName string,
) {
	if s == nil || previousToken == "" || currentToken == "" || previousToken == currentToken {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	for token, entry := range s.entries {
		if entry.clusterName == clusterName && entry.userToken == previousToken {
			entry.userToken = currentToken
			entry.credentials[currentToken] = struct{}{}
			s.entries[token] = entry
		}
	}
}

// RevokeUserSessions invalidates all terminal aliases for a cluster credential.
func (s *SessionTokenStore) RevokeUserSessions(userToken, clusterName string) {
	if s == nil || userToken == "" {
		return
	}

	s.mu.Lock()

	closeSessions := make([]func(), 0)

	for token, entry := range s.entries {
		_, usedCredential := entry.credentials[userToken]
		if entry.clusterName == clusterName && (usedCredential || entry.userToken == userToken) {
			delete(s.entries, token)
		}
	}

	credentialKey := clusterName + "\x00" + userToken
	for id, entry := range s.local {
		if entry.key != credentialKey {
			continue
		}

		delete(s.local, id)

		closeSessions = append(closeSessions, entry.close)
	}

	now := time.Now()
	s.pruneRevocationsLocked(now)

	if len(s.revoked) >= maxRevocationEntries {
		for key := range s.revoked {
			delete(s.revoked, key)

			if s.pending[key] == 0 {
				delete(s.generations, key)
			}

			break
		}
	}

	s.revoked[credentialKey] = now.Add(revocationTTL)
	// Fence the credential unconditionally: an authenticated request may already
	// be between verification and terminal reservation when logout starts.
	s.generations[credentialKey]++

	s.mu.Unlock()

	for _, closeSession := range closeSessions {
		closeSession()
	}
}

// AllowUserSessions permits explicitly re-authenticated terminal creation while
// preserving the revocation generation fence for pre-login reservations.
func (s *SessionTokenStore) AllowUserSessions(userToken, clusterName string) {
	if s == nil || userToken == "" {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := clusterName + "\x00" + userToken
	if _, revoked := s.revoked[key]; revoked {
		delete(s.revoked, key)
		s.generations[key]++
	}
}

// Revoke deletes sessionToken so it can no longer be used.
func (s *SessionTokenStore) Revoke(sessionToken string) {
	if s == nil || sessionToken == "" {
		return
	}

	s.mu.Lock()
	delete(s.entries, sessionToken)
	s.mu.Unlock()
}
