# Models & Semantic Roles

Symphony v2 configures models by semantic role under `models:` in `symphony.config.yaml`:

| Role | Default preference | Provider | Catalog status (checked locally) |
|---|---|---|---|
| `workhorse` | DeepInfra DeepSeek v4.1 Flash 1214 High | `opencode` (`deepinfra`) | **Confirmed**: `deepseek-ai/DeepSeek-V4.1-Flash-1214` variant `high` (plus `flex-high`) via `opencode api GET /api/model` |
| `advisor` | Antigravity Neon High | `antigravity` (`agy`) | **Confirmed**: `gemini-4-neon-high` via `agy models` |
| `author`, `art`, `escalation` | Codex Astra 6.3 High | `codex` | **Unconfirmed**: local Codex catalog currently exposes `gpt-6-astra` (no `gpt-6.3-astra`); validate via `symphony doctor` |
| `utility` | watch & timeoutCheck | alias of `workhorse` | Inherits verified `workhorse` unless overridden (`utility: { role: workhorse }`) |

## Catalog validation policy

- `symphony doctor` and daemon startup validate every active role's `(provider, model, variant)`
  against the provider's live catalog where exposed:
  - OpenCode: `opencode api GET /api/model`
  - Antigravity: `agy models`
  - Codex: catalog/list probe (`codex models list --json`, `codex models`, …)
- An unconfirmed slug fails preflight loudly with exit code `4` and the closest available entries
  (for example: *model `gpt-6.3-astra` not found in codex catalog; available Astra models: `gpt-6-astra`*).
- Symphony **never silently downgrades or substitutes** another model.
- A configured variant must be advertised by the model when the catalog exposes variants.

## Provider transports (`providers:`)

`providers:` is strictly CLI transport configuration (`bin`, `extraArgs`). Model choices live only in
`models:`. Default binaries: `opencode`, `codex`, `agy`, `claude`, `agent` (Cursor), `gemini`.

## Override precedence

1. CLI flags (`--role`, `--provider`, `--model`, `--model-provider`, `--variant`)
2. Environment (`SYMPHONY_ROLE`, `SYMPHONY_PROVIDER`, `SYMPHONY_MODEL`,
   `SYMPHONY_MODEL_PROVIDER`, `SYMPHONY_VARIANT`)
3. Human task front matter (`role:`, `provider:`, `model:`, `modelProvider:`, `variant:`)
4. Ralph/Advisor assigned role (cannot override a human-authored task override)
5. `models.workhorse`

## Read-only auxiliary providers

Auxiliary sessions (`ralph_start`, `ralph_end`, `author_review`, `advisor_pre`, `advisor_post`,
`timeout_check`, `watch`, `symphony advise`) are fail-closed read-only. Configure `author`/`advisor`
and the Ralph manager/timeoutCheck/watch roles on providers with enforceable read-only permissions
(Codex, OpenCode, Claude, Antigravity) or an evidence-only tool-disabled mode. Providers without an
enforceable read-only mode fail preflight with exit code `4`.
