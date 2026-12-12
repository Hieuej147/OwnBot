# Security

## Reporting vulnerabilities

On GitHub, open this repository's **Security** tab, go to **Advisories**, and select **Report a vulnerability**. Use the private report for security issues. Keep public issues and pull requests free of unpatched vulnerability details.

Include the affected version or commit, your configuration, steps to reproduce with sample data, the impact, and whether the issue is already public. Redact secrets, access tokens, private URLs, and user data from attachments.

## Scope

This policy covers OwnBot code and the deployment files in this repository. Report vulnerabilities in a third-party provider or service to that provider.

## Security boundaries

- Use a configured identity provider and HTTPS for a public deployment. The development template enables local single-user mode.
- `TOOL_POLICY_MODE=rules` denies calls left undecided by policy. The default `always_allow` mode allows them. Explicit approval requirements, including those for eligible host tools requested by remote agents, still apply in both modes.
- Docker computers have host-enforced network boundaries. When enabled, Web access lets a bot's browser and shell contact public Internet hosts. Treat that as a decision about where a bot can send data. See [Architecture](docs/overview.md#computer-and-network-boundaries) and the [Compose guide](infra/compose/README.md).

The [security workflow](.github/workflows/security.yml) audits dependencies and validates workflow pins. The [CI workflow](.github/workflows/ci.yml) runs application and integration checks and builds the production images.
