package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
	"github.com/stripe/smokescreen/pkg/smokescreen"
	acl "github.com/stripe/smokescreen/pkg/smokescreen/acl/v1"
)

func TestParsePolicyAcceptsExactHosts(t *testing.T) {
	policy, err := ParsePolicy(`{"revision":3,"hosts":["api.example.com","xn--bcher-kva.example"]}`)
	if err != nil || policy.Revision != 3 || len(policy.Hosts) != 2 {
		t.Fatalf("got %+v, %v", policy, err)
	}
	if _, err := ParsePolicy(`{"revision":1,"hosts":[]}`); err != nil {
		t.Fatalf("an empty list (deny all) is a valid policy: %v", err)
	}
}

func TestParsePolicyRefusesAnythingElse(t *testing.T) {
	many := make([]string, MaxHosts+1)
	for i := range many {
		many[i] = fmt.Sprintf(`"h%d.example.com"`, i)
	}
	cases := map[string]string{
		"empty":           ``,
		"not json":        `{`,
		"unknown field":   `{"revision":1,"hosts":[],"allowAll":true}`,
		"unknown mode":    `{"revision":1,"hosts":[],"mode":"report"}`,
		"trailing":        `{"revision":1,"hosts":[]} {}`,
		"no hosts":        `{"revision":1}`,
		"revision 0":      `{"revision":0,"hosts":[]}`,
		"duplicate":       `{"revision":1,"hosts":["a.example.com","a.example.com"]}`,
		"too many":        `{"revision":1,"hosts":[` + strings.Join(many, ",") + `]}`,
		"denied wildcard": `{"revision":1,"hosts":[],"deniedHosts":["*.example.com"]}`,
		"duplicate deny":  `{"revision":1,"hosts":[],"deniedHosts":["a.example.com","a.example.com"]}`,
		"wildcard":        `{"revision":1,"hosts":["*.example.com"]}`,
		"ip":              `{"revision":1,"hosts":["1.2.3.4"]}`,
		"ipv6":            `{"revision":1,"hosts":["[::1]"]}`,
		"upper case":      `{"revision":1,"hosts":["Example.com"]}`,
		"unicode":         `{"revision":1,"hosts":["bücher.example"]}`,
		"port":            `{"revision":1,"hosts":["example.com:443"]}`,
		"trailing dot":    `{"revision":1,"hosts":["example.com."]}`,
		"single label":    `{"revision":1,"hosts":["localhost"]}`,
		"numeric tld":     `{"revision":1,"hosts":["0x7f.1"]}`,
		"userinfo":        `{"revision":1,"hosts":["user@example.com"]}`,
		"leading hyphen":  `{"revision":1,"hosts":["-a.example.com"]}`,
		"space":           `{"revision":1,"hosts":["a .example.com"]}`,
		"underscore host": `{"revision":1,"hosts":["a_b.example.com"]}`,
	}
	for name, raw := range cases {
		if _, err := ParsePolicy(raw); err == nil {
			t.Errorf("%s: accepted %q", name, raw)
		}
	}
}

func TestAddressDenied(t *testing.T) {
	denied := []string{"10.1.2.3", "172.17.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "255.255.255.255", "224.0.0.1", "192.0.0.8", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "240.0.0.1", "::1", "2606:4700::1111", "64:ff9b::808:808", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "fe80::1"}
	for _, text := range denied {
		if !AddressDenied(net.ParseIP(text)) {
			t.Errorf("%s allowed", text)
		}
	}
	for _, text := range []string{"1.1.1.1", "8.8.8.8", "192.88.99.10", "::ffff:1.1.1.1"} {
		if AddressDenied(net.ParseIP(text)) {
			t.Errorf("%s denied", text)
		}
	}
}

// fakeLookup answers from a table and counts the names asked; a name may answer differently each time.
type fakeLookup struct {
	mu      sync.Mutex
	answers map[string][][]string
	asked   map[string]int
}

func (f *fakeLookup) LookupPort(_ context.Context, _, service string) (int, error) {
	return net.LookupPort("tcp", service)
}

func (f *fakeLookup) LookupIP(_ context.Context, _, host string) ([]net.IP, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := f.asked[host]
	f.asked[host] = n + 1
	rounds := f.answers[host]
	if len(rounds) == 0 {
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}
	var ips []net.IP
	for _, text := range rounds[n%len(rounds)] {
		ips = append(ips, net.ParseIP(text))
	}
	return ips, nil
}

func (f *fakeLookup) count(host string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.asked[host]
}

func TestGuardResolverRefusesTheWholeNameIfAnyAddressIsDenied(t *testing.T) {
	next := &fakeLookup{asked: map[string]int{}, answers: map[string][][]string{
		"public.example.com": {{"192.88.99.10"}},
		"mixed.example.com":  {{"192.88.99.10", "10.0.0.1"}},
		"meta.example.com":   {{"169.254.169.254"}},
		"v6.example.com":     {{"2606:4700::1111"}},
	}}
	guard := GuardResolver{Next: next}
	if ips, err := guard.LookupIP(context.Background(), "ip", "public.example.com"); err != nil || len(ips) != 1 {
		t.Fatalf("public: %v %v", ips, err)
	}
	for _, host := range []string{"mixed.example.com", "meta.example.com", "v6.example.com", "missing.example.com"} {
		if ips, err := guard.LookupIP(context.Background(), "ip", host); err == nil {
			t.Errorf("%s resolved to %v", host, ips)
		}
	}
	for _, literal := range []string{"192.88.99.10", "::ffff:192.88.99.10", "localhost"} {
		if _, err := guard.LookupIP(context.Background(), "ip", literal); err == nil {
			t.Errorf("%s resolved", literal)
		}
		if next.count(literal) != 0 {
			t.Errorf("%s was looked up", literal)
		}
	}
}

func TestOpenPolicyAllowsPublicHostsAndRefusesRebinding(t *testing.T) {
	policy, err := ParsePolicy(`{"revision":1,"hosts":[],"mode":"open"}`)
	if err != nil {
		t.Fatal(err)
	}
	logger := logrus.New()
	logger.SetOutput(io.Discard)
	config, err := NewConfig(policy, logger)
	if err != nil {
		t.Fatal(err)
	}
	decision, err := config.EgressACL.Decide(acl.DecideArgs{Service: role, Host: "public.example.com"})
	if err != nil || decision.Result != acl.Allow {
		t.Fatalf("public hostname outside the allowlist: %v %v", decision, err)
	}
	guard := config.Resolver.(GuardResolver)
	guard.Next = &fakeLookup{asked: map[string]int{}, answers: map[string][][]string{
		"public.example.com":  {{"1.1.1.1"}, {"1.1.1.1", "10.0.0.1"}},
		"meta.example.com":    {{"169.254.169.254"}},
		"private.example.com": {{"192.168.1.1"}},
		"ipv6.example.com":    {{"fd00:ec2::254"}},
	}}
	for _, host := range []string{"public.example.com", "1.1.1.1"} {
		if _, err := guard.LookupIP(context.Background(), "tcp", host); err != nil {
			t.Fatalf("%s: %v", host, err)
		}
	}
	for _, host := range []string{"public.example.com", "127.0.0.1", "169.254.169.254", "::1", "::ffff:10.0.0.1", "192.88.99.10", "meta.example.com", "private.example.com", "ipv6.example.com"} {
		if _, err := guard.LookupIP(context.Background(), "tcp", host); err == nil {
			t.Errorf("%s resolved to a forbidden address", host)
		}
	}
}

func TestFormatterKeepsOnlyWhitelistedFields(t *testing.T) {
	var out bytes.Buffer
	logger := logrus.New()
	logger.SetOutput(&out)
	logger.SetFormatter(WhitelistFormatter{Revision: 7})
	logger.WithFields(logrus.Fields{
		"requested_host":      "api.example.com:443",
		"proxy_type":          "connect",
		"allow":               false,
		"decision_reason":     strings.Repeat("r", 500),
		"inbound_remote_addr": "172.18.0.2:5555",
		"trace_id":            "secret-trace",
		"id":                  "x",
	}).Warn("CANONICAL-PROXY-DECISION")
	line := out.String()
	for _, absent := range []string{"172.18.0.2", "secret-trace", strings.Repeat("r", 201)} {
		if strings.Contains(line, absent) {
			t.Errorf("line keeps %q: %s", absent, line)
		}
	}
	for _, present := range []string{`"revision":7`, `"requested_host":"api.example.com:443"`, `"allow":false`, `"proxy_type":"connect"`} {
		if !strings.Contains(line, present) {
			t.Errorf("line lacks %s: %s", present, line)
		}
	}
}

// harness runs the real proxy configuration on loopback with a fake DNS and a dialer that records
// what would be dialled (and dials nothing).
type harness struct {
	address string
	lookup  *fakeLookup
	mu      sync.Mutex
	dialled []string
}

func (h *harness) dials() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string{}, h.dialled...)
}

func startProxy(t *testing.T, policy Policy, answers map[string][][]string) *harness {
	t.Helper()
	logger := logrus.New()
	logger.SetOutput(io.Discard)
	config, err := NewConfig(policy, logger)
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{lookup: &fakeLookup{asked: map[string]int{}, answers: answers}}
	guard := config.Resolver.(GuardResolver)
	guard.Next = h.lookup
	config.Resolver = guard
	config.ProxyDialTimeout = func(_ context.Context, _, address string, _ time.Duration) (net.Conn, error) {
		h.mu.Lock()
		h.dialled = append(h.dialled, address)
		h.mu.Unlock()
		return nil, errors.New("test: no dial")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	config.Listener = listener
	h.address = listener.Addr().String()
	quit := make(chan interface{})
	done := make(chan struct{})
	go func() {
		smokescreen.StartWithConfig(config, quit)
		close(done)
	}()
	t.Cleanup(func() {
		close(quit)
		<-done
	})
	return h
}

// send writes one raw request and returns the status code of the answer.
func (h *harness) send(t *testing.T, raw string) int {
	t.Helper()
	conn, err := net.DialTimeout("tcp", h.address, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	if _, err := io.WriteString(conn, raw); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("no answer to %q: %v", raw, err)
	}
	return response.StatusCode
}

func connect(target string, extra string) string {
	return "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n" + extra + "\r\n"
}

func TestProxyEnforcesThePolicy(t *testing.T) {
	h := startProxy(t, Policy{Revision: 1, Hosts: []string{"allowed.example.com", "mixed.example.com", "meta.example.com", "rebind.example.com"}}, map[string][][]string{
		"allowed.example.com": {{"192.88.99.10"}},
		"blocked.example.com": {{"192.88.99.11"}},
		"mixed.example.com":   {{"192.88.99.10", "10.0.0.1"}},
		"meta.example.com":    {{"169.254.169.254"}},
		"rebind.example.com":  {{"192.88.99.12"}, {"127.0.0.1"}},
	})

	h.send(t, connect("allowed.example.com:443", ""))
	if got := h.dials(); len(got) != 1 || got[0] != "192.88.99.10:443" {
		t.Fatalf("allowed CONNECT dialled %v", got)
	}

	refused := []string{
		connect("blocked.example.com:443", ""),
		connect("allowed.example.com:22", ""),
		connect("allowed.example.com:80", ""),
		connect("192.88.99.10:443", ""),
		connect("[::ffff:192.88.99.10]:443", ""),
		connect("[64:ff9b::c058:630a]:443", ""),
		connect("mixed.example.com:443", ""),
		connect("meta.example.com:443", ""),
		connect("allowed.example.com:443", "X-Upstream-Https-Proxy: https://relay.example.net\r\n"),
		"GET http://allowed.example.com:8080/ HTTP/1.1\r\nHost: allowed.example.com:8080\r\n\r\n",
		"GET https://allowed.example.com/ HTTP/1.1\r\nHost: allowed.example.com\r\n\r\n",
		"GET http://blocked.example.com/ HTTP/1.1\r\nHost: allowed.example.com\r\n\r\n",
		"GET http://blocked.example.com/ HTTP/1.1\r\nHost: blocked.example.com\r\n\r\n",
	}
	for _, raw := range refused {
		if status := h.send(t, raw); status < 400 {
			t.Errorf("%q answered %d", raw, status)
		}
	}
	if got := h.dials(); len(got) != 1 {
		t.Fatalf("a refused request dialled: %v", got)
	}
	// A refused host is never even resolved.
	if n := h.lookup.count("blocked.example.com"); n != 0 {
		t.Errorf("blocked host looked up %d times", n)
	}

	h.send(t, "GET http://allowed.example.com/ HTTP/1.1\r\nHost: allowed.example.com\r\n\r\n")
	if got := h.dials(); len(got) != 2 || got[1] != "192.88.99.10:80" {
		t.Fatalf("allowed GET dialled %v", got)
	}
	// An absolute URL wins over the Host header (net/http sets req.Host from it): the host decided
	// on is the host dialled and the Host sent upstream, so a mismatched header changes nothing.
	h.send(t, "GET http://allowed.example.com/ HTTP/1.1\r\nHost: blocked.example.com\r\n\r\n")
	if got := h.dials(); len(got) != 3 || got[2] != "192.88.99.10:80" {
		t.Fatalf("absolute-form GET dialled %v", got)
	}

	// Rebinding: the name answers public, then loopback; the proxy dials exactly what it checked.
	for i := 0; i < 4; i++ {
		h.send(t, connect("rebind.example.com:443", ""))
	}
	for _, address := range h.dials() {
		if strings.HasPrefix(address, "127.") {
			t.Fatalf("dialled a rebound address: %v", h.dials())
		}
	}
	if got := h.dials(); len(got) != 5 {
		t.Fatalf("expected two rebind dials to the public address, got %v", got)
	}
}

func TestProxyDeniesProviderHostsInBothModes(t *testing.T) {
	for _, mode := range []string{"open", "allowlist"} {
		t.Run(mode, func(t *testing.T) {
			policy, err := ParsePolicy(`{"revision":1,"mode":"` + mode + `","hosts":["model.example.com","tool.example.com"],"deniedHosts":["model.example.com","auth.example.com"]}`)
			if err != nil {
				t.Fatal(err)
			}
			h := startProxy(t, policy, map[string][][]string{
				"model.example.com": {{"1.1.1.1"}},
				"auth.example.com":  {{"1.0.0.1"}},
				"tool.example.com":  {{"8.8.8.8"}},
			})
			for _, raw := range []string{
				connect("model.example.com:443", ""),
				connect("MODEL.EXAMPLE.COM:443", ""),
				connect("model.example.com.:443", ""),
				"GET http://auth.example.com/ HTTP/1.1\r\nHost: auth.example.com\r\n\r\n",
			} {
				if status := h.send(t, raw); status < 400 {
					t.Errorf("%q answered %d", raw, status)
				}
			}
			if h.lookup.count("model.example.com") != 0 || h.lookup.count("auth.example.com") != 0 {
				t.Fatal("the proxy looked up a denied hostname")
			}
			h.send(t, connect("tool.example.com:443", ""))
			if got := h.dials(); len(got) != 1 || got[0] != "8.8.8.8:443" {
				t.Fatalf("proxy dialled %v", got)
			}
		})
	}
}
