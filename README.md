# Am-Kh Codex Switcher (v2.0.0)

**A polished Windows desktop switcher for Codex providers — supports Codex Desktop and Codex Terminal (CLI), with two proxy engines (Abdo Proxy and Exo Switch), 8 built-in providers, per-provider model settings, and unlimited Custom Providers.**

> Community Edition — no API keys, personal settings, or private data are included. Everything you enter is stored locally on your machine only.

---

## What's New in v2.0.0

- **New Crimson Core UI:** a completely redesigned black-and-red animated interface (live route hero, provider matrix, Engine Bay, Codex Target panel, telemetry, toasts, and modal dialogs) with English LTR layout and the Cairo font.
- **Two new built-in providers:**
  - **AgentRouter** — `https://agentrouter.org/v1` — default model `gpt-6.3-astra`, with ready-made presets `deepseek-v4.1-flash`, `gemini-4-carbon`, `gemini-4-neon`, and `gpt-6.3-astra`. The required headers (`User-Agent: codex_cli_rs/0.180.0` and `originator: codex_cli_rs`) are sent automatically for AgentRouter only, through both Abdo Proxy and Exo Switch.
  - **APIKeyCasa** — `https://apikey.casa/v1` — default model `gpt-6.3-astra`.
  - Both include a password-style API key field in the **API Keys** modal, like every other built-in provider.
- **Per-provider model settings:** a gear button on every provider card (before switching) opens the model settings dialog:
  - **Base URL is fixed and read-only** — it can never be edited.
  - **Model ID is editable**, with a reset-to-default button (`gpt-6.3-astra`).
  - Add any custom model ID to the saved list for that provider.
  - AgentRouter shows its four presets as quick-pick chips.
  - The chosen model is saved in `model-settings.json` and applied to Codex `config.toml`, Abdo Proxy and Exo Switch (config files and live runtime), and all existing Codex chats when saved for the active provider.
- **Accurate status and sync states:** clear states (`proxy`, `direct`, `direct_unknown`, `proxy_stopped`, `mode_mismatch`, `base_mismatch`, `env_mismatch`, `failover`) with no false warnings; a provider is shown as active only after a verified proxy connection or a recognized direct connection.
- **Switch confirmation dialog** listing the exact steps and target proxy before switching, plus a one-click **Re-apply** action on the active card.
- **Refreshed modal dialogs:** Model Settings (gear), Provider API Keys, Wire Codex, Custom Provider, and Confirm Switch.

## Features

- **8 built-in providers:** 12ZX, Xingchi, OmniAI, ChatFlowsAI, TurboRouter, Keyruo, **AgentRouter**, and **APIKeyCasa** — plus as many Custom Providers as you need.
- **Custom Providers:** the **Custom Provider** add card always stays at the bottom. Clicking it opens a form (name, Base URL, API key, model); saving adds a new provider card before the add card. Click a saved custom card to switch, or use its key button to edit/delete it. A custom provider that is currently active cannot be deleted.
- **Updated engines:** Abdo Proxy **3.2.0** (bundled) and Exo Switch **2.0.4** (downloaded automatically with SHA-256 verification).
- **Two proxy engines:** Abdo Proxy (Node.js) and Exo Switch (Rust). **Only one proxy runs at a time** — switching stops the other completely.
- **No failover:** the tool enforces `auto_failover=false`, `failover_queue=[]`, and an empty `fallback_model` on every Exo Switch provider, and verifies these settings on every switch.
- **Image Guard (built-in local API gateway):** runs on `127.0.0.1:8790` and automatically compresses inline images larger than the upstream limit (1 MB) before they reach Abdo Proxy or Exo Switch, so "model rejects images larger than 1048576 bytes" errors do not break your session. Both proxies are protected through the guard.
- **Chat sync:** switching provider or saving a new model updates **all existing Codex chats/threads** to the new provider and model, so old chats never keep calling the previous provider.
- **Two Codex targets:** choose **Codex Desktop** or **Codex Terminal (CLI)** — both share the same `config.toml` and provider/proxy selection, and the selected target is launched automatically.
- **Wire Codex:** detects installed Codex Desktop and Codex CLI, writes `config.toml`, and prepares the local `OPENAI_API_KEY`.
- **Key management:** the **API Keys** modal manages API keys for all built-in providers — stored locally only, with show/hide toggles.
- **Proxy dashboard windows:** when switching to a proxy, its dashboard window opens if missing, or the existing window is focused/reused.
- **Automatic backups** of `config.toml` and proxy settings before each switch.
- **Modern English UI** with the Cairo font, live progress steps, smooth animations, and no flicker.

## Requirements

- Windows 10/11 (x64)
- **Python 3.11+** (`pythonw.exe` is used to run the app) — [Download Python](https://www.python.org/downloads/)
- **Microsoft Edge** (pre-installed on Windows) or Chrome
- **Node.js LTS** (optional — required only for the **Abdo Proxy** engine; **Exo Switch** does not need Node.js) — [Download Node.js](https://nodejs.org/)
- Internet access to download Exo Switch the first time (if not installed) and to reach your providers

> **Exo Switch** (v2.0.4) is downloaded automatically from its official GitHub release with SHA-256 verification and installed to `%LOCALAPPDATA%\ExoSwitch`.

## Quick Start

1. Download this repository (Download ZIP) or clone it.
2. Open the folder and run **`Install.bat`**.
   - It creates an **Am-Kh Codex Switcher** shortcut on your Desktop and launches the app.
3. Click **API Keys** in the top bar and add your API keys for the built-in providers you use (including AgentRouter and APIKeyCasa). To add your own provider, click the **Custom Provider** card at the bottom of the list and fill in the form.
4. Optionally click the **gear** icon on any provider card to choose or add a model ID. The Base URL is fixed; the model is saved per provider.
5. Click **Wire Codex** to detect Codex Desktop / Codex CLI on your machine and wire the configuration.
6. Choose a **Proxy Engine** (Abdo Proxy or Exo Switch), a **Codex Target** (Desktop or Terminal), then click the provider you want and confirm the switch.

## How It Works

1. **API Keys / Custom Providers:**
   - Enter your own API key for each built-in provider in the **API Keys** modal, or click the key button on a built-in card to jump straight to that provider's row.
   - Click the **Custom Provider** add card to open the form: name, Base URL (e.g. `https://api.example.com/v1`), API key, and model (default `gpt-6.3-astra`).
   - Saving adds a new provider card before the add card; the add card stays at the bottom so you can add more custom providers at any time. Click a saved custom card to open the switch confirmation, or use its key button to edit or delete it.
2. **Model Settings:**
   - Click the gear icon on any provider card to open **Model Settings**.
   - The Base URL is displayed read-only. Edit the Model ID, pick a preset (AgentRouter), or add a custom model ID to the saved list, then click **Save Model**.
   - Saving persists the choice in `model-settings.json`, updates Abdo Proxy and Exo Switch configuration (and their live runtime when running), and — if this provider is active in Codex — updates `config.toml` and syncs all existing chats to the new model.
3. **Proxy Engine:**
   - **Abdo Proxy** on `127.0.0.1:8787` (requires Node.js).
   - **Exo Switch** on `127.0.0.1:8791` (Rust — downloaded automatically on first use).
   - Selecting one stops the other first, starts/configures the selected engine, and opens or focuses its dashboard window.
4. **Codex Target:**
   - **Codex Desktop:** closes the official desktop app if running and relaunches it with the new configuration.
   - **Codex Terminal (CLI):** opens a new terminal window running `codex` with the same `config.toml`.
5. **Provider Selection:** updates `config.toml`, updates all existing Codex threads/chats to the selected provider and model, sets the proxy mode to the selected provider, launches the selected Codex target, and verifies sync.
6. **Image Guard gateway:** Codex connects to `127.0.0.1:8790`, which forwards to the active proxy (Abdo or Exo) after compressing any oversized inline image.

## Sync States

| State | Meaning |
|---|---|
| `proxy` | Codex is wired to a running proxy (Abdo or Exo) with the matching mode, Base URL, and `env_key` — synced. |
| `direct` | Codex connects directly to a recognized built-in provider Base URL — valid; the provider is shown as active via direct connection. |
| `direct_unknown` | Codex connects directly to an unmanaged or unknown provider — informational only, no warning. |
| `proxy_stopped` | Codex is configured for a proxy route but that engine is not running. |
| `mode_mismatch` | The running proxy mode does not match the provider selected in Codex. |
| `base_mismatch` | The proxy route or Base URL does not match the expected endpoint for the selected provider. |
| `env_mismatch` | `env_key` in `config.toml` is not `OPENAI_API_KEY`. |
| `failover` | Exo Switch failover settings are enabled or its failover queue is non-empty. |

## Where Data Is Stored

| Data | Path |
|---|---|
| App settings and API keys | `%USERPROFILE%\.amkh-switcher\providers.json` |
| Model settings | `%USERPROFILE%\.amkh-switcher\model-settings.json` |
| Automatic backups | `%USERPROFILE%\.amkh-switcher\backups\` |
| Last switch state | `%USERPROFILE%\.amkh-switcher\state.json` |
| Abdo Proxy config (generated locally) | `%USERPROFILE%\.amkh-switcher\abdo\config.json` |
| Exo Switch config | `%USERPROFILE%\ExoProxy\proxy_config.json` |
| Codex config | `%USERPROFILE%\.codex\config.toml` |
| Exo Switch binary | `%LOCALAPPDATA%\ExoSwitch\exo-switch.exe` |

- **No API keys or personal data are included in this repository** — `.gitignore` excludes state files, provider keys, backups, and browser profiles.
- Keys stay on your machine and are only sent to the provider you select.

## Wire Codex

The **Wire Codex** button:
- Detects **Codex Desktop** (official Microsoft Store package `OpenAI.Codex` or local install).
- Detects **Codex CLI** (`codex.cmd` / `codex.exe` on PATH or inside the Codex package).
- Creates/updates `~/.codex/config.toml` with all providers and the current proxy URLs.
- Sets the local `OPENAI_API_KEY` environment variable to `amkh-local-key` if missing (the proxy replaces it with your real provider key).

## Security Notes

- Both proxies and the Image Guard gateway bind to `127.0.0.1` only.
- Exo Switch runs with `--headless` and its no-failover settings are enforced on every switch.
- Abdo Proxy runs from the bundled engine inside the app with a locally generated config based on your keys.
- Provider Base URLs are fixed for built-in providers and shown read-only in Model Settings.
- Model IDs are validated before saving.
- The app collects no telemetry or analytics.

## Troubleshooting

- **"Python 3.11+ was not found":** install Python from python.org, make sure `pythonw.exe` exists, then run `Install.bat` again.
- **Abdo Proxy does not start:** install Node.js LTS or use Exo Switch.
- **Exo Switch does not download:** manually download `exo-switch-v2.0.4-windows-x64.zip` from [Exortal/exo-switch releases](https://github.com/Exortal/exo-switch/releases) and extract it to `%LOCALAPPDATA%\ExoSwitch`.
- **Codex not found:** install Codex Desktop or Codex CLI first, then click Wire Codex.
- **Port conflict:** close any old Abdo Proxy or Exo Switch instance and try again.
- **AgentRouter returns errors:** make sure the AgentRouter API key is saved in the API Keys modal; the required `User-Agent` and `originator` headers are added automatically by the tool.

## Credits

- **Exo Switch** — open-source (MIT) project by [Exortal/exo-switch](https://github.com/Exortal/exo-switch). This app downloads and runs the official release as an advanced proxy engine.
- **Abdo Proxy v3.2.0** — bundled local proxy engine (MIT, credit: @abdelrhman0536).
- **Cairo Font** — open-source font (SIL Open Font License).

## License

MIT — see [LICENSE](LICENSE). Third-party components retain their own licenses.
