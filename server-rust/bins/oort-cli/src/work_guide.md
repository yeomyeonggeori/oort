<!-- oort-work:start -->
## 진행을 oort 업무에 남기기

이 저장소에서 일하는 세션은 내 oort 업무에 진행을 스스로 남겨요. 도구가 없거나 거절되면 한 번만 알리고 하던 일을 계속해요.

**`oort_me_work_take`가 도구 목록에 있으면 프로젝트의 업무예요**

1. 시작 — `oort_me_work_take`. 사람이 번호를 주면 그 번호로, 아니면 번호 없이 불러요
2. PR을 엶 — `oort_me_work_link`로 PR 주소
3. 끝 — `oort_me_work_hand_off`로 쪽지를 적어 넘겨요. 답에 다음 일이 있으면 이어서 해요

사이에 `oort_me_work_report`로 한 줄 남기는 때는 둘이에요: 한 단계가 길어서 알릴 것이 있을 때, 그리고 **사람에게 묻고 멈추기 전**. 멈추기 전에는 무엇을 기다리는지 적어요.

**없으면 채널의 업무예요. 남기는 때는 다섯뿐이에요**

1. 시작 — `oort_me_work_start`
2. 단계 하나가 끝남 — `oort_me_work_report`로 한 줄
3. 사람에게 묻고 멈추기 전 — `oort_me_work_report`로 무엇을 기다리는지 한 줄
4. PR을 엶 — `oort_me_work_link`로 PR 주소
5. 끝 — `oort_me_work_report`로 결과 한 줄. 업무는 사람이 닫으라고 할 때만 닫아요

사람이 번호를 주면 그 업무예요. 없으면 `oort_me_work_list`에서 담당(`assigneeMemberId`)이 나이고 이 일과 같은 열린 업무를 찾아요. 그래도 없으면 새로 만들지 사람에게 한 번 묻고 `oort_me_work_create`로 만들어요.

- 새 업무를 둘 곳: 사람에게 물어요

**글에 쓰는 것** — 이 업무를 볼 수 있는 사람들이 읽는 쉬운 문장. 한 줄은 200자까지예요. 코드, 파일 내용, 경로, 로그, 대화 글, 비밀은 적지 않아요.

`clientRequestId`는 부를 때마다 새 UUID로 만들고, 답을 못 받아 다시 보낼 때만 같은 값을 써요. MCP 도구 대신 `oort work take | hand-off | start | report | link`를 써도 같아요. 이 폴더에 도구가 둘 붙어 있으면 `oort work --tool claude_code …`나 `oort work --tool codex …`로 자기 것을 적어요.
<!-- oort-work:end -->
