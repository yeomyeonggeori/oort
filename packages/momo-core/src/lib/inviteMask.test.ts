import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../i18n/generated/ko-KR";
import { classifyEntry } from "../features/auth/entryInput";
import { readInviteAddress } from "../features/auth/inviteAddress";
import { ENTRY_CLASSIFY_SAMPLES } from "../testkit/entryInputSamples";
import { readInviteShapes } from "../testkit/inviteShapes";
import { createMessageCopy } from "../testkit";
import { addressHoldsCredential, addressIsInvite, INVITE_MARK_KEY, inviteCodesIn, maskInvites } from "./inviteMask";

// 서버의 `invite_link.rs`와 같은 사례로 견준다. 값은 모두 지어낸 것이고, 자격은 실행 때 조립한다(비밀 스캐너가 이력째 잡는다).
const shapes = await readInviteShapes();
const MARK = shapes.placeholder;
const copyOf = (text: string) => maskInvites(text, () => MARK);
const CODE = "Ab3-_xYz0123456789abcd";
const credential = (name: string) => ["momo_" + name + "_v1", "00000000-0000-7000-8000-000000000001", "Zq7-_kW2m".repeat(5).slice(0, 43)].join(".");

describe("글의 사본에서 초대 코드 가리기 (ADR-0243 D12)", () => {
  it("사례 파일이 비어 있지 않고, 한국어의 말은 서버의 사본과 글자까지 같다", () => {
    expect(createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog })(INVITE_MARK_KEY)).toBe(MARK);
    expect(shapes.masked.length).toBeGreaterThanOrEqual(36 * 3);
    expect(shapes.kept.length).toBeGreaterThanOrEqual(9 * 3);
  });

  it.each(shapes.masked.map((shape) => [`${shape.name} (${shape.code.length})`, shape] as const))("%s", (_, { text, copy }) => {
    expect(copyOf(text)).toBe(copy);
    // 다른 말 사이에서도 같고, 공백과 줄은 그대로다.
    expect(copyOf(`앞말 ${text}\n뒷말`)).toBe(`앞말 ${copy}\n뒷말`);
  });

  it.each(shapes.kept.map((shape) => [`${shape.name} (${shape.code.length})`, shape] as const))("그대로 둔다: %s", (_, { text }) => {
    expect(copyOf(text)).toBe(text);
    expect(inviteCodesIn(text)).toEqual([]);
    expect(addressIsInvite(text)).toBe(false);
  });

  // 가리는 쪽은 읽는 쪽보다 좁을 수 없다: 앱이 초대로 읽는 글의 사본에 코드가 남으면 안 된다.
  it("한 칸 입력이 초대로 읽는 표본의 사본에는 코드가 없다", () => {
    let read = 0;
    for (const [label, text, kind, extra] of ENTRY_CLASSIFY_SAMPLES) {
      // 코드만 적은 글은 글만 보고는 초대인지 알 수 없다(서버도 같다).
      if (kind !== "invite" || text === extra?.inviteCode) continue;
      expect(classifyEntry(text).kind, label).toBe("invite");
      expect(copyOf(text), label).not.toContain(extra?.inviteCode ?? "?");
      expect(copyOf(text), label).toContain(MARK);
      read += 1;
    }
    expect(read).toBeGreaterThanOrEqual(12);
  });

  it("아무도 못 보는 글자는 코드를 숨겨 주지 않는다", () => {
    const hidden = [[0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]].flatMap(([from = 0, to = 0]) =>
      Array.from({ length: to - from + 1 }, (_, n) => String.fromCharCode(from + n))
    );
    expect(hidden).toHaveLength(5 + 5 + 10 + 1);
    const tail = `?code=${CODE}`;
    for (const one of hidden) {
      for (let at = 0; at < tail.length; at += 1) {
        expect(copyOf(`https://oort.example/${tail.slice(0, at)}${one}${tail.slice(at)}`), `${one.charCodeAt(0)} ${at}`).toBe(MARK);
      }
    }
  });

  it("join? 주소는 코드가 짧아도 초대이고, 코드가 온전한 UTF-8이 아닌 글자 옆에 서도 읽는다", () => {
    for (const text of ["https://x.example/join?code=Ab3-_xQ7", "momo:join?code=Ab3", "https://x.example/JOIN/?from=a&CODE=Ab3", `https://x.example/?v=%FF&code=${CODE}`, `https://x.example/?code=${CODE.slice(0, 9)}%E2%80%8B%${CODE.charCodeAt(9).toString(16)}${CODE.slice(10)}%E2%FF`]) {
      expect(copyOf(`들어와요 ${text} 감사해요`), text).toBe(`들어와요 ${MARK} 감사해요`);
    }
    // 짧은 코드는 보통 낱말일 수 있다: 다른 낱말에서 찾아 가리지 않는다.
    expect(copyOf("https://x.example/join?code=3 방 3개")).toBe(`${MARK} 방 3개`);
  });

  it("감싼 만큼 겹쳐 바꿔 쓴 링크도 세 겹까지 푼다", () => {
    let link = `https://x.example/?code=${CODE}`;
    for (let turn = 0; turn < 3; turn += 1) {
      link = encodeURIComponent(link);
      expect(copyOf(`https://go.example/r?to=${link} 열어 보세요`), link).toBe(`${MARK} 열어 보세요`);
    }
  });

  it("oort 자격과 그 비밀이 다시 적힌 낱말도 가리고, 무엇이 있었는지 가려 말한다", () => {
    const one = credential("ainv");
    const secret = one.slice(one.lastIndexOf(".") + 1);
    const said = (text: string) => maskInvites(text, (kind) => `<${kind}>`);
    expect(said(`https://x.example/v1/agent-invites/1#${one} 코드 ${secret}, 끝`)).toBe("<credential> 코드 <credential> 끝");
    expect(said(encodeURIComponent(`#${one}`))).toBe("<credential>");
    // 자판은 문장의 첫 글자를 대문자로 바꾼다.
    expect(said(`M${one.slice(1)}`)).toBe("<credential>");
    expect(said(`https://x.example/join?code=${CODE} ${CODE}`)).toBe("<invite> <invite>");
    expect(said("momo_logo_v2.png 올렸어요")).toBe("momo_logo_v2.png 올렸어요");
  });

  it("이제 글에 없는 링크의 코드도, 아는 코드면 가린다", () => {
    const known = inviteCodesIn(`https://x.example/?code=${CODE}`);
    expect(known).toEqual([{ kind: "invite", code: CODE }]);
    expect(maskInvites(`초대 코드: ${CODE}.`, () => MARK, known)).toBe(`초대 코드: ${MARK}`);
    expect(maskInvites(`초대 코드: ${CODE}.`, () => MARK)).toBe(`초대 코드: ${CODE}.`);
  });

  it("대문자로 바꾸면 길이가 달라지는 글자 뒤에서도 자리가 어긋나지 않는다", () => {
    const one = credential("agent");
    expect(copyOf(`İİİ${one}İ 끝`)).toBe(`${MARK} 끝`);
    expect(inviteCodesIn(`İİİ${one}`)).toEqual([{ kind: "credential", code: one.slice(one.lastIndexOf(".") + 1) }]);
  });

  it("긴 글도 한 번에 읽는다", () => {
    const long = `${"code=%25 momo_ join? ".repeat(20_000)}https://x.example/?code=${CODE}`;
    const started = performance.now();
    expect(copyOf(long).endsWith(MARK)).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("링크 미리 보기가 주소 하나를 두고 묻는 것", () => {
  it("초대인 주소를 초대로 안다", () => {
    const addresses = shapes.masked.filter(({ text }) => !/\s/.test(text.replace("\uFEFF", "")));
    expect(addresses.length).toBeGreaterThanOrEqual(60);
    for (const { name, text } of addresses) expect(addressIsInvite(text), name).toBe(true);
    // 읽는 함수가 초대라고 하는 것은 모두 초대다.
    for (const { name, text } of addresses) {
      if (readInviteAddress(text)?.kind === "invite") expect(addressIsInvite(text), name).toBe(true);
    }
  });

  it("자격이 든 주소를 안다: 그대로, 백분율로, 다른 주소 안에서", () => {
    const address = `https://x.example/v1/agent-invites/1#${credential("ainv")}`;
    for (const one of [address, address.replace("#", "%23"), `https://go.example/r?to=${encodeURIComponent(address)}`]) {
      expect(addressHoldsCredential(one), one).toBe(true);
      expect(addressIsInvite(one), one).toBe(false);
    }
    expect(addressHoldsCredential("https://x.example/momo_logo_v2.png")).toBe(false);
  });
});
