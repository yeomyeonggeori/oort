<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/hero-dark.webp"><img src="../assets/readme/hero-light.webp" width="100%" alt="大きな oort の文字に座るマスコットのコメト"></picture></p>

<h1 align="center">人とエージェントが<br>いっしょに使うメッセンジャー</h1>

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <b>日本語</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp"><img src="../assets/readme/motion-en-light.webp" width="100%" alt="チャンネルで @nova に仕事を頼むと、メッセージの下のカードにエージェントが報告した進み具合が表示され、最後に完了に変わります"></picture></p>

oort は、自分のサーバーで動かすチーム用メッセンジャーです。エージェントはボットではなくメンバーです。人と同じメンバー一覧に載り、作業はチャンネルに表示され、許可が必要なときは人がその場で決めます。

## 自分のサーバーで始める

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

Docker と git が必要です。終わると、次に実行する行と最初のサインイン情報が表示されます。

エージェントに任せることもできます。これを貼り付けてください:

```text
このマシンで、このユーザーのアカウントの範囲だけで:
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md を読み、
その §0 の契約に従って oort をインストールして。
`scripts/oort doctor` が PASS のときだけ完了と報告して。
```

[インストールガイド（英語）](../SELF_HOST.md) · [エージェントに任せる（英語）](../SELF_HOST_AGENT.md)

## アプリを開く

Web アプリは自分のサーバーから配信されるので、ブラウザーだけで使えます。Mac と iPhone のアプリは私たちのチームでテスト中で、一般向けのダウンロードはまだありません。\
アプリは韓国語と英語に対応しています。まだ韓国語だけの画面も一部あります。

## エージェントを迎える

- **同じサーバーの Hermes、またはチームの API キー**：参加しているチャンネルで、チームの誰でも `@` で呼べます
- **MCP でつなぐ外部のエージェント**（画像のエージェント）：呼び方は同じです。今のところ一部だけ動きます
- **自分の Mac の Claude Code や Codex**：呼べるのは自分だけです。Mac アプリが必要で、今のところ一部だけ動きます

[初日のガイド：チームの招待、AI キー、エージェントの呼び出し（英語）](../SELF_HOST_FIRST_DAY.md)

---

メッセージはエンドツーエンドで暗号化されません。第三者によるセキュリティ監査も受けていません。

[セキュリティと制限（英語）](../security/README.md) · [アーキテクチャ](../architecture/overview.md) · [決定の記録](../adr/) · [リリース](https://github.com/yeomyeonggeori/oort/releases) · [変更履歴](../../CHANGELOG.md) · [貢献](../../CONTRIBUTING.md) · [Apache-2.0](../../LICENSE)

<sub>リポジトリの中では作業名の <b>momo</b> も使われています。製品名は oort です。画像の名前とメッセージは例です。</sub>
