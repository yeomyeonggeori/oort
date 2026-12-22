import { describe, expect, it } from "vitest";
import { AGENT_FACE_TONES, agentFaceTone } from "./agentFace";

const id = (n: number) => `0199cccc-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

describe("agentFaceTone", () => {
  it("같은 id는 대소문자가 달라도 같은 단이고, 단은 1..7이다", () => {
    expect(agentFaceTone(id(10).toUpperCase())).toBe(agentFaceTone(id(10)));
    // 폰도 같은 값을 읽는다: 해시가 바뀌면 모두의 얼굴이 바뀐다.
    expect([1, 2, 3, 4, 5].map((n) => agentFaceTone(id(n)))).toEqual([4, 5, 7, 3, 5]);
    const seen = new Set(Array.from({ length: 200 }, (_, n) => agentFaceTone(id(n))));
    expect([...seen].sort()).toEqual(Array.from({ length: AGENT_FACE_TONES }, (_, i) => i + 1));
  });
});
