# Native Assistant adapter acceptance

This record serves integration developers connecting an existing desktop account to Persona Assistant. The user-facing
requirement is complete Assistant support: conversations, tasks, schedules, tools and approvals, using the original
application and account. A provider must meet the requirements below before its Assistant launcher is advertised.

## Current implementation

TraeX has a dedicated app-server Assistant runtime, native model discovery, separate workers, hidden context, shared
memory and Persona tool routing. Aime and DoubaoWork remain available as Agent conversation providers. Their complete
native Assistant adapters are unfinished; no Assistant capability is enabled for them.

TraeX task supervision is available with `assistant.supervision: true`. On 2026-12-01, native tests verified distinct
application-context instructions taking effect, changing after a native context compaction, and being revoked without
altering user input. Empty application fragments alone retained earlier instructions, so demotion sends an explicit
revocation on the same authoritative channel. The runtime keeps the raw manager policy per session, restores it before
the next turn after restart, rejects busy role changes and advertises `supervision_policy` only with this opt-in.
A live Persona task also verified the full path: a TraeX Assistant planned a single task, the original TraeX Agent
returned its requested marker, and the same Assistant called `task_review` to accept the result. The worker and
supervisor both used the original account and native model.

Default task dispatch was also verified on 2026-12-01 after configuring Agents and the active profile's worker tiers
for the ordinary TraeX bridge. The planner omitted launcher, model, tier and effort. Persona selected TraeX with
GPT-6.1-Sol in plan mode, the worker actually read a fixture file, and its TraeX supervisor accepted the result through
`task_review`. A separate native sandbox probe attempted a write, which was refused without creating the file.

`lib/native-fetch.js` keeps requests inside the existing desktop renderer so the application owns authentication,
cookies and request signing. It verifies the original account and configured service origin before sending. Response
bodies stream through a temporary debugger binding. Cancellation, disconnection and renderer reload stop pending
requests; an interrupted write has unknown delivery and must not be replayed automatically. Credentials are not copied
into bridge request headers or returned to Persona.

`mcp-proxy.mjs` forwards a native stdio MCP connection to one authenticated loopback route. Each route belongs to one
Assistant worker, and revoking that route aborts active calls. The proxy propagates MCP cancellation and never retries
an unacknowledged call. These modules supply transport; the native adapter must independently verify the source of
every call before admitting it to the route. A global desktop connector alone does not establish conversation ownership.

## Required checks

| Area | Acceptance evidence |
| --- | --- |
| Original backend | The original logged-in account supplies the model catalog and executes the turn. Account switching is rejected. |
| New conversation | Creation sends no user prompt. The first user message is acknowledged once, with a durable native conversation ID. |
| Context and memory | Persona context is supplied through a native hidden-context field and refreshed every turn. Memory access stays in the selected memory directory. |
| Persona tools | The model actually calls Persona task and schedule tools. Calls reach `rt.callTool` with the correct session ID and `assistant: true`. |
| Tool ownership | Native conversation and execution identities are checked before dispatch. Another native conversation cannot invoke this worker's tools. |
| Permissions | Plan mode blocks writes at execution time. Permission changes cannot affect other conversations or bypass Persona command gates. |
| Approval | Native questions and permission requests reach `rt.ask`. Rejecting a request prevents its side effect; disconnecting cancels the pending request. |
| Lifecycle | Stop interrupts the native run and settles pending tools. Restart restores history and delivery receipts without resending uncertain writes. |
| Concurrent use | Two Assistant conversations and the user's existing desktop conversations keep separate execution, context and approval state. |

## Native interface probes

The following observations were made on 2026-11-27 against the original logged-in desktop accounts. They describe the
interfaces tested, not a claim that the applications cannot support third-party Assistant integrations.

### DoubaoWork

- Requests made through the original renderer successfully verified the original account, read its native model
  catalog and received a native model response.
- The original application's tool pipeline executed a harmless MCP fixture and returned a value that was absent from
  the model's prompt. This verifies real native tool execution.
- The stdio call metadata contained client capabilities and a progress token, but no verified conversation or sandbox
  identity. That transport alone cannot authorize a call as a particular Persona worker.
- Setting `enable_sandbox: false` with the native `AlwaysAsk` mode did not enforce read-only execution: a test turn wrote
  a file in its isolated fixture directory. This setting cannot represent Persona plan mode.
- Globally disabling a connector and enabling it for a single conversation returned successful API responses, but the
  model could not execute the fixture. API acknowledgement alone is insufficient proof of connector isolation.
- The attempted independent local tool channel received no execution events. Browser dispatcher and sandbox callbacks
  identified in the loaded JavaScript did not observe the successful native fixture calls. They are not a verified
  execution or approval interceptor for this application version.

Remaining requirement: a native tool execution channel with trustworthy conversation identity, execution-time
permission control and approval callbacks. Enabling a global MCP connector or adding instructions to a prompt does not
satisfy that requirement.

### Aime

- Original-account session and personal-space queries succeeded. Ordinary conversation access is available.
- The tested legacy MCP list and model trace interfaces returned permission failures.
- The current version's MCP list endpoint returned a server error even with the original account's personal-space ID.
  This result does not establish that the account lacks permission for every native tool interface.
- The old desktop model proxy rejected its cached credential and the tested official device-credential flow. It was
  not used as an alternative execution backend.
- The desktop source exposes a native local-tool result channel. A supported route for registering arbitrary Persona
  tools and delivering their source identity to the adapter has not been verified.

Remaining requirement: an available native tool registration and callback interface, with valid original-account
authorization, per-conversation context and enforceable permissions. Relabeling a different backend does not satisfy
the original-account requirement.

## Verification scope

The bridge unit suite covers native transport authentication boundaries, stream interruption, MCP worker isolation,
route revocation and stdio cancellation. The isolated real-node integration checks Assistant registration, native model
mapping, hidden context and scoped Persona tool calls using a synthetic app-server provider. These checks validate the
bridge infrastructure; they do not establish complete native Aime or DoubaoWork Assistant support.
