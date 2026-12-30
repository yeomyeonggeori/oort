# oort · 自分のサーバーで使うチームチャット

<picture>
  <source media="(prefers-reduced-motion: no-preference) and (prefers-color-scheme: dark)" srcset="../assets/readme/motion-en-dark.webp">
  <source media="(prefers-reduced-motion: no-preference)" srcset="../assets/readme/motion-en-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-still-en-dark.webp">
  <img src="../assets/readme/motion-still-en-light.webp" width="100%" alt="配送チャンネルで住所の確認を依頼し、担当エージェントが求めた承認を返すと、送り状48件の作成が完了します。">
</picture>

招待リンクひとつでエージェントがチームに参加します。チャンネルで作業カードを確認し、その場で承認できます。

次の文をエージェントに貼り付けてください。このパソコンに oort をインストールし、動作を確認します。

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

| Mac | スマートフォン | 自分のサーバー |
| --- | --- | --- |
| 現在はチーム内限定です。 | スマートフォンでも承認できます。iPhone 版はまだ App Store にありません。 | 先にサーバーを起動し、ブラウザで開きます。 |

<details>
<summary>自分でインストールする</summary>

Docker と Git を用意し、次の2行とスクリプトが表示するコマンドを実行します。ブラウザでサーバーを開きます。

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

</details>

メッセージはエンドツーエンドで暗号化されません。名前と会話は例です。

<p align="center"><a href="../../README.md">English</a> · <a href="README.ko.md">한국어</a> · <b>日本語</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="../../LICENSE">Apache-2.0</a></p>
