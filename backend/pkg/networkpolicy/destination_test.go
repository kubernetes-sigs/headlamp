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

package networkpolicy_test

import (
	"context"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPolicyRejectsNonPublicDestinationsByDefault(t *testing.T) {
	policy := networkpolicy.Policy{}

	for _, address := range []string{
		"127.0.0.1",
		"10.0.0.4",
		"168.63.129.16",
		"169.254.169.254",
		"192.168.1.4",
		"0.0.0.0",
		"64:ff9b::a9fe:a9fe",
		"64:ff9b:1::1",
		"240.1.2.3",
		"::1",
		"fd00::1",
		"fec0::1",
		"fe80::1",
	} {
		t.Run(address, func(t *testing.T) {
			assert.False(t, policy.Allows(netip.MustParseAddr(address)))
		})
	}

	assert.True(t, policy.Allows(netip.MustParseAddr("8.8.8.8")))
	assert.True(t, policy.Allows(netip.MustParseAddr("2001:4860:4860::8888")))
}

func TestPolicyOperatorAllowances(t *testing.T) {
	allowed, err := networkpolicy.ParseAllowedNetworks(
		"10.0.0.0/8, 100.64.0.4,168.63.129.16,fd00::/8,::ffff:172.20.0.0/112")
	require.NoError(t, err)

	policy := networkpolicy.Policy{Allowed: allowed}

	assert.True(t, policy.Allows(netip.MustParseAddr("10.20.30.40")))
	assert.True(t, policy.Allows(netip.MustParseAddr("100.64.0.4")))
	assert.True(t, policy.Allows(netip.MustParseAddr("168.63.129.16")))
	assert.True(t, policy.Allows(netip.MustParseAddr("fd01::12")))
	assert.True(t, policy.Allows(netip.MustParseAddr("::ffff:172.20.2.3")))
	assert.False(t, policy.Allows(netip.MustParseAddr("100.64.0.5")))
}

func TestPolicyRejectsMixedResolvedAnswers(t *testing.T) {
	policy := networkpolicy.Policy{
		Lookup: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{
				netip.MustParseAddr("8.8.8.8"),
				netip.MustParseAddr("127.0.0.1"),
			}, nil
		},
	}

	_, err := policy.Resolve(t.Context(), "tcp", "attacker.example:6443")
	require.ErrorContains(t, err, "disallowed address 127.0.0.1")
}

func TestPolicyDialsResolvedAddressNotHostname(t *testing.T) {
	var dialed string

	policy := networkpolicy.Policy{
		Lookup: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("8.8.4.4")}, nil
		},
		Dial: func(_ context.Context, _, address string) (net.Conn, error) {
			dialed = address
			return nil, assert.AnError
		},
	}

	_, err := policy.DialContext(t.Context(), "tcp", "attacker.example:6443")
	require.ErrorIs(t, err, assert.AnError)
	assert.Equal(t, "8.8.4.4:6443", dialed)
}

func TestPolicyPreservesScopedIPv6Zone(t *testing.T) {
	allowed, err := networkpolicy.ParseAllowedNetworks("fe80::/10")
	require.NoError(t, err)

	var dialed string

	policy := networkpolicy.Policy{
		Allowed: allowed,
		Dial: func(_ context.Context, _, address string) (net.Conn, error) {
			dialed = address

			return nil, assert.AnError
		},
	}

	const target = "[fe80::1%eth0]:6443"

	resolved, err := policy.Resolve(t.Context(), "tcp6", target)
	require.NoError(t, err)
	require.Equal(t, target, resolved)

	_, err = policy.DialContext(t.Context(), "tcp6", target)
	require.ErrorIs(t, err, assert.AnError)
	require.Equal(t, target, dialed)
}

func TestPolicyFallsBackAcrossValidatedAddresses(t *testing.T) {
	var dialed []string

	accepted, peer := net.Pipe()

	t.Cleanup(func() {
		_ = accepted.Close()
		_ = peer.Close()
	})

	policy := networkpolicy.Policy{
		Lookup: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{
				netip.MustParseAddr("8.8.8.8"),
				netip.MustParseAddr("1.1.1.1"),
			}, nil
		},
		Dial: func(_ context.Context, _, address string) (net.Conn, error) {
			dialed = append(dialed, address)
			if len(dialed) == 1 {
				return nil, assert.AnError
			}

			return accepted, nil
		},
	}

	conn, err := policy.DialContext(t.Context(), "tcp", "api.example:6443")
	require.NoError(t, err)
	require.Same(t, accepted, conn)
	assert.Equal(t, []string{"8.8.8.8:6443", "1.1.1.1:6443"}, dialed)
}

func TestPolicyBoundsEachAddressAttempt(t *testing.T) {
	policy := networkpolicy.Policy{
		Lookup: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{
				netip.MustParseAddr("8.8.8.8"),
				netip.MustParseAddr("1.1.1.1"),
			}, nil
		},
		Dial: func(ctx context.Context, _, address string) (net.Conn, error) {
			if address == "8.8.8.8:6443" {
				<-ctx.Done()
				return nil, ctx.Err()
			}

			conn, peer := net.Pipe()
			_ = peer.Close()

			return conn, nil
		},
	}

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	conn, err := policy.DialContext(ctx, "tcp", "api.example:6443")
	require.NoError(t, err)
	require.NoError(t, conn.Close())
}

func TestParseAllowedNetworksRejectsInvalidCIDR(t *testing.T) {
	_, err := networkpolicy.ParseAllowedNetworks("10.0.0.0/8,not-a-network")
	require.ErrorContains(t, err, "invalid allowed network")
}
