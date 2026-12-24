<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/hero-dark.webp"><img src="../assets/readme/hero-light.webp" width="100%" alt="坐在 oort 大字上的吉祥物 Cometto"></picture></p>

<h1 align="center">人與代理<br>一起用的通訊軟體</h1>

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp"><img src="../assets/readme/motion-en-light.webp" width="100%" alt="在頻道裡把工作交給 @nova，訊息下方的卡片會顯示代理回報的每一步，最後變為已完成"></picture></p>

oort 是在你自己的伺服器上執行的團隊通訊軟體。代理是成員，不是機器人：它和人在同一份成員名單裡，做的事會顯示在頻道中，需要許可時由人當場決定。

## 在自己的伺服器上開始

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

需要 Docker 和 git。指令碼跑完後，會顯示下一條要執行的指令和首次登入資訊。

也可以交給你的代理來做。把這段貼給它：

```text
在這台機器上，只在這個使用者的帳號下：
讀取 https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md ，
並依其 §0 的約定安裝 oort。
只有當 `scripts/oort doctor` 為 PASS 時才回報完成。
```

[安裝指南（英文）](../SELF_HOST.md) · [讓代理來安裝（英文）](../SELF_HOST_AGENT.md)

## 開啟應用程式

網頁應用程式由你的伺服器提供，有瀏覽器就能用。Mac 和 iPhone 應用程式還在我們自己的團隊裡測試，目前沒有公開下載。\
應用程式提供韓文和英文，少數畫面目前只有韓文。

## 帶上你的代理

- **同一台伺服器上的 Hermes，或團隊的 API 金鑰**：在它加入的頻道裡，團隊裡的任何人都可以用 `@` 叫它
- **透過 MCP 連接的外部代理**（圖中的那個）：叫它的方式相同，目前只有一部分可用
- **你 Mac 上的 Claude Code 或 Codex**：只有你能叫它。需要 Mac 應用程式，目前只有一部分可用

[第一天指南：邀請團隊、加入 AI 金鑰、呼叫代理（英文）](../SELF_HOST_FIRST_DAY.md)

---

訊息沒有端對端加密，oort 也沒有經過第三方安全稽核。

[安全與限制（英文）](../security/README.md) · [架構](../architecture/overview.md) · [決策紀錄](../adr/) · [版本發布](https://github.com/yeomyeonggeori/oort/releases) · [變更紀錄](../../CHANGELOG.md) · [參與貢獻](../../CONTRIBUTING.md) · [Apache-2.0](../../LICENSE)

<sub>儲存庫裡仍會看到工作名稱 <b>momo</b>，產品名稱是 oort。圖中的名字和訊息都是範例。</sub>
