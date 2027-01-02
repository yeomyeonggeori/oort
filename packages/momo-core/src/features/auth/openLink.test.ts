import { describe, expect, it } from "vitest";
import { buildOpenLink, parseJoinDeepLink, parseOpenLink } from "./deepLink";

const WS = "00000000-0000-7000-8000-0000000000a1";
const CHANNEL = "00000000-0000-7000-8000-0000000002B1";

describe("보던 대화를 앱에서 여는 주소 (#8092)", () => {
  it("공간과 채널의 id만 싣고, 그대로 되읽는다", () => {
    const link = buildOpenLink({ workspaceId: WS, channelId: CHANNEL });
    expect(link).toBe(`oort://open?ws=${WS}&channel=${CHANNEL.toLowerCase()}`);
    expect(parseOpenLink(link)).toEqual({ workspaceId: WS, channelId: CHANNEL.toLowerCase() });
  });

  it("대화가 아닌 화면에서는 공간만 싣는다", () => {
    expect(buildOpenLink({ workspaceId: WS, channelId: null })).toBe(`oort://open?ws=${WS}`);
    expect(parseOpenLink(`oort://open?ws=${WS}`)).toEqual({ workspaceId: WS, channelId: null });
  });

  it("id가 아닌 것은 주소에 오르지 않는다", () => {
    expect(buildOpenLink({ workspaceId: "새벽팀", channelId: CHANNEL })).toBe("oort://open");
    expect(buildOpenLink({ workspaceId: WS, channelId: "x&code=abc" })).toBe(`oort://open?ws=${WS}`);
  });

  it("순서 · 대소문자 · 모르는 값은 가리지 않고, 옛 스킴도 읽는다", () => {
    expect(parseOpenLink(`momo:open?utm=x&CHANNEL=${CHANNEL}&ws=${WS.toUpperCase()}`)).toEqual({ workspaceId: WS, channelId: CHANNEL.toLowerCase() });
  });

  it("이상한 값이 하나라도 있으면 통째로 버린다", () => {
    for (const raw of ["oort://open", `oort://open?channel=${CHANNEL}`, "oort://open?ws=1", `oort://open?ws=${WS}&channel=../settings`, `https://open?ws=${WS}`, `oort://join?ws=${WS}`, "", "열기"]) {
      expect(parseOpenLink(raw), raw).toBeNull();
    }
    expect(parseJoinDeepLink(`oort://open?ws=${WS}&code=abc`)).toBeNull();
  });
});
