# Workspace setup: video walkthrough

[Watch the video](media/approval-mcp-setup-demo.webm)

![Review upstream changes](media/approval-mcp-setup-demo.png)

This is an **English, silent walkthrough with on-screen explanations** of
[PR #29](https://github.com/jiridudekusy/approval-mcp-wrapper/pull/29), recorded
from commit `b0ed40340ed8744954c4ae56577e51af7f493431`. It is a preview of that
implementation, not a claim that the feature is already in a released image.

## What the recording shows

1. Generate a named MCP client token in **Access**, with management tools off.
2. Declare upstreams in `.approval-mcp.json`, with credential environment
   references rather than literal secrets.
3. Run the actual setup CLI and open its review link.
4. Review the authenticated token label, self-reported workspace name,
   addresses, metadata and credential actions; enter missing Authorization
   directly in the browser and confirm with a passkey.
5. Run the same declaration again: no duplicates or new approval.
6. Change an address, review the previous address, and supply new credentials.
7. Deny an unwanted request and verify that nothing changed.
8. Configure **Access → Profiles**: allow reading and require approval for writing.

The UI, CLI subprocess, token authentication, CSRF, WebAuthn signature
verification, credential encryption and configuration transactions are real.
The passkey is a throwaway Chromium virtual authenticator; **no macOS Touch ID
or iCloud dialog is simulated**. Tool catalogs are fictional, upstream addresses
use `.invalid`, browser networking is restricted to the demo server, and no
external MCP server or push provider is called. The demo starts with a fresh,
isolated configuration. It does not demonstrate whole-storage encryption,
production storage unlocking, notification delivery, or MCP tool execution.

The generated client token is blurred and the temporary configuration is
deleted after recording. No personal token, account or production volume is used.
The terminal-style panels show the actual CLI stdout/stderr; preparation cards
and the Docker alternative are instructions, not a recording of Docker execution.

## Try it after the feature is installed

First sign in to the web app, generate a client token in **Access**, and
store it outside Git. A setup-only token should be assigned a profile with
no tool rules; otherwise a token without assignments uses the default profile.
The CLI requires `APPROVAL_MCP_TOKEN`; an OAuth access token is not accepted.

Save this as `.approval-mcp.json`, replacing the example address with yours:

The complete two-upstream file from the recording is also available as
[workspace-setup.json](examples/workspace-setup.json).

```json
{
  "source": "project-atlas-workspace",
  "upstreams": [
    {
      "alias": "jira",
      "url": "https://jira-mcp.example.invalid/mcp",
      "displayName": "Jira (work)",
      "metadata": { "account": "work", "project": "Atlas" },
      "credentials": {
        "authorization": { "env": "JIRA_MCP_TOKEN", "prefix": "Bearer " }
      }
    }
  ]
}
```

In Bash, read the client token without echoing it, then export it:

```bash
read -rs APPROVAL_MCP_TOKEN
export APPROVAL_MCP_TOKEN
```

With a Docker image containing PR #29 and a running container named
`approval-mcp`:

```bash
docker exec -i -e APPROVAL_MCP_TOKEN -e JIRA_MCP_TOKEN \
  approval-mcp approval-mcp-setup < .approval-mcp.json
```

Or from a source checkout containing the feature:

```bash
node scripts/approval-mcp-setup.mjs \
  --file .approval-mcp.json --server http://localhost:43127
```

Open the printed link, sign in if needed, review the plan, and approve with
your passkey. If `JIRA_MCP_TOKEN` is unset, enter the complete Authorization
header value in the approval page instead. Custom headers must be supplied
through environment references; that page only collects Authorization.
Use HTTPS for a remote server; localhost HTTP is used only for this local demo.

## Important boundaries

- Setup manages shared server upstreams by **alias**, not an isolated per-workspace
  copy. An alias already used by another workspace produces an update proposal.
- A declaration is a proposal, not permission to change configuration automatically.
  The authenticated administrator must approve changes; the self-reported `source`
  is not a trusted identity.
- Profile rules and presentation plugins are configured separately. Creating an
  upstream does not automatically expose its tools. Existing rules are retained
  on updates and should be reviewed when changing an upstream's address.
- Removing an entry from the JSON does **not** delete the upstream.
- Changing an address does not silently forward the previously stored credential.
- The server's approval request expires after 15 minutes. CLI `--timeout` changes
  its local wait, not the server request lifetime. Pending requests are in memory
  and are lost on restart; rerun the CLI to submit again.
- Exit code `0` means applied or already up to date; `1` means denied, expired,
  invalid, unreachable or timed out. Run this in an interactive workspace init
  step that can wait for browser approval, not an unattended container health check.
- Choose the destination via `--server` or `APPROVAL_MCP_URL`, never in the JSON.
  Redirects are rejected. Do not put secrets in URLs or metadata either.

## Record again

Use Node.js 24 and a checkout containing the PR implementation:

```bash
npm ci
npx playwright install chromium ffmpeg
npm run build
node scripts/record-setup-demo.mjs
```

The recorder can also live in a separate checkout. Set
`SETUP_DEMO_SOURCE_DIR` to the built feature checkout and
`SETUP_DEMO_REVISION` to its verified full commit hash. The script uses that
checkout's actual server modules, CLI and built frontend. It never merges
the PR or changes production configuration.

Optional settings: `DEMO_OUTPUT_DIR`, `DEMO_SPEED` (default `1`),
`DEMO_CHROMIUM_EXECUTABLE` and `PLAYWRIGHT_BROWSERS_PATH`. The browser cache
must include the FFmpeg revision required by the installed Playwright version.

Outputs: video, poster, chapter offsets and a CLI transcript under `docs/media/`
with the prefix `approval-mcp-setup-demo`. The recording asserts successful
WebAuthn verification for both approvals, unchanged behavior on rerun, denial
without writes, preserved omitted upstreams, encrypted credentials, and explicit
profile-rule creation.
