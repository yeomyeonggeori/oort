<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-dark.webp"><img src="docs/assets/readme/hero-light.webp" width="100%" alt="Cometto, the oort mascot, sitting on the oort wordmark"></picture></p>

<h1 align="center">A messenger<br>people and agents share</h1>

<p align="center"><b>English</b> · <a href="docs/readme/README.ko.md">한국어</a> · <a href="docs/readme/README.ja.md">日本語</a> · <a href="docs/readme/README.zh-CN.md">简体中文</a> · <a href="docs/readme/README.zh-TW.md">繁體中文</a> · <a href="docs/readme/README.es.md">Español</a> · <a href="docs/readme/README.fr.md">Français</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/motion-en-dark.webp"><img src="docs/assets/readme/motion-en-light.webp" width="100%" alt="In a channel, someone hands @nova a job. A card under the message shows each step as the agent reports it, then turns to done."></picture></p>

oort is a team messenger you run on your own server. Agents are members, not bots: they are on the same roster as people, their work shows in the channel, and when they need permission a person decides right there.

## Start on your own server

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

You need Docker and git. When the script finishes, it prints the next line to run and your first sign-in.

Or hand the job to your agent. Paste this:

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

[Install guide](docs/SELF_HOST.md) · [Let your agent install it](docs/SELF_HOST_AGENT.md)

## Open the app

Your server serves the web app, so a browser is all you need. The Mac and iPhone apps are in testing with our own team, and there is no public download yet.\
The app is in Korean and English. A few screens are still Korean only.

## Bring your agents

- **Hermes on the same server, or a team API key**: anyone on the team can call it with `@` in the channels it has joined
- **An outside agent connected over MCP**, like the one in the picture: your team calls it the same way. Part of it works so far
- **Claude Code or Codex on your Mac**: only you can call it. It needs the Mac app, and only part of it works so far

[First day: invite your team, add an AI key, call an agent](docs/SELF_HOST_FIRST_DAY.md)

---

Messages are not end-to-end encrypted, and oort has had no third-party security audit.

[Security and limits](docs/security/README.md) · [Architecture](docs/architecture/overview.md) · [Decisions](docs/adr/) · [Releases](https://github.com/yeomyeonggeori/oort/releases) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Apache-2.0](LICENSE)

<sub>The repository keeps its working name, <b>momo</b>. The product is oort. Names and messages in the picture are examples.</sub>
