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
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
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
		"10.0.0.0/8, 100.64.0.4,fd00::/8,::ffff:172.20.0.0/112")
	require.NoError(t, err)

	policy := networkpolicy.Policy{Allowed: allowed}

	assert.True(t, policy.Allows(netip.MustParseAddr("10.20.30.40")))
	assert.True(t, policy.Allows(netip.MustParseAddr("100.64.0.4")))
	assert.True(t, policy.Allows(netip.MustParseAddr("fd01::12")))
	assert.False(t, policy.Allows(netip.MustParseAddr("::ffff:172.20.2.3")),
		"an IPv6 allowance must not override a private embedded IPv4 denial")
	assert.False(t, policy.Allows(netip.MustParseAddr("100.64.0.5")))
}

func TestPolicyRejectsEmbeddedIPv4NonPublicForms(t *testing.T) {
	policy := networkpolicy.Policy{}

	for _, address := range []string{
		"::7f00:1",
		"::a9fe:a9fe",
		"::ffff:0:7f00:1",
		"::ffff:0:a00:1",
		"64:ff9b:1:7f00:0:100::",
		"2002:7f00:1::",
		"2001:0:808:808:0:0:80ff:fffe",
		"2001:db8::5efe:7f00:1",
	} {
		t.Run(address, func(t *testing.T) {
			assert.False(t, policy.Allows(netip.MustParseAddr(address)))
		})
	}
}

func TestPolicyAllowancesCannotOverrideEmbeddedIPv4Denials(t *testing.T) {
	for _, test := range []struct {
		name, address, allowance string
	}{
		{"mapped", "::ffff:127.0.0.1", "::ffff:0:0:0/96"},
		{"compatible", "::7f00:1", "::/96"},
		{"translated", "::ffff:0:7f00:1", "::ffff:0:0:0/96"},
		{"NAT64", "64:ff9b::7f00:1", "64:ff9b::/96"},
		{"local NAT64 suffix", "64:ff9b:1::7f00:1", "64:ff9b:1::/48"},
		{"local NAT64 RFC6052", "64:ff9b:1:7f00:0:100::", "64:ff9b:1::/48"},
		{"local NAT64 /56", "64:ff9b:1:12a9:fe:a9fe::", "64:ff9b:1::/48"},
		{"local NAT64 network /96", "64:ff9b:1:abcd::a9fe:a9fe", "64:ff9b:1::/48"},
		{"local NAT64 network /64", "64:ff9b:1:0:a9:fea9:fe00:0", "64:ff9b:1::/48"},
		{"local NAT64 ambiguous private /56", "64:ff9b:1:808:8:a01::", "64:ff9b:1::/48"},
		{"local NAT64 ambiguous private /64", "64:ff9b:1:808:a:100::", "64:ff9b:1::/48"},
		{"6to4", "2002:7f00:1::", "2002::/16"},
		{"Teredo client", "2001:0:808:808:0:0:80ff:fffe", "2001::/32"},
		{"Teredo server", "2001:0:7f00:1:0:0:f7f7:fbfb", "2001::/32"},
		{"ISATAP", "2001:db8::5efe:7f00:1", "2001:db8::/32"},
	} {
		t.Run(test.name, func(t *testing.T) {
			policy := networkpolicy.Policy{
				Allowed: []netip.Prefix{netip.MustParsePrefix(test.allowance)},
			}

			assert.False(t, policy.Allows(netip.MustParseAddr(test.address)))
		})
	}

	policy := networkpolicy.Policy{Allowed: []netip.Prefix{
		netip.MustParsePrefix("64:ff9b::/96"),
		netip.MustParsePrefix("64:ff9b:1::/48"),
		netip.MustParsePrefix("2002::/16"),
		netip.MustParsePrefix("2001::/32"),
		netip.MustParsePrefix("2001:db8::/32"),
	}}
	for _, address := range []string{
		"64:ff9b::808:808",
		"64:ff9b:1:808:8:808:808:808",
		"2002:808:808::",
		"2001:0:808:808:0:0:f7f7:fbfb",
		"2001:db8::5efe:808:808",
	} {
		assert.True(t, policy.Allows(netip.MustParseAddr(address)), address)
	}
}

func TestPolicyAllowancesCannotReachMetadataEndpoints(t *testing.T) {
	allowed, err := networkpolicy.ParseAllowedNetworks(
		"169.254.0.0/16,168.63.129.16,100.64.0.0/10,fd00::/8,::/96,::ffff:0:0:0/96,64:ff9b::/96")
	require.NoError(t, err)

	policy := networkpolicy.Policy{Allowed: allowed}

	for _, address := range []string{
		"169.254.169.254",
		"::ffff:169.254.169.254",
		"168.63.129.16",
		"100.100.100.200",
		"fd00:ec2::254",
		"::a9fe:a9fe",
		"::ffff:0:a9fe:a9fe",
		"64:ff9b::a9fe:a9fe",
	} {
		t.Run(address, func(t *testing.T) {
			assert.False(t, policy.Allows(netip.MustParseAddr(address)))
		})
	}

	assert.True(t, policy.Allows(netip.MustParseAddr("100.64.0.9")))
	assert.True(t, policy.Allows(netip.MustParseAddr("fd00::1")))
}

func TestPolicyRestrictsDestinationPorts(t *testing.T) {
	ports, err := networkpolicy.ParseAllowedPorts("8443, 30000-32767")
	require.NoError(t, err)

	public := func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
	}
	defaults := networkpolicy.Policy{Lookup: public}
	extended := networkpolicy.Policy{Lookup: public, Ports: ports}

	for _, port := range []string{"443", "6443"} {
		_, err := defaults.Resolve(t.Context(), "tcp", "api.example:"+port)
		require.NoError(t, err, port)
	}

	for _, port := range []string{"80", "22", "8443", "30000", "https"} {
		_, err := defaults.Resolve(t.Context(), "tcp", "api.example:"+port)
		require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied, port)
	}

	for _, port := range []string{"8443", "30000", "31000", "32767"} {
		_, err := extended.Resolve(t.Context(), "tcp", "api.example:"+port)
		require.NoError(t, err, port)
	}

	_, err = extended.Resolve(t.Context(), "tcp", "api.example:32768")
	require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)
}

func TestParseAllowedPortsRejectsInvalidValues(t *testing.T) {
	for _, value := range []string{"0", "65536", "80-79", "http", "1-2-3", "-5", "443-"} {
		_, err := networkpolicy.ParseAllowedPorts(value)
		require.Error(t, err, value)
	}

	ports, err := networkpolicy.ParseAllowedPorts(" , 1-65535 ,")
	require.NoError(t, err)
	assert.Equal(t, []networkpolicy.PortRange{{First: 1, Last: 65535}}, ports)
}

func TestPolicyReportsDenials(t *testing.T) {
	var denials []networkpolicy.Denial

	networkpolicy.SetDenialObserver(func(denial networkpolicy.Denial) {
		denials = append(denials, denial)
	})
	t.Cleanup(func() { networkpolicy.SetDenialObserver(nil) })

	policy := networkpolicy.Policy{}
	_, err := policy.Resolve(t.Context(), "tcp", "127.0.0.1:443")
	require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)
	_, err = policy.Resolve(t.Context(), "tcp", "8.8.8.8:22")
	require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)

	assert.Equal(t, []networkpolicy.Denial{
		{Host: "127.0.0.1", Address: netip.MustParseAddr("127.0.0.1"), Port: "443", Reason: "address"},
		{Host: "8.8.8.8", Port: "22", Reason: "port"},
	}, denials)
}

func TestPolicyRejectsRedirectsToDisallowedDestinations(t *testing.T) {
	var (
		redirected bool
		port       string
		denials    []networkpolicy.Denial
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/metadata" {
			redirected = true
		}

		http.Redirect(w, r, "http://metadata.test:"+port+"/metadata", http.StatusFound)
	}))
	t.Cleanup(server.Close)

	serverURL, err := url.Parse(server.URL)
	require.NoError(t, err)

	port = serverURL.Port()

	ports, err := networkpolicy.ParseAllowedPorts(port)
	require.NoError(t, err)

	networkpolicy.SetDenialObserver(func(denial networkpolicy.Denial) {
		denials = append(denials, denial)
	})
	t.Cleanup(func() { networkpolicy.SetDenialObserver(nil) })

	policy := networkpolicy.Policy{
		Allowed: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
		Ports:   ports,
		Lookup: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if host == "metadata.test" {
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			}

			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		},
	}
	client := &http.Client{Transport: &http.Transport{DialContext: policy.DialContext}}

	request, err := http.NewRequestWithContext(
		t.Context(), http.MethodGet, "http://allowed.test:"+port+"/", nil)
	require.NoError(t, err)

	response, err := client.Do(request)
	if response != nil {
		_ = response.Body.Close()
	}

	require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)
	assert.False(t, redirected)
	require.Len(t, denials, 1)
	assert.Equal(t, "metadata.test", denials[0].Host)
	assert.Equal(t, "address", denials[0].Reason)
}

func TestPolicyRejectsRedirectToAllowedTranslationWithPrivateEmbeddedIPv4(t *testing.T) {
	var (
		dialedEmbedded bool
		redirectPort   string
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://translated.test:"+redirectPort+"/metadata", http.StatusFound)
	}))
	t.Cleanup(server.Close)

	serverURL, err := url.Parse(server.URL)
	require.NoError(t, err)

	redirectPort = serverURL.Port()

	ports, err := networkpolicy.ParseAllowedPorts(serverURL.Port())
	require.NoError(t, err)

	policy := networkpolicy.Policy{
		Allowed: []netip.Prefix{
			netip.MustParsePrefix("127.0.0.1/32"),
			netip.MustParsePrefix("64:ff9b:1::/48"),
		},
		Ports: ports,
		Lookup: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if host == "translated.test" {
				return []netip.Addr{netip.MustParseAddr("64:ff9b:1::7f00:1")}, nil
			}

			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if address == "[64:ff9b:1::7f00:1]:"+serverURL.Port() {
				dialedEmbedded = true
			}

			return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(
				"127.0.0.1", serverURL.Port()))
		},
	}
	client := &http.Client{Transport: &http.Transport{DialContext: policy.DialContext}}

	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL, nil)
	require.NoError(t, err)

	response, err := client.Do(request)
	if response != nil {
		_ = response.Body.Close()
	}

	require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)
	assert.False(t, dialedEmbedded, "redirect target must be rejected before Dial")
}

func TestPolicyRejectsEmbeddedIPv4BeforeResolveAndDial(t *testing.T) {
	for _, test := range []struct {
		name, address, allowance string
	}{
		{"local NAT64 suffix", "64:ff9b:1::7f00:1", "64:ff9b:1::/48"},
		{"local NAT64 /56", "64:ff9b:1:12a9:fe:a9fe::", "64:ff9b:1::/48"},
		{"local NAT64 network /96", "64:ff9b:1:abcd::a9fe:a9fe", "64:ff9b:1::/48"},
		{"local NAT64 network /64", "64:ff9b:1:0:a9:fea9:fe00:0", "64:ff9b:1::/48"},
		{"local NAT64 ambiguous zero", "64:ff9b:1:808:8:a01::", "64:ff9b:1::/48"},
		{"local NAT64 ambiguous nonzero", "64:ff9b:1:808:a:100::", "64:ff9b:1::/48"},
		{"6to4", "2002:7f00:1::", "2002::/16"},
		{"Teredo", "2001:0:808:808:0:0:80ff:fffe", "2001::/32"},
		{"ISATAP", "2001:db8::5efe:7f00:1", "2001:db8::/32"},
	} {
		t.Run(test.name, func(t *testing.T) {
			var dialed bool

			policy := networkpolicy.Policy{
				Allowed: []netip.Prefix{netip.MustParsePrefix(test.allowance)},
				Lookup: func(context.Context, string, string) ([]netip.Addr, error) {
					return []netip.Addr{netip.MustParseAddr(test.address)}, nil
				},
				Dial: func(context.Context, string, string) (net.Conn, error) {
					dialed = true
					return nil, assert.AnError
				},
			}

			_, err := policy.Resolve(t.Context(), "tcp", "translation.test:443")
			require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)

			_, err = policy.DialContext(t.Context(), "tcp", "translation.test:443")
			require.ErrorIs(t, err, networkpolicy.ErrDestinationDenied)
			assert.False(t, dialed, "disallowed translated address reached the dialer")
		})
	}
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

func TestPolicyNormalizesMappedIPv4FromResolver(t *testing.T) {
	allowed, err := networkpolicy.ParseAllowedNetworks("127.0.0.0/8")
	require.NoError(t, err)

	mapped := netip.MustParseAddr("::ffff:127.0.0.1")

	var dialed string

	policy := networkpolicy.Policy{
		Allowed: allowed,
		Lookup: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{mapped}, nil
		},
		Dial: func(_ context.Context, _, address string) (net.Conn, error) {
			dialed = address
			conn, peer := net.Pipe()
			_ = peer.Close()

			return conn, nil
		},
	}

	resolved, err := policy.Resolve(t.Context(), "tcp", "localhost:443")
	require.NoError(t, err)
	assert.Equal(t, "127.0.0.1:443", resolved)

	connection, err := policy.DialContext(t.Context(), "tcp", "localhost:443")
	require.NoError(t, err)
	require.NoError(t, connection.Close())
	assert.Equal(t, "127.0.0.1:443", dialed)

	assert.False(t, policy.Allows(mapped),
		"an explicitly supplied mapped literal remains a disallowed translation")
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

func TestParseAllowedNetworksRejectsPrefixesBroaderThanSlashEight(t *testing.T) {
	for _, value := range []string{"0.0.0.0/0", "10.0.0.0/7", "::/0", "2001::/7"} {
		_, err := networkpolicy.ParseAllowedNetworks(value)
		require.ErrorContains(t, err, "too broad", value)
	}

	allowed, err := networkpolicy.ParseAllowedNetworks("10.0.0.0/8,fd00::/8")
	require.NoError(t, err)
	assert.Len(t, allowed, 2)
}

func TestAllowancesCopyIsIndependent(t *testing.T) {
	original, err := networkpolicy.ParseAllowances("10.0.0.0/8", "8443")
	require.NoError(t, err)

	copied := original.Copy()
	copied.Networks[0] = netip.MustParsePrefix("192.168.0.0/16")
	copied.Ports[0] = networkpolicy.PortRange{First: 1, Last: 1}

	assert.Equal(t, netip.MustParsePrefix("10.0.0.0/8"), original.Networks[0])
	assert.Equal(t, networkpolicy.PortRange{First: 8443, Last: 8443}, original.Ports[0])
}

func TestParseAllowancesRejectsInvalidNetworksOrPorts(t *testing.T) {
	_, err := networkpolicy.ParseAllowances("not-a-network", "")
	require.Error(t, err)

	_, err = networkpolicy.ParseAllowances("10.0.0.0/8", "not-a-port")
	require.Error(t, err)
}

func TestPolicyResolveFailures(t *testing.T) {
	var lookups []string

	failing := networkpolicy.Policy{
		Lookup: func(_ context.Context, network, _ string) ([]netip.Addr, error) {
			lookups = append(lookups, network)
			return nil, assert.AnError
		},
	}

	_, err := failing.Resolve(t.Context(), "tcp", "missing-port")
	require.ErrorContains(t, err, "invalid dynamic upstream address")

	for _, network := range []string{"tcp", "tcp4", "tcp6"} {
		_, err = failing.Resolve(t.Context(), network, "api.example:443")
		require.ErrorIs(t, err, assert.AnError)
	}

	assert.Equal(t, []string{"ip", "ip4", "ip6"}, lookups)

	empty := networkpolicy.Policy{
		Lookup: func(context.Context, string, string) ([]netip.Addr, error) { return nil, nil },
	}
	_, err = empty.Resolve(t.Context(), "tcp", "api.example:443")
	require.ErrorContains(t, err, "resolved to no addresses")
}
