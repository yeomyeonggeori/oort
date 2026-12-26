import { describe, expect, it } from "vitest";
import { ENTRY_SAMPLE_CODE } from "../../testkit/entryInputSamples";
import { readInviteShapes } from "../../testkit/inviteShapes";
import { copyWithoutInvites } from "../../lib/inviteMask";
import { createMessageCopy } from "../../testkit";
import { parseDeviceLinkDeepLink, parseJoinDeepLink, parseJoinFromPageUrl } from "./deepLink";
import { classifyEntry, classifyScan } from "./entryInput";
import { inviteAddress, readInviteAddress } from "./inviteAddress";

const shapes = await readInviteShapes();
/** 시험 이름에 서는 말: 어느 모양을 몇 글자 코드로. */
const named = (list: typeof shapes.masked) => list.map((shape) => [`${shape.name} (${shape.code.length})`, shape] as const);

const say = createMessageCopy({ messageLocale: "en-US" });
const SERVER = "https://oort.example";
const CODE = ENTRY_SAMPLE_CODE;

describe("초대 주소 짓기 (ADR-0243 D1)", () => {
  it("서버 주소 뒤에 /join?code= 하나다", () => {
    expect(inviteAddress(SERVER, CODE)).toBe(`https://oort.example/join?code=${CODE}`);
    expect(inviteAddress("http://203.0.113.9:8080", CODE)).toBe(`http://203.0.113.9:8080/join?code=${CODE}`);
  });

  it("지은 주소는 어디에 넣어도 그 서버와 그 코드로 읽힌다", () => {
    for (const code of [...shapes.codes, CODE]) {
      for (const server of [SERVER, "https://team.example.com:8443", "http://203.0.113.9:8080", "http://[2001:db8::1]:8080"]) {
        const address = inviteAddress(server, code);
        const invite = { kind: "invite", serverUrl: server, inviteCode: code };
        expect(readInviteAddress(address)).toEqual(invite);
        expect(classifyEntry(address)).toEqual(invite);
        expect(parseJoinFromPageUrl(address)).toEqual({ serverUrl: "", inviteCode: code });
      }
    }
  });
});

describe("서버가 가리는 모양과 견주기 (ADR-0243 D12, invite_link_shapes.json)", () => {
  /**
   * 서버는 사본에서 가리지만 한 칸 입력은 초대로 읽지 않는 모양. 가리는 쪽이 더 넓은 것은 괜찮다. 거꾸로(읽는데 가리지 않음)는 하나도
   * 없어야 한다. 새 모양이 사례 파일에 들어오면 여기나 읽는 쪽에 반드시 자리가 생긴다.
   */
  const NOT_READ = new Set([
    "after the hash, without a query",
    "the whole address percent-encoded",
    "inside another address",
    "an ampersand written for HTML",
    "a next-line character before the code",
    "the parameter alone",
    "the parameter after a word",
  ]);

  it("사례 파일이 비어 있지 않고 예외가 모두 그 안의 이름이다", () => {
    expect(shapes.codes.length).toBeGreaterThanOrEqual(3);
    expect(shapes.masked.length).toBeGreaterThanOrEqual(36 * 3);
    const names = shapes.masked.map((shape) => shape.name);
    for (const name of NOT_READ) expect(names).toContain(name);
  });

  it.each(named(shapes.masked))("%s", (_, { name, text, code }) => {
    const decision = classifyEntry(text);
    if (NOT_READ.has(name)) {
      expect(decision.kind).not.toBe("invite");
      return;
    }
    // 어느 서버인가: 서버를 적지 않은 oort:join만 빈칸이고, 나머지는 모두 그 주소의 서버다.
    expect(decision).toMatchObject({ kind: "invite", inviteCode: code, serverUrl: name === "oort:join" ? "" : SERVER });
  });

  it.each(named(shapes.kept))("초대가 아니다: %s", (_, { name, text, code }) => {
    const decision = classifyEntry(text);
    // 코드만 덜렁 붙인 것은 사본에서는 초대로 볼 단서가 없지만, 초대를 묻는 칸에서는 코드다.
    if (name === "a code with no invite in sight") {
      expect(decision).toEqual({ kind: "invite", serverUrl: "", inviteCode: code });
      expect(readInviteAddress(text)).toBeNull();
      return;
    }
    expect(decision.kind).not.toBe("invite");
    expect(readInviteAddress(text)?.kind).not.toBe("invite");
  });
});

describe("서버를 속이는 주소 (ADR-0243 D1)", () => {
  it("웹 주소에 붙어 온 server=는 읽지 않는다: 서버는 언제나 그 주소의 호스트다", () => {
    const other = encodeURIComponent("https://other.example");
    const wrapped = encodeURIComponent(`oort://join?server=${other}&code=${CODE}`);
    for (const address of [
      `${SERVER}/join?code=${CODE}&server=${other}`,
      `${SERVER}/join?server=${other}&code=${CODE}`,
      `${SERVER}/?code=${CODE}&server=https://other.example`,
      `${SERVER}/#join?code=${CODE}&server=${other}`,
      `${SERVER}/?join=${wrapped}`,
      `${SERVER}/#/connect?join=${wrapped}`,
    ]) {
      expect(readInviteAddress(address), address).toEqual({ kind: "invite", serverUrl: SERVER, inviteCode: CODE });
      expect(classifyEntry(address), address).toEqual({ kind: "invite", serverUrl: SERVER, inviteCode: CODE });
      expect(parseJoinFromPageUrl(address), address).toEqual({ serverUrl: "", inviteCode: CODE });
    }
    // 코드 없이 서버만 적힌 웹 주소에는 읽을 초대가 없다.
    expect(parseJoinFromPageUrl(`${SERVER}/?server=${other}`)).toBeNull();
  });

  it("`@`가 든 주소는 초대도 서버도 아니다", () => {
    for (const address of [
      `https://oort.example@other.example/join?code=${CODE}`,
      `https://oort.example:443@other.example/join?code=${CODE}`,
      `https://@other.example/join?code=${CODE}`,
      `https:///oort.example@other.example/join?code=${CODE}`,
      `https:\\\\oort.example@other.example/join?code=${CODE}`,
      `https:\n//oort.example@other.example/join?code=${CODE}`,
      `https://oort.example\t@other.example/join?code=${CODE}`,
      `https://oort.example@other.example/?code=${CODE}`,
      `https://oort.example@other.example/#join?code=${CODE}`,
    ]) {
      expect(readInviteAddress(address), address).toBeNull();
    }
    for (const address of [
      `https://oort.example@other.example/join?code=${CODE}`,
      `oort.example@other.example/join?code=${CODE}`,
      "https://oort.example@other.example",
    ]) {
      expect(classifyEntry(address).kind, address).toBe("invalid");
    }
    // 권한 자리 밖의 `@`는 아무 일도 아니다.
    expect(readInviteAddress(`${SERVER}/join?code=${CODE}&from=a@b.example`)?.kind).toBe("invite");
  });

  it.each([
    ["https://oort.example@other.example"],
    ["https://oort.example:443@other.example/oort"],
    ["https://@other.example"],
    ["https:\\\\oort.example@other.example"],
    ["https://oort.example\t@other.example"],
    ["oort.example@other.example"],
    ["oort.example:443@other.example"],
  ])("앱 링크의 server=%j도 초대가 아니다: 코드만 떼어 이 기기가 쓰던 서버로 보내지도 않는다", (server) => {
    for (const scheme of ["oort://join", "momo://join", "oort:join"]) {
      const address = `${scheme}?server=${encodeURIComponent(server)}&code=${CODE}`;
      expect(parseJoinDeepLink(address), address).toBeNull();
      expect(readInviteAddress(address), address).toBeNull();
      expect(classifyEntry(address), address).toEqual({ kind: "invalid", message: { key: "auth.entry.invalidAddress" } });
      expect(classifyScan(address), address).toEqual({ kind: "other" });
      // 읽지 않아도 사본에서는 가린다: 코드는 여전히 열쇠다.
      expect(copyWithoutInvites(address, say), address).not.toContain(CODE);
    }
    // 코드 없이 서버만 알려 주는 링크와 기기 연결도 같다.
    const said = encodeURIComponent(server);
    expect(classifyEntry(`oort://join?server=${said}`).kind).toBe("invalid");
    expect(parseDeviceLinkDeepLink(`oort://link?server=${said}&token=x`)).toBeNull();
    // 웹 주소에 감싸 온 것은 서버를 원래 읽지 않는다: 그 주소의 호스트가 서버다.
    const wrapped = `${SERVER}/?join=${encodeURIComponent(`oort://join?server=${said}&code=${CODE}`)}`;
    expect(readInviteAddress(wrapped)).toEqual({ kind: "invite", serverUrl: SERVER, inviteCode: CODE });
  });

  it("서버 주소의 길에 든 `@`는 그대로 읽는다", () => {
    const address = `oort://join?server=${encodeURIComponent(`${SERVER}/@team`)}&code=${CODE}`;
    expect(parseJoinDeepLink(address)).toEqual({ serverUrl: `${SERVER}/@team`, inviteCode: CODE });
  });
});

describe("잘린 초대", () => {
  it("초대가 드나드는 자리에서 코드가 빠졌거나 모양이 아니면 잘렸다고 말한다", () => {
    for (const address of [
      `${SERVER}/join`,
      `${SERVER}/join/`,
      `${SERVER}/join?code=`,
      `${SERVER}/join?code=${CODE.slice(0, 12)}`,
      `${SERVER}/?code=${CODE.slice(0, 21)}`,
      `${SERVER}/join?code=${"a".repeat(87)}`,
      "oort://join",
      "momo://join?utm=mail",
    ]) {
      expect(readInviteAddress(address), address).toEqual({ kind: "incomplete" });
      expect(classifyEntry(address), address).toEqual({ kind: "invalid", message: { key: "auth.entry.incompleteInvite" } });
    }
  });

  it("다른 길의 code=와 서버 주소, 기기 연결은 초대가 아니다", () => {
    for (const address of [
      SERVER,
      `${SERVER}/docs?code=1`,
      `${SERVER}/joined?code=1`,
      `${SERVER}/join/team`,
      `oort://link?server=${encodeURIComponent(SERVER)}&token=x`,
      "oort://desktop-login?request=x",
      "ftp://oort.example/join",
      "초대",
      "",
    ]) {
      expect(readInviteAddress(address), address).toBeNull();
    }
    // 서버만 알려 주는 링크는 그대로 서버 주소다. 코드가 빠진 초대이기도 해서 스캐너는 「온전하지 않다」고 말할 수 있다.
    const bare = `oort://join?server=${encodeURIComponent(SERVER)}`;
    expect(classifyEntry(bare)).toEqual({ kind: "server", base: SERVER });
    expect(readInviteAddress(bare)).toEqual({ kind: "incomplete" });
  });
});
