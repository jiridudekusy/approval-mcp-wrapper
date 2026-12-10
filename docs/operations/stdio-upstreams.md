# stdio MCP upstreams

In **Upstreams → Add upstream**, select **stdio**. Configure:

- **Executable**: a program available to the wrapper, for example `node` or an absolute executable path.
- **Arguments**: a JSON array, for example `["/app/local-mcp/server.mjs"]`. Each string is one argument; spaces are preserved. No shell is inserted, so `$VAR`, `~`, pipes and command substitutions are not expanded.
- **Working directory**: optional absolute path on the wrapper host.
- **Environment variables**: optional JSON object of string values, for example `{"API_TOKEN":"replace-me"}`. Prefer this field to putting secrets in arguments.
- **Encrypted configuration files**: upload or paste UTF-8 text files (up to eight,
  256 KiB each / 512 KiB combined). Only names, byte counts and modification dates
  are returned by the admin API. Leave an existing file untouched to keep it,
  replace its content, or explicitly mark it for removal.

Use `{{file:kubeconfig}}` to reference the temporary absolute path of a file
named `kubeconfig`. References work in arguments, environment values and the
contents of other uploaded files. They substitute paths, never file contents.
For example, `config.toml` can contain `kubeconfig = "{{file:kubeconfig}}"`.

Set the usual alias, description, metadata and presentation plugin. Saving
allows the wrapper to launch the program for discovery; **Discover tools**
also launches it when no connection exists. Configure tool visibility and
approval rules under **Access → Profiles**, just as for HTTP upstreams.
Changing transport requires adding a new upstream; editing an existing record
cannot silently turn a remote endpoint into a local executable.

## Docker

Programs run **inside the wrapper container**, as its `node` user, not on the
MCP client's machine or the Docker host. Paths, installed packages and the
working directory must exist there. The standard image includes Node/npm,
not every Python/uv/other runtime or every MCP server.

Prefer installing a pinned MCP server and its dependencies in a derived image:

```dockerfile
FROM ghcr.io/jiridudekusy/approval-mcp-wrapper:<your-pinned-version>
COPY --chown=node:node local-mcp/ /app/local-mcp/
```

Ship that server's dependencies too. Alternatively, mount a trusted server
directory read-only into a known container path. Do not mount the Docker
socket or the entire host home directory. A command such as `npx` or `uvx`
may download packages when started: this feature does not install, pin or
persist such dependencies for you. Avoid relying on mutable package versions.

## Credentials and trust

Configured environment overrides are encrypted using the existing
upstream-bound credential vault, within the encrypted configuration storage.
Admin list/create/update responses never return their names or values.
Editing starts with an empty environment field:

- leave it blank to keep stored overrides;
- supply a new object to replace the entire set, not merge;
- use `{}` or the remove-credential checkbox to remove all overrides.

The subprocess inherits only the SDK's basic system environment (such as
`PATH` and `HOME`), plus explicitly configured overrides. It does **not**
inherit the wrapper's full environment, storage key or arbitrary API tokens.
`APPROVAL_MCP_*` override names are reserved. Subprocess stderr is discarded
rather than copied into wrapper logs; stdout must contain MCP messages only.
Use the upstream's own safe diagnostics for startup failures.

**This is trusted code execution, not a process sandbox.** A stdio server has
the wrapper's operating-system permissions, filesystem access and network
access. It may read files accessible to that user, including mounted storage.
Not inheriting environment secrets does not protect against a malicious
program with those permissions. Only administrators with a valid browser
session and CSRF token can configure these processes; MCP agents cannot add
them through the self-management tools. HTTP private-address restrictions
apply to HTTP connections, not subprocess networking.

## Temporary configuration files

The file contents live inside the upstream-bound encrypted credential envelope;
no schema migration or new master key is required. Existing HTTP credentials and
stdio environment-only records continue to work. Removing/replacing environment
variables does not remove stored files. The admin API patches individual files
through `credentials.files`: a string replaces content, `null` removes that file,
and an omitted entry preserves it.

After storage unlock, and only when connecting to the stdio process, the wrapper
materializes the files in a private `0700` directory with `0600` files. Docker's
Linux `/dev/shm` is the default. `APPROVAL_MCP_RUNTIME_FILES_DIR` may point to a
different existing Linux **tmpfs** mount. The wrapper checks its filesystem type;
there is no silent fallback to ordinary `/tmp` or the persistent `/data` volume.
Native non-Linux file materialization is not implemented; Docker's Linux backend
can be used from macOS/Windows. Ordinary stdio connections without files do not
require tmpfs.

Failure to prepare any file prevents the process from starting. Failed connects,
process exit, explicit close and reconfiguration remove that connection's files.
At storage-server startup (even before unlocking), abandoned private session
directories belonging to dead wrapper PIDs are scavenged; live sessions are left
alone. This is best-effort crash cleanup, not guaranteed memory erasure. Stopping
the container removes its tmpfs mount. Plan container shared-memory size for the
number of configured upstreams, for example `shm_size: "64m"` in Compose.

This is **encryption at rest with temporary runtime exposure**, not isolation
from an agent administering Docker or from another process running as the same
user. Tmpfs can be swapped; disable swap or use encrypted swap when required.
Do not upload an untrusted kubeconfig: authentication helpers can execute code.

## Lifecycle and protocol

Discovery reuses a live process, and concurrent discovery requests are
deduplicated. The SDK may launch a short-lived additional process for protocol
negotiation; server startup must not itself perform business operations.
The initial connection has a 30-second budget, with a 10-second discovery
probe. Failed connection attempts are closed. Reconfiguration, upstream
deletion and server shutdown close the session process, escalating from stdin
closure to termination if necessary. This manages the direct child; programs
must clean up their own descendants and must not daemonize.

Per-profile execution timeouts and cancellation still apply. The wrapper
never automatically repeats a tool call after an uncertain result. Killing a
request cannot guarantee rollback of work already performed by a server.
A crashed server can be reconnected on later tool discovery; a failed catalog
refresh never silently replays the original tool operation.

Modern Tasks and Skills are forwarded over the same stdio connection. Legacy
servers use `initialize` and ordinary blocking tool results. The wrapper's
public MCP endpoint stays HTTP/OAuth; stdio is an **upstream** transport.
Existing stored records without a `transport` field remain HTTP without a
data migration or credential reset.

Workspace declarative setup supports HTTP and stdio, but refuses to change an
existing alias's transport (`setup.transport_conflict`). A stdio plan shows the
exact command/arguments/cwd and file names/status, never file content. Testing
requires an explicit administrator confirmation that these programs may execute;
the test starts them before the final passkey approval, but invokes no tools.
Final application still requires the existing passkey and a fresh verification
ticket bound to the credentials and unchanged plan.

## Declarative setup with files

Example `.approval-mcp.json` (also in
[`docs/examples/kubernetes-stdio.approval-mcp.json`](../examples/kubernetes-stdio.approval-mcp.json)):

```json
{
  "source": "kubernetes-workspace",
  "upstreams": [{
    "alias": "kubernetes_work",
    "transport": "stdio",
    "stdio": {
      "command": "/usr/local/bin/kubernetes-mcp-server",
      "args": ["--config", "{{file:config.toml}}"]
    },
    "credentials": { "files": {
      "config.toml": { "fileEnv": "K8S_MCP_CONFIG_PATH" },
      "kubeconfig": { "fileEnv": "K8S_KUBECONFIG_PATH" }
    } }
  }]
}
```

Install a pinned Kubernetes MCP binary inside the wrapper's image separately.
On the machine running the setup CLI, set the two environment variables to
operator-selected file paths. The CLI reads them directly and submits their
contents without printing them. A workspace declaration cannot specify a
literal local file path to read. `{ "env": "VARIABLE" }` instead supplies file
contents from that environment variable; `credentials.env` supports the same
environment reference format for subprocess environment values.

If sources are unavailable, the request lists the required names and the
administrator pastes their contents into the approval page. For direct API use,
declare `credentialFields: ["file:config.toml", "file:kubeconfig"]` and
`credentialsRequired: true`. Env fields use `env:VARIABLE_NAME` (case-sensitive).
The setup transport has a 1 MiB request limit including JSON encoding.

Setup credentials are a complete replacement set, unlike the incremental admin
file editor. Omitting credentials preserves the existing set if the connection
is unchanged and all declared fields exist. Changing the executable, arguments
or cwd requires supplying/entering credentials again rather than automatically
passing old credentials to a different program. Repeating an identical setup is
unchanged. Pending submitted secrets remain in memory only, and are discarded
after a decision, expiration or restart; nothing is written before approval.

Neither the CLI nor the wrapper automatically passes configuration contents to
an LLM. This does not prevent an agent with local file/Docker access from reading
those sources itself; operator policies and permissions remain necessary.

## Admin API shape

The same authenticated `/api/admin/upstreams` create endpoint accepts:

```json
{
  "alias": "local_example",
  "transport": "stdio",
  "stdio": {
    "command": "node",
    "args": ["/app/local-mcp/server.mjs"],
    "cwd": "/app/local-mcp"
  },
  "credentials": { "env": { "API_TOKEN": "replace-me" } }
}
```

`url` is omitted on input and returned as `""`; `allowPrivateNetwork` is false
for stdio. The public `stdio` object contains no environment variables. Updates
use the existing optimistic `version` check and preserve omitted credentials.

Verify with `npm test` and `npm run test:stdio-ui`. The latter runs an isolated
browser fixture with a real local stdio subprocess, not production accounts.
