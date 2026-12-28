# Upstream defaults and profile inheritance

Each upstream owns its `defaultRules`. Profiles **inherit by default**, including
new profiles and newly added upstreams. Existing custom rules remain custom;
an explicit **Do not use** selection remains disabled. Choose a different mode
in **Access → Profiles → Rules for upstream**:

- **Do not use:** no access through this profile. Previous custom rules remain
  stored but inactive. Another assigned profile may still grant access.
- **Inherit upstream defaults:** evaluate the upstream's current rules, not a
  copied list. Editing its defaults immediately affects inheriting profiles.
- **Own rules:** an independent rule set. On the first customization, defaults
  are copied as a starting point. Later switches preserve that custom set,
  including an intentionally empty set.

Changing the rule source does not expire OAuth grants or require clients to
sign in again. Ordinary visibility and approval checks still run on every
call; the MCP catalog is notified when rules change.

## Declarative setup

Include `defaultRules` on an HTTP or stdio upstream in `.approval-mcp.json`:

```json
{
  "source": "work-mail-workspace",
  "upstreams": [
    {
      "alias": "work_mail",
      "url": "https://mail-mcp.example.com/mcp",
      "defaultRules": [
        { "toolName": "list_messages", "outcome": "allow" },
        { "toolName": "send_message", "outcome": "require_approval" },
        { "toolName": "delete_message", "outcome": "deny" }
      ]
    }
  ]
}
```

Tool names are exact upstream names, not gateway-prefixed names or patterns.
Omitting `toolName` defines an all-tools fallback; a tool-specific rule takes
precedence over that fallback. Only one rule per tool and one fallback are
allowed. Rules default to `enabled: true` and `predicates: []`; optional
argument predicates use the existing `path`, `operator`, and `value` format.

For a **new upstream**, omitting `defaultRules` creates an all-tools
`require_approval` fallback. For an **existing upstream**, omission preserves
its current defaults. An explicit `defaultRules: []` clears all defaults;
inheriting profiles then have no access through that upstream. Without an
all-tools fallback, newly discovered or unspecified tools remain hidden.

Profiles, upstream editing and setup approval use the same tool-rule matrix:
catalog names and descriptions, search, all-tools fallback, per-tool overrides,
and bulk actions. Existing disabled or argument-conditional rules stay visible;
changing an outcome preserves its conditions. The all-tools rule can be set
before discovery; unknown stored tool rules are retained even when a catalog
cannot be loaded.

Each tool row directly offers **Use shared rule / Deny / Require approval /
Allow**. There is no separate "Enabled" checkbox or "Rule options" panel.
Choosing the shared rule removes the tool-specific override. Existing disabled
rules are not silently enabled by opening or saving the editor: their current
effective fallback remains visible until an operator explicitly chooses a new
action. Argument conditions, where present, remain available as read-only
details and are preserved when an outcome changes.

The setup approval page lets the operator edit the proposed rules. It shows a
before/after comparison (including removals, disabled rules and predicates) and
the profiles currently inheriting the upstream's defaults. During authenticated
review, it automatically attempts to discover the full catalog for connections
whose credentials are ready. Missing credentials for one connection do not
prevent discovery of other ready connections. Local stdio programs require
explicit process-execution consent first, including unchanged connections.

The matrix's **Test connection and load tools** action retries discovery. A
failed connection only displays a notice: tools from the declared rules stay
editable and no proposal is lost. Changed credentials invalidate the displayed
catalog; failed loads do not retry indefinitely. Discovery never calls tools,
writes configuration or supplies an approval verification ID.

Click **Test MCP connections** to verify the final proposal before approval.
Edits only change the pending in-memory proposal, invalidate prior verification,
and receive a new plan digest. They never write the configured upstream until
the operator confirms the final, verified proposal with their passkey. A
concurrent edit cannot reuse an old verification, including one still running.

The submitted declaration remains immutable and retries reuse its pending
request, even after operator edits. An unmodified repeat after application is
idempotent. If the operator changed the requested rules, rerunning the original
JSON may propose those original rules again; update the workspace JSON if the
operator's edits should become the desired configuration for future runs.

Setup configures the upstream's defaults. Profiles without custom rules or an
explicit mode automatically inherit them, including for a newly created
upstream. The review lists affected inheriting profiles before approval.
An inherited `allow` rule makes the tool callable without approval; the default
for a new upstream remains `require_approval`, not `allow`. Choose **Do not use**
in a profile to exclude an upstream from it.

## Administration and compatibility

Edit shared defaults in **Upstreams → Add/Edit → Upstream default rules**.
Existing profile rules remain custom after upgrade, including disabled custom
rules. Explicit `custom` and `disabled` bindings retain their behavior. A profile
with neither rules nor an explicit binding now inherits the upstream's current
defaults instead of hiding it. This applies to existing configurations too:
review upstream defaults before upgrading if previously unassigned upstreams
must stay unavailable. Select **Do not use** explicitly for those combinations.
Older upstreams without defaults behave as an empty default set. Existing
encrypted storage and keys are retained; no storage migration is required.

The internal Approval MCP tools keep their existing profile configuration;
upstream-default inheritance applies to connected upstream servers only.

Authenticated admin APIs:

- `POST /api/admin/upstreams` and `PUT /api/admin/upstreams/:id` accept
  `defaultRules`; updates retain the existing upstream version check.
- `GET /api/admin/profiles` returns effective `upstreamModes` for all connected
  upstreams and `upstreamModeVersions` for stored bindings, along with effective
  rule counts. A missing binding version means version `0`, even when the
  effective mode is `inherit`.
- `PUT /api/admin/profiles/:id/upstreams/:upstreamId` accepts
  `{ "mode": "inherit", "version": 0 }` for a new binding. Use its current
  binding version for later changes. Modes are `inherit`, `custom`, `disabled`.
- Explicit inheritance or disabled modes reject custom-rule writes until
  switched to custom. Direct custom-rule writes without a stored binding remain
  supported and persist custom mode atomically. Removing the last custom rule
  retains an intentionally empty custom set instead of restoring inheritance.
  Switching to inheritance does not delete custom rules.
- `PUT /api/setup/requests/:id/rules` accepts the current `planDigest` and
  `changes: [{ alias, defaultRules }]` and returns the revised admin review.
  This admin-only, CSRF-protected endpoint edits a pending proposal, not stored
  configuration. Old digests and stale proposals are rejected. Only default
  rules can be edited; addresses, credentials and profile membership cannot.
- `POST /api/setup/requests/:id/discover` accepts `planDigest`, selected
  `aliases`, and any required `credentials` for those aliases. Stdio targets
  also require `allowProcessExecution: true`. It is admin-only and
  CSRF-protected, uses the same address/credential checks and bounded probes
  as final verification, and may discover unchanged connections too. Its
  catalogs are never exposed to the setup requester or added to stored state.

All writes require an admin session and CSRF protection. Deleting a profile or
upstream also removes its bindings. Across assigned profiles, the existing
precedence remains **deny → require approval → allow**. Temporary grants cannot
bypass a deny or make a hidden tool available.

Run `npm run test:upstream-defaults-ui` for a disposable full-runtime test with
a real MCP client and stdio upstream, covering default inheritance, live updates,
independent customization, disabling, shared-rule editing and mobile/dark layout.
