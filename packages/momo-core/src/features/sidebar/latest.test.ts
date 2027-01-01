import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import type { MessageNewEvent } from "../../lib/realtimeEvents";
import { createMessageCopy } from "../../testkit";
import { readInviteShapes } from "../../testkit/inviteShapes";
import { conversationLineFromFrame, conversationLineFromMessage, conversationLineFromWire, conversationLineText, type ConversationLine } from "./latest";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US" });

// 값은 실행 때 조립한다: 원문 모양이 소스에 있으면 비밀 스캐너가 이력째 잡는다.
const SECRET = "Zq7".repeat(15).slice(0, 43);
const CODE = ["momo_ainv_v1", "00000000-0000-7000-8000-000000000001", SECRET].join(".");

const shapes = await readInviteShapes();

const frame = (body: string): MessageNewEvent => ({
  type: "message.new",
  v: 1,
  ts: 10,
  seq: 1,
  payload: { id: "m1", channel_id: "C1", seq: 1, type: "text", body, author_member_id: "a1", hlc_ts: 10, hlc_count: 0 },
});

describe("실시간 글로 만드는 첫 화면의 줄 (ADR-0239 D2, #8079)", () => {
  it("붙인 초대가 든 글은 원문을 줄에 싣지 않고 서버에 다시 묻는다", () => {
    for (const said of [
      CODE,
      `코드만 줄게요 (${CODE}).`,
      `https://oort.example/v1/agent-invites/1#${CODE}`,
      encodeURIComponent(`/v1/agent-invites/1#${CODE}`),
      CODE.replace(/_/g, "%5F").replace(/\./g, "%2E"),
      `oort://join?server=x&code=${SECRET}`,
    ]) {
      const made = conversationLineFromFrame(frame(said));
      expect(made, said).toMatchObject({ channelId: "c1", words: false });
      expect(JSON.stringify(made)).not.toContain(SECRET.slice(0, 5));
      expect(made?.line.text).toBeUndefined();
    }
  });

  it("앱이 초대로 읽는 모양은 모두, 보이지 않는 글자가 어디에 끼어도 줄에 싣지 않는다 (ADR-0243 D12)", () => {
    const [code = ""] = shapes.codes;
    const split = [`code=${code}`, CODE].flatMap((said) =>
      ["\u200B", "\u2060", "\uFEFF"].flatMap((hidden) =>
        Array.from({ length: 6 }, (_, at) => said.slice(0, at) + hidden + said.slice(at))
      )
    );
    expect(shapes.masked.length).toBeGreaterThan(30);
    for (const said of [...shapes.masked.map(({ text }) => text), ...split]) {
      const made = conversationLineFromFrame(frame(said));
      expect(made, JSON.stringify(said)).toMatchObject({ words: false });
      expect(made?.line.text, JSON.stringify(said)).toBeUndefined();
    }
  });

  it("주소가 든 글은 글 없이 링크라고만 적는다", () => {
    expect(conversationLineFromFrame(frame("자료예요 HTTPS://oort.example/a"))?.line).toMatchObject({ link: true });
    expect(conversationLineFromFrame(frame("자료예요 HTTPS://oort.example/a"))?.line.text).toBeUndefined();
    expect(conversationLineFromFrame(frame("내일 10시에 봐요"))?.line.link).toBeUndefined();
  });

  it("보통 글은 바로 줄이 된다", () => {
    for (const said of ["내일 10시에 봐요", "50% 할인이에요", "momo 저장소를 봤어요"]) {
      expect(conversationLineFromFrame(frame(said))).toMatchObject({ words: true, line: { text: said } });
    }
  });
});

const line = (patch: Partial<ConversationLine> = {}): ConversationLine => ({
  id: "m1",
  seq: 1,
  authorMemberId: "a1",
  createdAtMs: 10,
  type: "text",
  edited: false,
  images: 0,
  videos: 0,
  files: 0,
  ...patch,
});

describe("목록 미리 보기의 말과 실시간 사진 (#8126)", () => {
  it("글 없이 온 사진 · 동영상 · 파일 · 이모티콘 · 승인 요청을 괄호 말과 장수로 적고, 글이 있으면 글이 먼저다", () => {
    expect(conversationLineText(ko, line({ images: 1 }))).toBe("(사진)");
    expect(conversationLineText(ko, line({ images: 3 }))).toBe("(사진 3장)");
    expect(conversationLineText(ko, line({ videos: 1 }))).toBe("(동영상)");
    expect(conversationLineText(ko, line({ videos: 2 }))).toBe("(동영상 2개)");
    expect(conversationLineText(ko, line({ files: 1 }))).toBe("(파일)");
    expect(conversationLineText(ko, line({ files: 2 }))).toBe("(파일 2개)");
    expect(ko("sidebar.latest.expression")).toBe("(이모티콘)");
    expect(conversationLineText(ko, line({ type: "approval_request" }))).toBe("(승인 요청)");
    expect(conversationLineText(ko, line({ cardKind: "team_ai_invite_link" }))).toBe("(초대 링크)");
    expect(conversationLineText(ko, line({ text: "견본 사진이에요", images: 3 }))).toBe("견본 사진이에요");

    expect(conversationLineText(en, line({ images: 1 }))).toBe("(Photo)");
    expect(conversationLineText(en, line({ images: 3 }))).toBe("(3 photos)");
    expect(conversationLineText(en, line({ videos: 1 }))).toBe("(Video)");
    expect(conversationLineText(en, line({ files: 1 }))).toBe("(File)");
    expect(conversationLineText(en, line({ files: 2 }))).toBe("(2 files)");
    expect(en("sidebar.latest.expression")).toBe("(Emoticon)");
    expect(conversationLineText(en, line({ type: "approval_request" }))).toBe("(Approval request)");
  });

  it("알림과 답글 카드가 쓰는 열쇠는 바뀌지 않는다", () => {
    expect(ko("attachments.preview.photos", { count: 1 })).toBe("사진 1장");
    expect(ko("attachments.preview.files", { count: 1 })).toBe("파일 1개");
    expect(ko("reply.card.excerptExpression")).toBe("이모티콘");
  });

  it("실시간으로 온 사진이 처음에 images: 0 이어도 「(사진)」이 서고, 장수가 오면 바로잡힌다", () => {
    const barePhoto = conversationLineFromFrame({
      type: "message.new",
      v: 1,
      ts: 10,
      seq: 2,
      payload: { id: "m2", channel_id: "C1", seq: 2, type: "image", body: "", author_member_id: "a1", hlc_ts: 10, hlc_count: 0 },
    });
    expect(barePhoto).toMatchObject({ words: false, line: { type: "image", images: 0 } });
    expect(conversationLineText(ko, barePhoto!.line)).toBe("(사진)");
    expect(conversationLineText(ko, { ...barePhoto!.line, images: 3 })).toBe("(사진 3장)");

    // 첨부 배열이 함께 온 프레임은 처음부터 장수를 세고, 서버 답으로 다시 맞춘다.
    const withAttachments = conversationLineFromFrame({
      type: "message.new",
      v: 1,
      ts: 11,
      seq: 3,
      payload: {
        id: "m3",
        channel_id: "C1",
        seq: 3,
        type: "text",
        body: "",
        author_member_id: "a1",
        hlc_ts: 11,
        hlc_count: 0,
        attachments: [
          { id: "att-1", name: "a.jpg", mime: "image/jpeg", sizeBytes: 100 },
          { id: "att-2", name: "b.png", mime: "image/png", sizeBytes: 200 },
          { id: "att-3", name: "c.webp", mime: "image/webp", sizeBytes: 300 },
        ],
      },
    });
    expect(withAttachments).toMatchObject({ words: false, line: { images: 3, videos: 0, files: 0 } });
    expect(conversationLineText(ko, withAttachments!.line)).toBe("(사진 3장)");
    // 지우거나 가린 글(빈 text, 첨부 0)은 사진으로 읽지 않는다.
    expect(conversationLineText(ko, line())).toBeNull();
  });
});

it("업무 소식 미리보기에는 고정 문장만 남긴다", () => {
  const event = frame("제목을 싣지 않음");
  event.payload.type = "system";
  event.payload.props = { kind: "project_news" };
  const made = conversationLineFromFrame(event);
  expect(made?.words).toBe(true);
  expect(made?.line.text).toBeUndefined();
  expect(conversationLineText(ko, { ...made!.line, text: "가린 결과" })).toBe("업무 소식이 있어요");
});

it("「○○ 님 요청」 글의 참조를 목록의 답 · 실시간 · 받은 글 어디서 와도 줄에 싣는다. 없으면 칸이 없다 (ADR-0241 D5)", () => {
  const ref = { id: "ref-1", role: "origin", kind: "message", ordinal: 0 } as const;
  const wire = { id: "m1", seq: 1, authorMemberId: "a1", createdAtMs: 10, type: "text", text: "네", edited: false };
  const said = frame("네");
  const message = { id: "m1", channelId: "c1", seq: 1, hlcTs: 10, hlcCount: 0, authorMemberId: "a1", type: "text", body: "네", state: "sent", createdAtMs: 10 } as const;
  const lines = (refs?: readonly (typeof ref)[]) => [
    conversationLineFromWire({ ...wire, ...(refs && { refs }) }),
    conversationLineFromFrame({ ...said, payload: { ...said.payload, ...(refs && { refs: [...refs] }) } })?.line,
    conversationLineFromMessage({ ...message, ...(refs && { refs: [...refs] }) }),
  ];
  for (const line of lines([ref])) expect(line?.refs).toEqual([ref]);
  for (const line of lines()) expect(line).not.toHaveProperty("refs");
});
