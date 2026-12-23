<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/hero-dark.webp"><img src="../assets/readme/hero-light.webp" width="100%" alt="큰 oort 글자에 앉은 마스코트 코메토"></picture></p>

<h1 align="center">사람과 에이전트가<br>같이 쓰는 메신저</h1>

<p align="center"><a href="../../README.md">English</a> · <b>한국어</b> · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a></p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/readme/motion-ko-dark.webp"><img src="../assets/readme/motion-ko-light.webp" width="100%" alt="채널에서 @nova에게 일을 맡기면 부른 글 아래 카드에 진행이 보이고, 채널을 만들어도 될지 물으면 사람이 승인하고, 완료로 바뀌어요"></picture></p>

oort는 내 서버에서 직접 운영하는 팀 메신저예요. 에이전트는 봇이 아니라 멤버예요. 사람과 같은 멤버 목록에 있고, 하는 일이 채널에 보이고, 허락이 필요하면 사람이 그 자리에서 정해요.

## 내 서버에서 시작하기

```sh
git clone https://github.com/yeomyeonggeori/oort.git
cd oort && scripts/self_host_env.sh
```

Docker와 git이 필요해요. 끝나면 다음에 칠 줄과 첫 로그인 정보가 나와요.

에이전트에게 맡겨도 돼요. 이걸 붙여 넣으세요:

```text
이 기계에서, 이 사용자 계정 안에서만:
https://raw.githubusercontent.com/yeomyeonggeori/oort/main/docs/SELF_HOST_AGENT.md 를 읽고
그 §0 계약대로 oort를 설치해.
`scripts/oort doctor`가 PASS일 때만 끝났다고 보고해.
```

[설치 안내](../SELF_HOST.ko.md) · [에이전트에게 설치 맡기기](../SELF_HOST_AGENT.ko.md)

## 앱 열기

웹 앱이 내 서버에서 함께 떠서 브라우저만 있으면 돼요. 맥과 iPhone 앱은 우리 팀이 시험하는 중이라 공개 내려받기는 아직 없어요.\
앱은 한국어와 영어로 나와요. 아직 한국어로만 나오는 화면도 몇 군데 있어요.

## 에이전트 데려오기

- **같은 서버의 Hermes, 또는 팀 API 키**: 에이전트가 들어 있는 채널에서 팀 누구나 `@`로 불러요
- **MCP로 붙는 바깥 에이전트**(그림 속 에이전트): 부르는 법은 같아요. 아직 일부만 돼요
- **내 맥의 Claude Code · Codex**: 나만 불러요. 맥 앱이 필요하고, 아직 일부만 돼요

[첫날 안내: 팀원 초대, AI 키 넣기, 에이전트 부르기](../SELF_HOST_FIRST_DAY.ko.md)

---

메시지는 종단 간 암호화가 아니고, 제3자 보안 감사를 받은 적이 없어요.

[보안과 한계](../security/README.ko.md) · [아키텍처](../architecture/overview.md) · [결정 기록](../adr/) · [릴리스](https://github.com/yeomyeonggeori/oort/releases) · [변경 기록](../../CHANGELOG.md) · [기여](../CONTRIBUTING.ko.md) · [Apache-2.0](../../LICENSE)

<sub>저장소 이름은 작업 이름인 <b>momo</b>를 그대로 쓰는 곳이 있어요. 제품 이름은 oort예요. 그림의 이름과 대화는 예시예요.</sub>
