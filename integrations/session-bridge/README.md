# Configurable conversation bridge

Connect an app-server CLI, a session-based HTTP API, or a desktop chat page to Persona's Agents. Provider names, routes,
commands and desktop selectors live in a local configuration, so a private provider needs no changes to Persona Core.

TraeX can also run Persona Assistant conversations through dedicated native workers. Enable `assistant` on its
app-server profile. Aime and DoubaoWork currently support Agent conversations; their native Assistant adapters are
still pending. Details and configuration are in the integration guide linked below.
The [native Assistant acceptance record](../../docs/integrations/native-assistant-acceptance.md) describes the remaining
tool ownership and permission requirements. The native fetch and stdio MCP modules are adapter infrastructure; they do
not enable Assistant support for HTTP or desktop profiles.
The native CLI supplies the model catalog and default. Bind the main conversation to the Assistant launcher in
Settings → Models; a choice for a new conversation applies only to that conversation.
Enable `assistant.supervision` on a verified app-server profile to let its Assistant supervise tasks. TraeX has been
verified with separate application instructions, policy updates and revocation across native context compaction.

```sh
node integrations/session-bridge/companion.mjs --config <configuration.json> --check
node integrations/session-bridge/companion.mjs --config <configuration.json>
```

Node 22.19+, no dependencies. The companion connects to the local node's `runtime.sock`; `--socket <path>` selects another
node. `--profile <id>` selects one provider. Start the companion under the same account as Persona Link.

Configuration and limitations: [Conversation bridge](../../docs/integrations/session-bridge.md).
Tests: `npm test`. A real browser check uses `PERSONA_BRIDGE_CHROME=<Chromium binary> node e2e/browser.mjs` with an isolated
browser profile and synthetic conversations.
`PERSONAD=<personad binary> node e2e/node.mjs` checks real node session validation, Assistant creation, hidden context
and scoped MCP calls with synthetic providers in an isolated Persona home.
