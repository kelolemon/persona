# Conversation bridge

Who this serves: people using a chat client or CLI that Persona does not include as a built-in runtime. A configurable
companion connects that provider to the existing Agents list, conversation view and new-conversation form. It uses the
[Runtime SDK](runtimes.md); all clients receive the same session identity and capabilities.

## Setup

Create `~/.persona/session-bridge.json`, readable only by your account. The `profiles` array contains the providers you
want to connect. Each has a unique `id`, a display `name`, and a `type`: `app-server`, `http` or `browser`.

```sh
node integrations/session-bridge/companion.mjs --check
node integrations/session-bridge/companion.mjs
```

The companion connects to the same computer's Persona node. Use `--config <file>` for another configuration and
`--socket <path>` for another node. `--profile <id>` runs or checks just one provider. The check reads session lists and
prints counts, without starting conversations, sending prompts, or printing their contents.

Each provider runs as a separate runtime, with its configured name in Agents. Only implemented operations are advertised.
An unavailable provider does not stop the others. Restart the companion after changing its configuration. It does not
install clients, modify their permission settings, or turn on desktop debugging for you.

## App-server CLI

The CLI must implement the app-server `initialize`, `thread/list`, `thread/read`, `thread/resume`, `thread/start` and
`turn/*` methods. Commands run directly with an argument array. Shell aliases are not commands: use the executable path.

```json
{
  "profiles": [{
    "id": "command-provider",
    "name": "My CLI",
    "type": "app-server",
    "command": "/path/to/your-agent",
    "args": ["app-server"],
    "cwd": "/path/to/workspace"
  }]
}
```

For a provider with a shared daemon, use its documented stdio proxy command to join that daemon. A standalone server
may read saved history while another process owns a conversation, but live steering requires connection to its owning
server. The bridge preserves a provider refusal to resume or write; it never starts a substitute conversation.

A provider with a native cross-process input queue can configure `external_queue` with a `command` and an `args` array
containing separate `{id}` and `{text}` arguments. It is used only when history shows an active turn that this connection
does not own. The reply is reported as queued, and the bridge does not resume that conversation or change its owner.
If persisted history is updated only after completion, `owner_dir` can point to the provider's native writer-registration
directory. A live PID in `<conversation-id>.owner.json` then selects the native queue; the queue command remains
responsible for validating ownership and delivery. An idle saved conversation without a live owner uses normal resume.
An owned turn still uses `turn/steer`; a failed steer never falls back to the queue. The queued input stays subject to
the original provider's scheduling and permissions.

The bridge follows session pagination and reads every turn using `thread/turns/list` with `itemsView: "full"`. An older
server that returns complete history from `thread/read` can set `paged_history: false`. Configure `max_pages` to bound
pagination; reaching the bound raises an error instead of pretending history is complete.

Sending to an active turn uses its observed turn ID with `turn/steer`. A failure never falls back to `turn/start`.
Permission and tool-input requests are forwarded to Persona. Unknown request types are refused. Existing provider
settings remain authoritative; `start` and `turn` objects are optional provider-specific settings for new requests.

## HTTP sessions

Routes and field mappings are explicit. This example describes a hypothetical API; replace them with your provider's
documented session API. An OpenAI-compatible model endpoint alone cannot list or continue a desktop client's sessions.

```json
{
  "profiles": [{
    "id": "api-provider",
    "name": "My chat service",
    "type": "http",
    "base_url": "https://provider.example",
    "auth": {"env": "CHAT_PROVIDER_TOKEN", "prefix": "Bearer "},
    "routes": {
      "list": {
        "path": "/sessions", "query": {"limit": "{limit}", "cursor": "{cursor}"},
        "result": "sessions", "cursor_field": "next_cursor", "has_more_field": "has_more", "limit": 100
      },
      "read": {
        "path": "/sessions/{id}", "session_result": "session", "messages_result": "messages"
      },
      "create": {"path": "/sessions", "method": "POST", "body": {}, "result": "session"},
      "send": {
        "path": "/sessions/{id}/messages", "method": "POST",
        "body": {"content": "{text}", "client_message_id": "{client_msg_id}"}
      }
    },
    "session": {"id": "id", "title": "title", "can_send": "can_resume"},
    "message": {"id": "message_id", "role": "role", "text": "content", "ts": "created_at"}
  }]
}
```

`auth.header` changes the header name. Instead of `env`, `auth` can contain `file` and `field` to read a current credential
from a local JSON file. Credentials are resolved for each request and never copied into the configuration or logs.
Only HTTPS or loopback HTTP is accepted. Redirects are refused, and every route must stay on the configured origin.

A placeholder occupying a whole JSON value keeps its type and original bytes. Placeholders inside a path are URL
encoded. Optional `rename` and `interrupt` routes use `{id}` and `{title}`. A `send.queued_field` identifies a queued
acknowledgement. `session.statuses` maps provider status values to `working`, `blocked`, `done`, `idle` or `offline`.
If the field named by `session.can_send` is false, the bridge refuses continuation.

An optional `context` GET route resolves account-specific IDs before an operation; `result` names the object in its
response. The object is available in templates as `{context.field}`. An array of context routes is evaluated in order,
so a later route can use an ID resolved by an earlier one. Optional `context_values` fields use the same `env` or
`file` / `field` references as credentials. A field with `as: "integer"` preserves an int64 value as a JSON number,
including values larger than JavaScript's safe integer range.

For APIs that provide metadata only in their session list, set `read.meta_from_list: true`; the read route then supplies
message pages with `result`, `cursor_field` and `has_more_field`. A separate `read.messages` route provides paginated
messages when metadata and content have different endpoints. `order: "desc"` restores their chronological order.
`verify_message_field` rejects messages whose provider conversation field differs from the requested ID. A list API
whose continuation is its last row's ID can use `cursor_from_last` with `has_more_field`. If creation also submits the
first prompt, set `create.first_message_sent: true` to prevent a duplicate first message; `create.session` can map
that endpoint's response independently of the list response.

The read endpoint must provide complete messages with stable IDs; the bridge rejects missing IDs. This transport
handles text and OpenAI-style tool-call messages. Provider-specific event streams, media and permission forms need a
dedicated adapter. It refreshes watched conversations by polling; it does not claim native token streaming.

## Desktop chat page

A Chromium desktop client can be connected through a loopback debugging endpoint when its vendor permits that mode.
Enable it using the client's documented startup option, then configure its conversation page and stable selectors.
Use a dedicated desktop window for the bridge: viewing a conversation selects it in that window.

```json
{
  "profiles": [{
    "id": "desktop-provider",
    "name": "My desktop chat",
    "type": "browser",
    "endpoint": "http://127.0.0.1:9222",
    "target_url": "https://provider.example/chat",
    "selectors": {
      "session": "[data-conversation-id]", "session_id": "data-conversation-id",
      "active_attribute": "data-conversation-active",
      "message": "[data-message-id]", "message_id": "data-message-id",
      "user": "[data-role=user]", "text": ".message-text",
      "input": "textarea", "send": "button[data-action=send]", "new": "button[data-action=new]",
      "stop": "button[data-action=stop]",
      "session_scroll": ".conversation-list", "message_scroll": ".messages"
    }
  }]
}
```

The bridge keeps that debugging page active to avoid background timer throttling. Set `keep_awake: false` to disable this behavior. Stopping the bridge clears focus emulation.

Exactly one page must match `target_url`. The bridge accepts only loopback endpoints. It uses that page's existing login
and does not extract browser cookies. Stable conversation and message IDs preserve the original thread. The desktop
must expose an active conversation attribute, or a `selectors.url_id` regular expression with its ID in group one.
An optional `new_url` on the same provider origin navigates directly to its empty conversation page. A
`selectors.new_path` regular expression verifies that page before typing. A new-conversation button that opens another
window does not authorize sending into the original window: the bridge refuses to send until the page's conversation
identity changes.

The bridge scrolls configured list containers to collect loaded history, preserves scroll position, and refuses to
switch or overwrite an unsent desktop draft. A send is acknowledged only after the matching new user message appears.
Desktop selectors can change with a client update; a mismatch raises an error. The desktop transport supports text,
new conversations and optional interruption. It does not expose attachment upload or desktop permission dialogs.
Background polling follows the currently selected desktop conversation without switching windows. Switching from
Persona is an explicit view or send action; polling preserves the complete previously loaded history when the desktop
only renders part of it.

## Delivery and recovery

Messages keep their provider conversation IDs. Persona's `client_msg_id` is recorded before a write in a private
delivery receipt file under the configuration directory. A reconnect or companion restart cannot repeat a confirmed
send or new-conversation request. Receipts contain input fingerprints and provider IDs, without conversation text.

If the connection ends after submission and before acknowledgement, delivery is marked unknown and cannot be retried
automatically. Inspect the original provider conversation before sending a new message. An empty or corrupt receipt
file must be repaired before writes; silently discarding it would risk duplicate delivery.

Persona's runtime session ID is a stable `sb-<profile>-<hash>` alias. Provider IDs stay separate and reach the original
service unchanged. This supports provider IDs with punctuation and meets the node's runtime ID rules. Assistant IDs
use `sb-<profile>-assistant-<uuid>`. Earlier Assistant metadata is migrated while preserving its native conversation
and delivery receipts.

## Native Assistant conversations

An app-server profile can enable a dedicated Persona assistant launcher with:

```json
{"assistant": {"name": "My CLI Assistant"}}
```

The launcher declares Assistant support and uses `assistant_for` to identify the ordinary Agent launcher it serves.
The assistant owns separate execution processes, conversation IDs, working directories and per-worker environments.
Persona context is supplied through the native application-context channel before the separate user input. Ordinary
Agent sessions never receive the Assistant MCP endpoint or environment.

For an app-server backend whose authoritative application-context channel has been verified, enable supervision with
`"assistant": {"supervision": true}`. TraeX supports this mode and can serve as the supervisor of Persona tasks with any
model available through its native model catalog. The launcher advertises `supervision_policy`, so the existing
supervisor picker and task manager accept it without identifying the backend by name.

The bridge keeps manager-supplied `supervision_instructions` separately for each Assistant conversation and injects
them on every native turn as `additionalContext.persona_supervision` with `kind: "application"`. User messages and
the account's native developer instructions stay separate. Stored policy is restored after a companion restart and
reapplied after context compaction. Busy conversations refuse role changes. An explicit empty policy adds an
authoritative revocation of earlier Persona supervision roles, because simply omitting or emptying an application
fragment does not retract earlier instructions from the native conversation. Closing clears the stored role; its
next turn carries that revocation. Without the opt-in, nonempty supervision instructions are refused before execution.

The model picker reads the CLI's native `model/list` catalog, including pagination and reasoning choices. Native
configuration selectors stay distinct from upstream model names. The CLI's effective configuration determines the
default model and its reasoning level. Model discovery uses a passive client and creates no Assistant worker or chat.
Selecting a model for a new conversation and changing models on an idle conversation both reach the native backend;
a running conversation refuses a model change instead of silently ignoring it.

The ordinary app-server Agent launcher also publishes its supported permission modes and can be selected as the
default executor in Settings → Model Settings → Agents. A plan-mode start applies the native read-only sandbox before
its first prompt. Native start and resume responses must acknowledge read-only execution; an external writer that
cannot acquire those controls is refused. The companion keeps private per-session permission metadata and reapplies
it after restart, without storing prompts or credentials. Corrupt metadata blocks execution instead of losing a
read-only choice. Permission and model changes wait until the conversation is idle.

Conversation defaults and task execution defaults are independent. Changing the Main conversation or Background
supervisor does not change Agents. A model profile's task tiers also keep the launchers captured when those tiers were
created; edit the active profile's tiers as well when they should use a different default executor.

Set the main conversation's provider under Settings → Models → Main conversation to the Assistant launcher. Choosing
a model in a new conversation's picker does not change the main conversation's binding. A main conversation still
bound to a signed-out CLI can keep the web onboarding gate active even when another Assistant launcher is available.

The MCP endpoint is bound to loopback, authenticated by a per-worker token, and scoped to one assistant conversation.
Native MCP transport approval is accepted only for that endpoint and its known tools; Persona still decides tool gates
and confirmations. Plan mode uses the native read-only sandbox and refuses memory writes. Shared memory helper paths
must remain below the supplied memory directory, including after resolving symlinks.

Assistant metadata and delivery receipts persist without credentials or environment snapshots. Viewing restored history
does not spawn an execution worker. The next send creates a dedicated process using the newest environment supplied by
Persona and resumes the original native conversation. Closing an assistant stops its worker and retains its history.

This feature currently requires the app-server protocol. HTTP session APIs and desktop chat pages are not declared as
Assistant backends until their original services can provide the corresponding tool, context and permission controls.

TraeX has been verified as an Assistant backend with its native app-server and MCP interface. Aime and DoubaoWork are
currently Agent conversation providers; their native Persona Assistant adapters are not implemented. Finding a native
MCP or connector API alone does not establish the Assistant contract: an adapter must also verify conversation-scoped
tool access, hidden context, permission decisions and lifecycle recovery with the original service and account.
