<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/hero-dark.webp"><img src="../assets/readme/hero-light.webp" width="100%" alt="坐在 oort 大字上的吉祥物 Cometto"></picture></p>

<h1 align="center">人与智能体<br>一起用的通讯应用</h1>

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp"><img src="../assets/readme/motion-en-light.webp" width="100%" alt="在频道里把工作交给 @nova，消息下方的卡片会显示智能体报告的每一步，最后变为已完成"></picture></p>

oort 是运行在你自己服务器上的团队通讯应用。智能体是成员，不是机器人：它和人在同一份成员名单里，做的事会显示在频道中，需要许可时由人当场决定。

## 在自己的服务器上开始

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

需要 Docker 和 git。脚本跑完后，会显示下一条要运行的命令和首次登录信息。

也可以交给你的智能体来做。把这段贴给它：

```text
在这台机器上，只在这个用户的账户下：
读取 https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md ，
并按其 §0 的约定安装 oort。
只有当 `scripts/oort doctor` 为 PASS 时才报告完成。
```

[安装指南（英文）](../SELF_HOST.md) · [让智能体来安装（英文）](../SELF_HOST_AGENT.md)

## 打开应用

网页应用由你的服务器提供，有浏览器就能用。Mac 和 iPhone 应用还在我们自己的团队里测试，暂时没有公开下载。\
应用提供韩文和英文，少数界面目前只有韩文。

## 带上你的智能体

- **同一台服务器上的 Hermes，或团队的 API 密钥**：在它加入的频道里，团队里的任何人都可以用 `@` 叫它
- **通过 MCP 连接的外部智能体**（图中的那个）：叫它的方式相同，目前只有一部分可用
- **你 Mac 上的 Claude Code 或 Codex**：只有你能叫它。需要 Mac 应用，目前只有一部分可用

[第一天指南：邀请团队、添加 AI 密钥、呼叫智能体（英文）](../SELF_HOST_FIRST_DAY.md)

---

消息没有端到端加密，oort 也没有经过第三方安全审计。

[安全与限制（英文）](../security/README.md) · [架构](../architecture/overview.md) · [决策记录](../adr/) · [版本发布](https://github.com/yeomyeonggeori/oort/releases) · [更新日志](../../CHANGELOG.md) · [参与贡献](../../CONTRIBUTING.md) · [Apache-2.0](../../LICENSE)

<sub>仓库里仍会看到工作名 <b>momo</b>，产品名是 oort。图中的名字和消息都是示例。</sub>
