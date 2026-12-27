# Am-Kh Codex Switcher

**A polished Windows desktop switcher for Codex providers — supports Codex Desktop and Codex Terminal (CLI), with two proxy engines (Abdo Proxy and Exo Switch) and unlimited Custom Providers.**

> Community Edition — no API keys, personal settings, or private data are included. Everything you enter is stored locally on your machine only.

---

## Features

- **6 built-in providers + unlimited Custom Providers:** 12ZX, Xingchi, OmniAI, ChatFlowsAI, TurboRouter, **Keyruo** (`https://api.keyruo.com/v1`), plus as many custom providers as you need. Clicking the **Custom Provider** card opens a data-entry form (name, Base URL, API key, model); saving adds a **new provider card** while the **add card stays at the bottom** so you can add more. Click a saved custom card to switch, or use its key button to edit/delete it.
- **Unified new UI:** a brand-new Atelier / Paper & Ink design shared with the personal edition, with English LTR in the community build.
- **Updated engines:** Abdo Proxy **3.2.0** (bundled) and Exo Switch **2.0.4** (downloaded automatically with SHA-256 verification).
- **Two proxy engines:** Abdo Proxy (Node.js) and Exo Switch (Rust). **Only one proxy runs at a time** — switching stops the other completely.
- **No failover:** the tool enforces `auto_failover=false`, `failover_queue=[]`, and empty `fallback_model` on every Exo Switch provider, and verifies these settings on every switch.
- **Image Guard (built-in local API gateway):** runs on `127.0.0.1:8790` and automatically compresses inline images larger than the upstream limit (1 MB) before they reach Abdo Proxy or Exo Switch, so "model rejects images larger than 1048576 bytes" errors do not break your session. Both proxies are protected through the guard.
- **Chat sync:** switching provider updates **all existing Codex chats/threads** to the new provider and model, so old chats never keep calling the previous provider.
- **Two Codex targets:** choose **Codex Desktop** or **Codex Terminal (CLI)** — both share the same `config.toml` and provider/proxy selection, and the selected target is launched automatically.
- **Wire Codex:** detects installed Codex Desktop and Codex CLI, writes `config.toml`, and prepares the local `OPENAI_API_KEY`.
- **Key management:** a settings modal for built-in provider API keys — stored locally only.
- **Proxy dashboard windows:** when switching to a proxy, its dashboard window opens if missing, or the existing window is focused/reused.
- **Automatic backups** of `config.toml` and Exo Switch settings before each switch.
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
3. Click **API Keys** in the top bar and add API keys for the built-in providers you use. To add your own provider, click the **Custom Provider** card at the bottom of the list and fill in the form.
4. Click **Wire Codex** to detect Codex Desktop / Codex CLI on your machine and wire the configuration.
5. Choose a **Proxy Engine** (Abdo Proxy or Exo Switch), a **Codex Target** (Desktop or Terminal), then click the provider you want.

## How It Works

1. **API Keys / Custom Providers:**
   - Enter your own API key for each of the six built-in providers.
   - Click the **Custom Provider** add card to open the form: name, Base URL (e.g. `https://api.example.com/v1`), API key, and model (default `gpt-6.3-astra`).
   - Saving adds a new provider card before the add card; the add card stays at the bottom so you can add more custom providers at any time. Click a saved custom card to open the switch confirmation, or use its key button to edit or delete it.
2. **Proxy Engine:**
   - **Abdo Proxy** on `127.0.0.1:8787` (requires Node.js).
   - **Exo Switch** on `127.0.0.1:8791` (Rust — downloaded automatically on first use).
   - Selecting one stops the other first, starts/configures the selected engine, and opens or focuses its dashboard window.
3. **Codex Target:**
   - **Codex Desktop:** closes the official desktop app if running and relaunches it with the new configuration.
   - **Codex Terminal (CLI):** opens a new terminal window running `codex` with the same `config.toml`.
4. **Provider Selection:** updates `config.toml`, updates all existing Codex threads/chats to the selected provider and model, sets the proxy mode to the selected provider, launches the selected Codex target, and verifies sync.
5. **Image Guard gateway:** Codex connects to `127.0.0.1:8790`, which forwards to the active proxy (Abdo or Exo) after compressing any oversized inline image.

## Where Data Is Stored

| Data | Path |
|---|---|
| App settings and API keys | `%USERPROFILE%\.amkh-switcher\providers.json` |
| Automatic backups | `%USERPROFILE%\.amkh-switcher\backups\` |
| Last switch state | `%USERPROFILE%\.amkh-switcher\state.json` |
| Abdo Proxy config (generated locally) | `%USERPROFILE%\.amkh-switcher\abdo\config.json` |
| Exo Switch config | `%USERPROFILE%\ExoProxy\proxy_config.json` |
| Codex config | `%USERPROFILE%\.codex\config.toml` |
| Exo Switch binary | `%LOCALAPPDATA%\ExoSwitch\exo-switch.exe` |

- **No API keys or personal data are uploaded to GitHub** — `.gitignore` excludes state files and browser profiles.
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
- The app collects no telemetry or analytics.

## Troubleshooting

- **"Python 3.11+ was not found":** install Python from python.org, make sure `pythonw.exe` exists, then run `Install.bat` again.
- **Abdo Proxy does not start:** install Node.js LTS or use Exo Switch.
- **Exo Switch does not download:** manually download `exo-switch-v2.0.4-windows-x64.zip` from [Exortal/exo-switch releases](https://github.com/Exortal/exo-switch/releases) and extract it to `%LOCALAPPDATA%\ExoSwitch`.
- **Codex not found:** install Codex Desktop or Codex CLI first, then click Wire Codex.
- **Port conflict:** close any old Abdo Proxy or Exo Switch instance and try again.

## Credits

- **Exo Switch** — open-source (MIT) project by [Exortal/exo-switch](https://github.com/Exortal/exo-switch). This app downloads and runs the official release as an advanced proxy engine.
- **Abdo Proxy v3.2.0** — bundled local proxy engine (MIT, credit: @abdelrhman0536).
- **Cairo Font** — open-source font (SIL Open Font License).

## License

MIT — see [LICENSE](LICENSE). Third-party components retain their own licenses.
