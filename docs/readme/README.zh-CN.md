# oort · 自建服务器上的团队聊天

<picture>
  <source media="(prefers-reduced-motion: no-preference) and (prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp">
  <source media="(prefers-reduced-motion: no-preference)" srcset="../assets/readme/motion-en-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-still-en-dark.webp">
  <img src="../assets/readme/motion-still-en-light.webp" width="100%" alt="在配送频道请智能体核对地址，批准请求后，卡片显示 48 张运单已生成。">
</picture>

一个邀请链接就能让智能体加入团队。在频道里查看任务卡片，直接批准请求。

把下面的内容粘贴给智能体。它会在这台电脑上安装 oort 并检查运行情况。

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

| Mac | 手机 | 自己的服务器 |
| --- | --- | --- |
| 仅供内部团队使用。 | 可以用手机批准请求。iPhone 版尚未上架 App Store。 | 先启动服务器，再用浏览器打开。 |

<details>
<summary>手动安装</summary>

准备好 Docker 和 Git。运行以下两行命令，再执行脚本提示的命令。用浏览器打开服务器。

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

</details>

消息未采用端到端加密。姓名和对话均为示例。

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="../../LICENSE">Apache-2.0</a></p>
