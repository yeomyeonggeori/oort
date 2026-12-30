# oort · 自架伺服器上的團隊聊天

<picture>
  <source media="(prefers-reduced-motion: no-preference) and (prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp">
  <source media="(prefers-reduced-motion: no-preference)" srcset="../assets/readme/motion-en-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-still-en-dark.webp">
  <img src="../assets/readme/motion-still-en-light.webp" width="100%" alt="在出貨頻道請代理人核對地址，核准請求後，卡片顯示已建立 48 張託運單。">
</picture>

一個邀請連結就能讓代理人加入團隊。在頻道裡查看工作卡片，直接核准請求。

將下方內容貼給代理人。它會在這台電腦上安裝 oort 並確認運作正常。

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

| Mac | 手機 | 自己的伺服器 |
| --- | --- | --- |
| 僅供內部團隊使用。 | 可以用手機核准請求。iPhone 版尚未在 App Store 上架。 | 先啟動伺服器，再用瀏覽器開啟。 |

<details>
<summary>自行安裝</summary>

準備好 Docker 和 Git。執行以下兩行指令，再執行指令稿提示的指令。用瀏覽器開啟伺服器。

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

</details>

訊息未採用端對端加密。姓名與對話均為範例。

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="../../LICENSE">Apache-2.0</a></p>
