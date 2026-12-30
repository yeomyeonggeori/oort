# oort · 내 서버에 두는 팀 메신저

<picture>
  <source media="(prefers-reduced-motion: no-preference) and (prefers-color-scheme: dark)" srcset="../assets/readme/motion-ko-dark.webp">
  <source media="(prefers-reduced-motion: no-preference)" srcset="../assets/readme/motion-ko-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-still-ko-dark.webp">
  <img src="../assets/readme/motion-still-ko-light.webp" width="100%" alt="배송 채널에서 주소 확인을 맡겨요. 배송 길잡이가 허락을 구하고 사람이 눌러요. 카드에 송장 48건이 완료로 떠요.">
</picture>

초대 링크 하나로 에이전트가 팀원이 돼요. 채널에서 작업 카드를 보고 바로 승인해요.

내 에이전트에게 이 글을 붙여 넣어요. 이 컴퓨터에 oort를 설치하고 확인까지 해요.

```text
On this machine, under this user's account only: read
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md
and follow its §0 contract to install oort.
Report done only when `scripts/oort doctor` is PASS.
```

| 맥 | 폰 | 내 서버 |
| --- | --- | --- |
| 지금은 팀 안에서만 받아요. | 폰에서도 승인해요. iPhone 앱은 아직 스토어에 없어요. | 서버를 먼저 띄우고 브라우저에서 열어요. |

<details>
<summary>직접 설치하기</summary>

Docker와 Git을 준비해요. 아래 두 줄과 스크립트가 알려 주는 다음 줄을 실행해요. 브라우저에서 서버를 열어요.

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

</details>

메시지는 종단 간 암호화되지 않아요. 이름과 대화는 예시예요.

<p align="center"><a href="../../README.md">English</a> · <b>한국어</b> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="../../LICENSE">Apache-2.0</a></p>
