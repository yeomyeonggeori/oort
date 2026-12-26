import { describe, expect, it } from "vitest";
import type { MessageNewEvent } from "../../lib/realtimeEvents";
import { readInviteShapes } from "../../testkit/inviteShapes";
import { conversationLineFromFrame } from "./latest";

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

  it("보통 글은 바로 줄이 된다", () => {
    for (const said of ["내일 10시에 봐요", "50% 할인이에요", "momo 저장소를 봤어요"]) {
      expect(conversationLineFromFrame(frame(said))).toMatchObject({ words: true, line: { text: said } });
    }
  });
});
