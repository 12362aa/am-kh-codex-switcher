# Third-Party Notices

## Exo Switch

This application can download and run the official release of **Exo Switch** from
[Exortal/exo-switch](https://github.com/Exortal/exo-switch), which is distributed under the MIT License.

Exo Switch is an independent project and is not affiliated with Am-Kh Codex Switcher.
The application downloads the official release archive and verifies its SHA-256 checksum before use.

## Abdo Proxy

The bundled local proxy engine under `engine/abdo/` is **Abdo Proxy v2.1.1** (MIT License, author: Abdelrhman — @abdelrhman0536).
It runs locally on `127.0.0.1` and uses a locally generated configuration containing only the API keys
that the user enters in this application.

## Image Guard

`image_guard.py` is part of Am-Kh Codex Switcher (MIT). It compresses oversized inline images before
forwarding requests to Abdo Proxy or Exo Switch, using ffmpeg when available or the built-in Windows
System.Drawing fallback.

## Cairo Font

The Latin subset of the Cairo font (`assets/Cairo-latin.woff2`) is distributed under the
SIL Open Font License 1.1. Cairo is an open-source typeface designed by Mohamed Gaber.
