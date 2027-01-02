// Command ownbot-egress is the per-bot egress proxy of OwnBot: Stripe Smokescreen
// v0.1.0 as a library, with one rule for the bot's allowlist or public Web access (no default rule, global list, MITM, upstream proxy, metrics or stats socket).
package main

import (
	"errors"
	"io"
	stdlog "log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/sirupsen/logrus"
	"github.com/stripe/smokescreen/pkg/smokescreen"
	acl "github.com/stripe/smokescreen/pkg/smokescreen/acl/v1"
)

// ListenAddress is where the computer reaches the proxy (alias egress-proxy on its network).
const ListenAddress = "0.0.0.0:4750"

// role is the only rule's name: every request of this proxy belongs to its one bot.
const role = "ownbot"

// PortGuard is the PostDecisionRequestHandler: Smokescreen has no port ACL, so a
// CONNECT may only go to port 443 and a plain HTTP request only to http on port 80, with the URL's
// host the same as the Host header (the host the ACL decided on is the host dialled).
func PortGuard(req *http.Request) error {
	if req.Method == http.MethodConnect {
		_, port, err := net.SplitHostPort(req.Host)
		if err != nil || port != "443" {
			return errors.New("CONNECT is allowed to port 443 only")
		}
		return nil
	}
	if req.URL == nil || req.URL.Scheme != "http" {
		return errors.New("plain requests are allowed for http only")
	}
	if req.URL.Host != req.Host {
		return errors.New("the request URL and Host header name different hosts")
	}
	if port := req.URL.Port(); port != "" && port != "80" {
		return errors.New("plain HTTP is allowed to port 80 only")
	}
	if req.Header.Get("X-Upstream-Https-Proxy") != "" {
		return errors.New("upstream proxies are not allowed")
	}
	return nil
}

// NewConfig is the whole Smokescreen configuration for `policy`.
func NewConfig(policy Policy, logger *logrus.Logger) (*smokescreen.Config, error) {
	config := smokescreen.NewConfig()
	config.Log = logger
	config.Network = "ip4"
	config.UnsafeAllowPrivateRanges = false
	config.AllowMissingRole = false
	config.RoleFromRequest = func(*http.Request) (string, error) { return role, nil }
	deny := append([]string{}, ExtraDenyRanges...)
	var cluster []*net.IPNet
	if raw := os.Getenv("OWNBOT_EGRESS_DENY_CIDRS"); raw != "" {
		for _, item := range strings.Split(raw, ",") {
			ip, network, err := net.ParseCIDR(item)
			if err != nil || ip.To4() == nil || !ip.Equal(network.IP) {
				return nil, errors.New("invalid egress deny CIDR")
			}
			deny = append(deny, item)
			cluster = append(cluster, network)
		}
	}
	config.Resolver = GuardResolver{
		Next: &net.Resolver{PreferGo: true}, Open: policy.Mode == "open", Deny: cluster, DeniedHosts: policy.DeniedHosts,
	}
	config.PostDecisionRequestHandler = PortGuard
	config.ConnectTimeout = 10 * time.Second
	config.DNSTimeout = 5 * time.Second
	config.IdleTimeout = 300 * time.Second
	config.ReadHeaderTimeout = 10 * time.Second
	config.ExitTimeout = 5 * time.Second
	config.MaxConcurrentConnectTunnels = 64
	config.MaxConcurrentRequests = 64
	config.StatsSocketDir = ""
	if err := config.SetDenyRanges(deny); err != nil {
		return nil, err
	}
	action := acl.Enforce
	disabled := []string{"open", "report"}
	if policy.Mode == "open" {
		action = acl.Open
		disabled = []string{"report"}
	}
	rules := &acl.ACL{
		Rules: map[string]acl.Rule{
			role: {Project: role, Policy: action, DomainGlobs: append([]string{}, policy.Hosts...)},
		},
		Logger: logger,
	}
	if err := rules.DisablePolicies(disabled); err != nil {
		return nil, err
	}
	if err := rules.Validate(); err != nil {
		return nil, err
	}
	config.EgressACL = rules
	return config, nil
}

func main() {
	logger := logrus.New()
	logger.SetOutput(os.Stderr)
	logger.SetFormatter(WhitelistFormatter{})
	logrus.SetFormatter(WhitelistFormatter{})

	policy, err := ParsePolicy(os.Getenv("OWNBOT_EGRESS_POLICY"))
	if err != nil {
		logger.WithField("decision_reason", err.Error()).Error("invalid policy")
		os.Exit(2)
	}
	formatter := WhitelistFormatter{Revision: policy.Revision}
	logger.SetFormatter(formatter)
	logrus.SetFormatter(formatter)
	stdlog.SetOutput(&smokescreen.Log2LogrusWriter{Entry: logger.WithField("stdlog", "1")})
	stdlog.SetFlags(0)

	config, err := NewConfig(policy, logger)
	if err != nil {
		logger.WithField("decision_reason", err.Error()).Error("invalid configuration")
		os.Exit(2)
	}
	listener, err := net.Listen("tcp4", ListenAddress)
	if err != nil {
		logger.Error("cannot listen")
		os.Exit(1)
	}
	if policy.RecordVisits {
		logger.AddHook(&VisitHook{Output: os.Stdout})
		logger.SetOutput(io.Discard)
	}
	config.Listener = listener
	smokescreen.StartWithConfig(config, nil)
}
