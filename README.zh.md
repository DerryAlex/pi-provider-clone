# Provider Clones (Pi extension)

English | [中文](README.zh.md)

Adds a "second entry point for the same provider" to Pi: it reuses a built-in provider's model catalog and streaming implementation, but uses an **independent API key**, an **independent baseUrl**, and/or an **independent subscription/account login**.

Typical usage:

```text
deepseek/deepseek-flash          ← built-in, company default key
deepseek-work/deepseek-flash     ← clone, via company gateway + gateway key
deepseek-personal/deepseek-flash ← clone, personal key
anthropic/claude-sonnet-5        ← built-in Claude Pro/Max login
anthropic-personal/claude-sonnet-5 ← clone, second subscription account
```

Model ids, names, capabilities, pricing, context length, thinking levels, tool calls, and usage stats are identical to the built-in models, because they *are* the same model objects — only the `provider` field is swapped for the clone id.

## Installation

This is a plain Pi extension directory — just drop the whole directory in (`index.ts` is the entry point):

```bash
cp -r pi-ext ~/.pi/agent/extensions/provider-clones
```

Or load it temporarily:

```bash
pi -e /path/to/pi-ext
```

No `npm install` needed, and no third-party dependencies.

## Quick start

Definitions live in `<agent dir>/provider-clones.json`, by default `~/.pi/agent/provider-clones.json` (`PI_CODING_AGENT_DIR` overrides the agent directory). If the file doesn't exist, no clones are defined.

```json
{
  "version": 1,
  "clones": {
    "deepseek-work": {
      "source": "deepseek",
      "name": "DeepSeek (work)",
      "baseUrl": "https://gateway.example.com/v1",
      "apiKey": "$DEEPSEEK_WORK_KEY",
      "headers": { "X-Team": "platform" }
    },
    "deepseek-personal": {
      "source": "deepseek",
      "models": ["deepseek-flash", "!deepseek-v4-pro"]
    }
  }
}
```

Then:

```bash
DEEPSEEK_WORK_KEY=sk-... pi
# in interactive mode run /model, pick deepseek-work/... or deepseek-personal/...
```

You can also skip hand-writing the file and run the `/clone-provider` wizard (see below).

`deepseek-personal` has no `apiKey`, so it uses the credentials Pi stores separately for that provider id:

```text
/login deepseek-personal
```

## Configuration fields

| Field | Required | Description |
|---|---|---|
| `source` | ✅ | Provider id being cloned (a built-in provider or a provider from `models.json`). |
| `name` | | Display name in `/model`; defaults to `<source name> (<clone id>)`. |
| `baseUrl` | | Overrides the endpoint. Written to both the provider and every cloned model, so all requests go through it. |
| `auth` | | Which login methods the clone exposes: `auto` (default) mirrors the source (API key and/or OAuth; setting `apiKey` here always enables API-key auth), `apiKey` hides subscription sign-in, `oauth` offers only subscription sign-in. |
| `apiKey` | | API key reference: `$ENV`, `${ENV}`, `!command`, or a literal value. Falls back to the key saved via `/login` when it can't be resolved. Cannot be combined with `auth: "oauth"`. |
| `headers` | | Extra request headers; values support the same `$ENV` / `!command` syntax. A header with the same name replaces the source model's own header. |
| `models` | | Model filter. A plain id is an allowlist entry; `!id` excludes. Omit to expose all models of the source provider. |
| `inheritSourceKey` | | Defaults to `false`. When `true`, if the clone can't resolve its own key it reuses the source provider's credentials (only for "I just want a different baseUrl" cases). |

The key name (the key under `clones`) is the new provider id; it must match `^[a-z0-9][a-z0-9._-]*$` and must not collide with a built-in provider. The file is parsed in strict mode: misspelled fields and unknown top-level fields raise errors instead of being silently ignored. Writes use a temp file + `rename` for atomic replacement, with permissions `0600`.

See also `provider-clones.example.json`.

## Commands

| Command | Purpose |
|---|---|
| `/clone-provider` | Wizard: pick source provider → new id → display name → baseUrl → auth method → write config and register immediately. |
| `/clone-provider list` | List clones, source, endpoint, auth methods, configured state, and exposed models. |
| `/clone-provider reload` | Re-read the config file: register additions, rebuild changes, unregister deletions. Use this after editing the file by hand instead of `/reload`. |
| `/clone-provider delete [id]` | Delete a clone definition and unregister the provider (shows a picker when no id is given). |

The wizard offers these auth methods (subscription sign-in first when the source supports it):

1. **Subscription/account sign-in later** — writes `auth: "oauth"`; run `/login <id>` to open the source provider's real sign-in flow. The credential is stored under the clone id, so it can be a different account than the built-in provider;
2. **Use `/login <id>` later for an API key** (recommended for key-based clones) — the secret goes into `auth.json`, not into this extension's config file;
3. **Environment variable / `!command` reference** — only the reference is stored in the config file;
4. **Literal key** — written in plaintext into `provider-clones.json` (permissions 0600, but the first options are still preferred).

For an OAuth-only source such as `openai-codex`, the wizard only offers the subscription method, because the source has no usable API-key login.

## Authentication

A clone exposes the auth methods its source supports, unless `auth` narrows them:

- **Subscription/account (OAuth)**: `/login <id>` runs the source provider's sign-in flow (browser callback, device code, import, etc.) and stores the resulting credential under the **clone's** provider id. That makes a second Claude/ChatGPT/Copilot account possible without touching the built-in provider's login. Refresh and request auth are still produced by the source provider's implementation; only the credential scope and display name differ.
- **API key**: a static key with the clone's own credential scope. Resolution order:

1. `apiKey` from the config (when it resolves);
2. credentials Pi stores for this clone id (`/login <id>`);
3. when `inheritSourceKey: true`, the source provider's own credentials.

The source provider's provider-scoped environment values (e.g. region, account id) and headers are inherited, but its API key is not inherited by default — otherwise "independent key" would be meaningless.

A stored credential owns the provider, as it does for built-in providers: if a clone has an OAuth credential, that credential is used even when an API key is also configured. Use `/logout <id>` to clear it and fall back.

If `apiKey` fails to resolve (e.g. the environment variable isn't set), it falls back to the `/login` credentials; if neither is available, the provider shows as unconfigured and `/model` won't list its models.

`inheritSourceKey` only reuses the source's **API key**; it never copies the source's OAuth credential. Sign in to the clone separately for a second subscription account.

## How it works

- At startup the extension uses `ModelRuntime.create()` (in-memory credential/models store, networking disabled) to obtain a pristine copy of Pi's built-in provider: model list, API implementation, request transforms, `filterModels`, etc.
- For each clone it builds a complete `Provider` object:
  - `getModels()` / `getAllModels()`: copy the source models, swap `provider` and `baseUrl`, filter by `models`; fetched fresh from the source provider on every call, so the catalog never goes stale.
  - `stream` / `streamSimple` / `fetchDeferred`: rewrite the model and session context back to the source provider id, call the source implementation, then use a bridge to rewrite the `provider` in events back to the clone id so sessions, UI, and usage records stay consistent.
  - `auth`: the source's OAuth flow with the clone's credential scope, plus a custom static-key authenticator (both supporting `/login`), narrowed by `auth`. Provider-scoped headers and a `baseUrl` override are applied to OAuth request auth too.
  - `generateImages` / `classify` / `filterModels` etc.: passed through when present.
- It calls `pi.registerProvider(clone)` to register, so `--list-models`, `/model`, `/login`, and session restore all see it directly.
- On session reload (`/reload`, `/new`, `/resume`, `/fork`) it unregisters its own registrations to avoid old-runtime providers shadowing new-runtime ones; on `quit` it does nothing extra.

## Notes

- **It clones providers built into the current Pi** (plus providers defined in `models.json`); providers registered by extensions are not cloneable sources.
- **Subscription providers clone their sign-in too**: `/login <clone>` runs the same OAuth flow as the source and stores the credential under the clone id, enabling a second account. `openai-codex` has no API-key auth, so clones of it expose only subscription sign-in (no startup warning).
- **Model-level headers take precedence over this extension's `headers`**: Pi assembles requests in the order `auth.headers` < `model.headers`. To make the override effective, cloning removes same-named headers from the model.
- After changing `apiKey` / `baseUrl` / `auth` / `headers` you need `/clone-provider reload`; likewise for the `models` list (definitions are built at registration time).
- Deleting a clone doesn't delete credentials Pi already stored; use `/logout <id>`.
- Whether a key is usable after first registration is decided by `check()`: `$ENV` references check that the variable exists, `!command` is treated as configured (the command isn't executed for this), and literal values count as configured.

## Troubleshooting

| Symptom | Action |
|---|---|
| `Invalid provider clones file ...` warning at startup | The config file's JSON or fields are wrong; fix as prompted, then `/clone-provider reload`. |
| `Cannot register provider clone ... source provider ... is not available` | `source` is wrong, or that provider isn't in the current Pi version's built-in catalog / `models.json`. |
| Clone doesn't appear in `/model` | Credentials unresolved: check `$ENV`, the `[login required]` marker in `/clone-provider list`, or run `/login <id>` (use the subscription option for OAuth clones). |
| `Cannot clone provider ... with auth "oauth"` | The source provider has no OAuth login; remove `"auth": "oauth"` or choose a different source. |
| `no model matches the configured "models" selection` | An id in the `models` allowlist doesn't exist on that provider; confirm ids with `/clone-provider list` or `/model` first. |
| Request 404 / protocol error | `baseUrl` must be a protocol-compatible endpoint (clones reuse the source provider's API implementation and path joining). |
