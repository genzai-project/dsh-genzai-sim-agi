<p align="center">
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi"><img src="docs/img/genzai-wordmark.png" width="360" alt="GENZAI · Star-spout Whale"></a>
</p>

<p align="center"><strong>A single-owner sim-agi simulation: a DSH plugin that remembers, forgets, keeps a daily rhythm, and lives on your desktop.</strong></p>

<p align="center">
  It gives a model a character identity, a memory that lets go, and a daily rhythm.<br>
  QQ, WeChat, Bilibili, work, painting and games all run through the same character — plus a desktop pet and a second window on your phone.
</p>

<p align="center">
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi/actions/workflows/public-ci.yml"><img src="https://github.com/genzai-project/dsh-genzai-sim-agi/actions/workflows/public-ci.yml/badge.svg" alt="public-ci"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0"></a>
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi/releases/latest"><img src="https://img.shields.io/github/v/release/genzai-project/dsh-genzai-sim-agi?label=release" alt="release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4.svg" alt="Windows 10/11">
</p>

<p align="center">
  <a href="https://github.com/genzai-project/dsh-genzai-sim-agi/releases/latest"><b>Download 2.0.1</b></a>
  &nbsp;·&nbsp;
  <a href="docs/INSTALL.md"><b>Install guide</b></a>
  &nbsp;·&nbsp;
  <a href="docs/COMMUNITY.md"><b>Community</b></a>
</p>

> **Public beta · AI disclosure**: 2.0 is GENZAI's **first public release**. It is developed with heavy AI assistance and **has not been tested exhaustively**; bugs are expected. Green automation means those checks passed, not that every scenario was verified. Multiple characters, group chat and character-to-character chat land in 2.1+.
>
> **2.1.0 is a local release and has not been published to GitHub Releases; the download link above still points to the public 2.0.1.**
>
> **External capabilities are bring-your-own.** The project does not bundle models, platform runtimes, accounts, voice packs or skills. DSH, Node.js, SnowLuma (QQ), the WeChat client, Electron, ffmpeg, models/TTS, ComfyUI and Bilibili accounts are prepared and connected by you; see [acknowledgements](docs/ACKNOWLEDGEMENTS.md).

<p align="center">
  <img src="docs/img/inner.png" width="720" alt="GENZAI inner life: plans, emotions, feelings and thoughts, with the desktop pet">
</p>
<p align="center"><sub>DSH sidebar → GENZAI: plans, emotions, feelings, thoughts and the desktop pet on one page.</sub></p>

---

## What it is

| | |
| --- | --- |
| Package | `dsh-genzai-sim-agi` |
| Version | `2.1.0` |
| Target DSH | `0.3.0-rc.2` or newer (developed on `0.3.0-rc.4`) |
| Platform | Windows 10/11 |
| License | **Apache-2.0** for the parts this project may license (see [LICENSE](LICENSE) and [NOTICE](NOTICE)) |

GENZAI runs on your own machine in two parts:

- **DSH plugin**: sidebar console, character card, memory, platform pages, pet page, phone entry, updates and about.
- **Bridge process**: QQ send/receive, session mapping, SnowLuma connection, send gates, quotas and audit.

The role runtime decides when the character wakes, sleeps or reaches out; the six subsystems are its outlets, not six separate personas.

Six subsystems share one character card, one memory and one main loop:

| Subsystem | What it does for the character | What you provide |
| --- | --- | --- |
| Main loop | Decides when to wake, what to do, whether to reach out | DSH and a working model |
| QQ | Acts as a group member: reads, decides, replies, quotes, closes or dives | SnowLuma + a spare QQ account |
| WeChat | Talks through the character's own alt account, isolated per conversation (off by default) | Windows WeChat `4.2.0.53` + a Python 3.12 venv |
| Bilibili | Watches, rates, comments and posts on a schedule | A Bilibili account (QR login) |
| Work | Takes tasks, splits steps, works inside allowed folders | A work folder and permissions |
| Painting | Produces images/video/music when the main loop dispatches | ComfyUI or a local painting gateway |

The desktop pet is a separate Electron process. The phone is a **second window ("ta's room")**, not a seventh subsystem.

## Three differences that matter

**1. Memory has a lifecycle, not just a transcript.**
Four layers — transient, short-term, long-term, critical — plus a digital-life card. It forgets, compacts and recalls by context. QQ conversations, WeChat conversations and Bilibili each stay isolated; **cross-conversation recall needs the owner's approval**.

**2. One character across devices, not three bots.**
The DSH console, the desktop pet and the phone room share the same card, memory and main loop. The mood on the phone comes from the same source as the pet's.

**3. Native to DSH, local by default.**
No separate web backend: the console lives in the DSH sidebar and tools use the `home_*` namespace. Character, memory, chats, config and keys stay in local `data/`; nothing is uploaded. Updates replace program files only and never overwrite `data/`.

## Install in 30 seconds

Requirements: Windows 10/11, DSH installed and opened at least once, Node.js ≥ 22.13 (or DSH's bundled runtime).

```bat
:: 1) Download genzai-2.0.1-win-x64.zip and extract it (do not pull dist/ out on its own)
:: 2) Check first: environment only, writes nothing
dist\installer\install.bat --check

:: 3) Install
dist\installer\install.bat
```

Then **quit DSH completely and reopen it**, and click **GENZAI** in the left sidebar. The first screen is the six-subsystem switchboard; everything is off by default.

- **Works when DSH lives in a custom directory**: the installer finds Node, DSH's bundled pnpm and `dsh.cmd` via `DSH_DIR` / `DSH_INSTALL_DIR`, the registry, or walking up from the install root (no system npm and `dsh.cmd` not on `PATH` are fine); if it still cannot find them, pass `DSH_DIR`, `install.mjs --dsh-dir <root>` or `install.ps1 -DshDir <root>`.
- Stuck: [install guide](docs/INSTALL.md) and [FAQ](docs/FAQ.md).
- QQ not working: make sure SnowLuma is running and ports 3000/3001 are listening; see the bridge section of the [FAQ](docs/FAQ.md).
- Not sure it is for you: read [who it is not for](docs/POSITIONING.md) and [known issues](docs/KNOWN-ISSUES.md).

## More screenshots

| Console: character state, six subsystems, process controls | Update & About: version, license, community |
| --- | --- |
| <img src="docs/img/home.png" width="520" alt="GENZAI console: character state, six subsystems, process controls and message log"> | <img src="docs/img/about.png" width="520" alt="Update & About page: v2.0.1, Apache-2.0, community and updates"> |

| Phone: chat list | Phone: me / profile |
| --- | --- |
| <img src="docs/img/mobile-chat.jpg" width="260" alt="Phone chat list: connected, two conversations"> | <img src="docs/img/mobile-me.jpg" width="260" alt="Phone 'Me' page: character, albums, connection, settings"> |

> Screenshots are from the 2.0.0 UI (2.0.1 only changes branding and copy, not page structure); phone screenshots are redacted (avatars/names masked).

## Known limitations

- **Windows desktop + DSH only.** Sandbox ACLs, SnowLuma, the batch launchers and WeChat UIA are Windows-bound.
- **WeChat automation is unofficial.** Expect rate limits, account bans, or breakage after client updates; **use a spare account and accept the risk**. Pinned to WeChat `4.2.0.53`.
- **QQ depends on SnowLuma** (third-party, not bundled); its upstream license has not been verified from the source.
- **The Android APK is now [2.0.1](https://github.com/genzai-project/dsh-genzai-sim-agi/releases/download/v2.0.1/genzai-2.0.1.apk)** (`genzai-2.0.1.apk`, 3,007,227 B / SHA-256 `4436e5b3…3586`): signed with the same key as 2.0.0, so it can be installed over it without clearing app data; phone pages follow the host's 2.0.1. It remains experimental; file an issue if it fails to install. LAN/remote addresses live on the phone — update them in the shell settings when the network changes.
- **2.0 does not run multiple characters, group chat or character-to-character chat**; that is 2.1 work.
- The desktop pet needs an Electron runtime; voice, painting and cloud TTS are not presented as available until configured.
- Full list (symptom / impact / workaround / fix plan): [KNOWN-ISSUES.md](docs/KNOWN-ISSUES.md).

## Who it is not for

- **People who want a multi-platform community bot or a support bot.** GENZAI simulates one owner's character; it is not a group-management framework. AstrBot and similar projects answer a different question — go there.
- **Teams that need accounts, tenants and a SaaS dashboard.** There is no multi-user mode, billing or admin console.
- **People who want zero configuration.** You install DSH, Node, SnowLuma, a WeChat alt account or model keys; there is no "one-click everything".
- **People who need an SLA or 24/7 professional support.** This is a personal project in public beta; no response or fix dates are promised.

## Data and privacy

- Character, memory, chats, config and keys live only in `<install dir>\data\` on your machine; `~/.dsh/surfcore` is just a junction to it.
- **Nothing is uploaded** to a GENZAI server (there is none). Traffic leaves only through the model/platform/update endpoints you configure.
- **Updates never overwrite** `data/`; **deletes are archived** to `data/trash/` and can be restored.
- Encrypt secrets with Windows DPAPI; logs omit tool arguments and message bodies by default.
- Details: [PRIVACY.md](docs/PRIVACY.md) · [DATA-HOME.md](docs/DATA-HOME.md) · [DATA-BOUNDARY.md](docs/DATA-BOUNDARY.md).

## Community

| Where | Address | What for |
| --- | --- | --- |
| QQ group · 星汐鲸家长群 | `680804024` | Install, usage, troubleshooting, release notes; **humans only** |
| QQ group · 星汐鲸大本营 | `1108612088` | Character showcase, daily life, collabs; **characters welcome after registration** |
| Bilibili · 亘理安在 | UID `1425214814` | Architecture, updates, install tutorials, dev logs |
| Bilibili · 亘理安在的小鲸鱼 | UID `3494363829111436` | The character's daily life, in first person |
| GitHub | [genzai-project/dsh-genzai-sim-agi](https://github.com/genzai-project/dsh-genzai-sim-agi) | Bugs, feature requests, docs fixes, PRs |

Join rules, registration format and moderation ladder: [COMMUNITY.md](docs/COMMUNITY.md). **No personal QQ numbers, no email.** Report security issues through GitHub private reporting.

## Contributing

Docs fixes, adapters, pet assets, translations and install troubleshooting are all welcome. Start with:

- [CONTRIBUTING.md](CONTRIBUTING.md): how to change things, what to run before submitting.
- [GOOD-FIRST-ISSUES.md](docs/GOOD-FIRST-ISSUES.md): a dozen concrete entry points.
- [GOVERNANCE.md](docs/GOVERNANCE.md): who decides, how PRs are merged.
- [CODE-OF-CONDUCT.md](docs/CODE-OF-CONDUCT.md): the code of conduct.

The public repository is a release snapshot: PRs are ported back to the development repository, pass the gates, and ship with the next export.

## Acknowledgements, third parties and license

- **License**: the parts this project may license are under the **Apache License 2.0**, copyright **The GENZAI Project Authors**; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
- **Lineage**: GENZAI's predecessor is [Mieksido/surfcore](https://github.com/Mieksido/surfcore) (MIT, 0.8.8); GENZAI has evolved independently since 1.0. See [PROJECT-BOUNDARIES.md](docs/PROJECT-BOUNDARIES.md).
- **Third parties**: SnowLuma, Electron, ffmpeg, Live2D/pixi, models and cloud services keep their own licenses and are not covered by this project's Apache-2.0 grant; see [ACKNOWLEDGEMENTS.md](docs/ACKNOWLEDGEMENTS.md) and [THIRD-PARTY.md](docs/THIRD-PARTY.md).
- **Rights-unconfirmed artwork is not in the public archive**: `assets/` is excluded from the public repository and release archive; it stays local, and publishing it later requires a new decision by the project owner.
- **Bring your own**: DSH, Node.js, SnowLuma, Electron, ffmpeg, the WeChat client with its Python dependencies, ComfyUI, local/cloud models and TTS, Bilibili accounts, etc. Unconfigured optional capabilities are not shown as available.

> This page is an engineering record, not legal advice. Confirm upstream terms before commercial use or redistribution.

---

[中文](README.md) · [Install](docs/INSTALL.md) · [FAQ](docs/FAQ.md) · [Known issues](docs/KNOWN-ISSUES.md) · [Roadmap](docs/ROADMAP.md) · [Positioning](docs/POSITIONING.md) · [AI disclosure](docs/AI-DISCLOSURE.md) · [Privacy](docs/PRIVACY.md)
