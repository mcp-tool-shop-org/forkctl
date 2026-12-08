# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 2.x     | Yes       |
| 1.x     | Security fixes only |
| < 1.0   | No        |

## Threat model

Forkctl is an MCP server and CLI that takes a GitHub token and operates on
repositories on the user's behalf. Its threat model is:

| Asset                   | Risk                                                                 | Mitigation                                                                 |
|-------------------------|----------------------------------------------------------------------|----------------------------------------------------------------------------|
| `GITHUB_TOKEN`          | Leaked via logs, error messages, or telemetry                         | Never logged or echoed. Scrubbed from error output. No telemetry.          |
| Tool inputs (from LLM)  | Prompt-injected paths, owner/repo strings, branch names               | All inputs validated through Zod schemas. No shell interpolation of inputs.|
| Destination repo        | Wrong owner / wrong visibility on `create`                            | Operations require explicit destination owner; visibility is opt-in field. |
| Source repo             | Accidental writes during `make_forkable`                              | Default mode is `plan`; `pr` mode requires explicit flag.                  |
| Sync conflicts          | Force-overwrite of fork branches                                      | `sync` never force-pushes. Conflicts surface as `propose_sync_pr`.         |
| Local state DB          | Operation history with org/repo metadata                              | Stored in OS user-state dir, not in repo. Never transmitted.               |

## What forkctl will never do

- Force-push to any branch
- Delete a repository
- Delete a branch
- Skip git hooks
- Send telemetry, analytics, or any outbound network call other than to the configured GitHub API
- Print or persist the `GITHUB_TOKEN` value

## Reporting a vulnerability

Report security issues privately by opening a [private security advisory](https://github.com/mcp-tool-shop-org/forkctl/security/advisories/new) or by email at **64996768+mcp-tool-shop@users.noreply.github.com**.
Do not file public issues for security problems.

Include:
- Description of the vulnerability
- Steps to reproduce
- Version affected
- Potential impact

### Response timeline

| Action | Target |
|--------|--------|
| Acknowledge report | 48 hours |
| Assess severity | 7 days |
| Release fix / coordinated disclosure | 90 days |
