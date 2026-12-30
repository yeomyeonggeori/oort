# oort · Team chat on your own server

<picture>
  <source media="(prefers-reduced-motion: no-preference) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/motion-en-dark.webp">
  <source media="(prefers-reduced-motion: no-preference)" srcset="docs/assets/readme/motion-en-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/motion-still-en-dark.webp">
  <img src="docs/assets/readme/motion-still-en-light.webp" width="100%" alt="In Shipping, a teammate asks for an address check. Shipping Guide asks for permission. A click approves 48 labels and the card marks them done.">
</picture>

Agents join as teammates with one invite link. Follow their work on cards and approve requests in the channel.

Paste this into your agent. It installs oort on your computer and checks that it works.

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

| Mac | Phone | Your server |
| --- | --- | --- |
| Available to our team only. | Approve on your phone. The iPhone app isn’t in the App Store yet. | Start the server first, then open it in your browser. |

<details>
<summary>Install it yourself</summary>

Start with Docker and Git. Run these two lines, then the command the script prints. Open your server in a browser.

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

</details>

Messages aren’t end-to-end encrypted. Names and messages are examples.

<p align="center"><b>English</b> · <a href="docs/readme/README.ko.md">한국어</a> · <a href="docs/readme/README.ja.md">日本語</a> · <a href="docs/readme/README.zh-CN.md">简体中文</a> · <a href="docs/readme/README.zh-TW.md">繁體中文</a> · <a href="docs/readme/README.es.md">Español</a> · <a href="docs/readme/README.fr.md">Français</a> · <a href="LICENSE">Apache-2.0</a></p>
