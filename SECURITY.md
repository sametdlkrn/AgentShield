# Security Policy

AgentShield is a local developer safety tool. It does not require a cloud backend or AI API key in the MVP.

## Reporting

Please report security issues privately through GitHub security advisories when available, or open a minimal issue that avoids sensitive details.

## Scope

Security-sensitive areas include:

- command execution,
- file revert behavior,
- protected path matching,
- VS Code extension webview behavior,
- dependency and config analysis.

## Current Guarantees

- `revert-unrelated` asks for confirmation before reverting tracked files.
- Risk checks are deterministic and local.
- No project source code is sent to a remote service by AgentShield.
- From version 0.7.1 on, npm versions are built from a tag on `main` by [publish.yml](.github/workflows/publish.yml). No npm key is stored, and the maintainer approves each version with a second factor. `npm audit signatures` checks the origin of an installed version.
