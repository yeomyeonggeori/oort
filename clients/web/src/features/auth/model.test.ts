import { describe, expect, it } from "vitest";
import {
  ApiError,
  displayNameFromEmail,
  handleFromEmail,
  normalizeEmail,
} from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { normalizeServerUrl } from "@/lib/serverBase";
import { resolveSpikeRealtimeUrl } from "@/lib/realtime";
import {
  parseJoinDeepLink,
  parseJoinFromPageUrl,
  urlWithoutJoinParams,
} from "@momo/core/features/auth/deepLink";
import { discoveredServers } from "./discovery";
import {
  joinFailureBelongsOnGateway,
  joinFailureCopy,
  prefillFocus,
  signInFailureCopy,
} from "@momo/core/features/auth/connectModel";
import { failureMessageText, type FailureMessage } from "@momo/core/features/auth/failureMessage";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";

// 문장은 사전(`auth.json`)에 있다(#6064). 시험은 제품과 같은 한국어 생성물로 풀어 예전 한국어를 그대로 단정한다.
const { formatMessage } = createLocaleService({
  ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
  catalog: koCatalog,
});
const msg = (failure: { message: FailureMessage }): string =>
  failureMessageText(formatMessage, failure.message);

// The connect surface is mostly decisions about untrusted text: a URL someone
// typed, a link someone forwarded, a service record a shell reported. Those are
// the parts pinned here; the DOM half is exercised by the browser smoke.

describe("server URL validation", () => {
  it("keeps an explicit http base, port and all", () => {
    expect(normalizeServerUrl("http://macbook.local:28000")).toEqual({
      ok: true,
      base: "http://macbook.local:28000",
    });
  });

  it("reads a bare host as https rather than downgrading it to http", () => {
    expect(normalizeServerUrl("momo.example.com")).toEqual({
      ok: true,
      base: "https://momo.example.com",
    });
  });

  it("trims whitespace and the trailing slash so /v1 concatenates cleanly", () => {
    expect(normalizeServerUrl("  https://momo.example.com/  ")).toEqual({
      ok: true,
      base: "https://momo.example.com",
    });
  });

  it("keeps a reverse-proxy path prefix", () => {
    expect(normalizeServerUrl("https://team.example.com/momo/")).toEqual({
      ok: true,
      base: "https://team.example.com/momo",
    });
  });

  it("drops a query and fragment nobody meant to send to /v1", () => {
    expect(normalizeServerUrl("https://momo.example.com/?a=b#c")).toEqual({
      ok: true,
      base: "https://momo.example.com",
    });
  });

  it("rejects a non-http scheme with what to do instead", () => {
    const result = normalizeServerUrl("ws://momo.example.com");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("http://");
  });

  it("rejects an empty address", () => {
    expect(normalizeServerUrl("   ").ok).toBe(false);
  });

  it("rejects a scheme with no host", () => {
    expect(normalizeServerUrl("https://").ok).toBe(false);
  });
});

describe("oort://join deep link", () => {
  it("parses the canonical link, percent-decoding the server", () => {
    expect(
      parseJoinDeepLink(
        "oort://join?server=https%3A%2F%2Fapi.example.com&code=Ab3-_x"
      )
    ).toEqual({ serverUrl: "https://api.example.com", inviteCode: "Ab3-_x" });
  });

  it("does not care about parameter order and ignores unknown parameters", () => {
    expect(
      parseJoinDeepLink(
        "oort://join?code=abc&utm=mail&server=http%3A%2F%2Fmacbook.local%3A28180"
      )
    ).toEqual({
      serverUrl: "http://macbook.local:28180",
      inviteCode: "abc",
    });
  });

  it("accepts the authority-less form the mac parser also accepts", () => {
    expect(parseJoinDeepLink("oort:join?code=abc")).toEqual({
      serverUrl: "",
      inviteCode: "abc",
    });
  });

  it("keeps the code when the link's server is unusable", () => {
    expect(parseJoinDeepLink("oort://join?server=not%20a%20url&code=abc")).toEqual(
      { serverUrl: "", inviteCode: "abc" }
    );
  });

  it("ignores another scheme, another action, and an empty link", () => {
    expect(parseJoinDeepLink("https://join?code=abc")).toBeNull();
    expect(parseJoinDeepLink("oort://open?code=abc")).toBeNull();
    expect(parseJoinDeepLink("oort://join")).toBeNull();
    expect(parseJoinDeepLink("not a url")).toBeNull();
  });

  // goal B13: the scheme moved momo -> oort, and the OLD one is still accepted
  // on purpose. An invite is handed over out of band and stays valid for days;
  // a link that was correct when it was sent must not stop opening because the
  // product was renamed in between. Deleting either half of this test is what
  // that regression looks like.
  it("still opens a link minted under the old momo:// scheme", () => {
    expect(
      parseJoinDeepLink(
        "momo://join?server=https%3A%2F%2Fapi.example.com&code=Ab3-_x"
      )
    ).toEqual({ serverUrl: "https://api.example.com", inviteCode: "Ab3-_x" });
    expect(parseJoinDeepLink("momo:join?code=abc")).toEqual({
      serverUrl: "",
      inviteCode: "abc",
    });
  });
});

describe("browser deep-link fallback", () => {
  // ADR-0243 D1: the page's own host is the server. A `server` that came along on
  // the address (or inside a wrapped link) would send the code somewhere the
  // address bar does not say.
  it("reads the code off the page query and not the server that came along", () => {
    expect(
      parseJoinFromPageUrl(
        "https://momo.example.com/join?server=https%3A%2F%2Fapi.example.com&code=abc"
      )
    ).toEqual({ serverUrl: "", inviteCode: "abc" });
  });

  it("takes only the code out of a whole oort:// link passed as ?join=", () => {
    expect(
      parseJoinFromPageUrl(
        "https://momo.example.com/?join=oort%3A%2F%2Fjoin%3Fserver%3Dhttps%253A%252F%252Fapi.example.com%26code%3Dabc"
      )
    ).toEqual({ serverUrl: "", inviteCode: "abc" });
  });

  it("reads the hash query the router leaves behind", () => {
    expect(
      parseJoinFromPageUrl("https://momo.example.com/#/?code=abc")
    ).toEqual({ serverUrl: "", inviteCode: "abc" });
    // 「웹에서 참여」 on the invite page (ADR-0243 D9).
    expect(
      parseJoinFromPageUrl("https://momo.example.com/#join?code=abc")
    ).toEqual({ serverUrl: "", inviteCode: "abc" });
  });

  it("stays out of the way of an ordinary page URL", () => {
    expect(parseJoinFromPageUrl("http://127.0.0.1:5173/?stress=40")).toBeNull();
    expect(parseJoinFromPageUrl("http://127.0.0.1:5173/#/c/abc")).toBeNull();
  });

  it("strips the invite parameters and leaves everything else alone", () => {
    expect(
      urlWithoutJoinParams(
        "https://momo.example.com/?stress=40&code=secret&server=https%3A%2F%2Fapi.example.com#/inbox?code=secret&tab=all"
      )
    ).toBe("https://momo.example.com/?stress=40#/inbox?tab=all");
  });
});

describe("LAN discovery decisions", () => {
  it("offers a sighting whose advertised base is a usable http(s) URL", () => {
    expect(
      discoveredServers([
        { instanceName: "momo", baseUrl: "http://macbook.local:28000" },
      ])
    ).toEqual([
      { base: "http://macbook.local:28000", displayHost: "macbook.local:28000" },
    ]);
  });

  it("prefers the label the shell reported over one derived from the URL", () => {
    expect(
      discoveredServers([
        {
          baseUrl: "http://macbook.local:28000",
          displayHost: "MacBook-Pro-2.local:28000",
        },
      ])[0].displayHost
    ).toBe("MacBook-Pro-2.local:28000");
  });

  it("dedupes by base and preserves discovery order", () => {
    expect(
      discoveredServers([
        { baseUrl: "http://a.local:28000" },
        { baseUrl: "http://b.local:28000" },
        { baseUrl: "http://a.local:28000" },
      ]).map((server) => server.base)
    ).toEqual(["http://a.local:28000", "http://b.local:28000"]);
  });

  it("stays silent rather than guessing an address it was not told", () => {
    expect(
      discoveredServers([
        { instanceName: "momo", displayHost: "macbook.local:28000" },
        { baseUrl: "ftp://macbook.local" },
        { baseUrl: "   " },
        {},
      ])
    ).toEqual([]);
  });

  it("drops the port from the label when it is the scheme default", () => {
    expect(
      discoveredServers([{ baseUrl: "https://momo.example.com" }])[0].displayHost
    ).toBe("momo.example.com");
  });
});

describe("realtime address resolution (ADR-0110 boundary)", () => {
  const ws = "ws://macbook.local:28001/connection/websocket";

  it("rewrites a .local host only while the REST base is loopback", () => {
    expect(resolveSpikeRealtimeUrl(ws, { pageHost: "127.0.0.1", base: "" })).toBe(
      "ws://127.0.0.1:28001/connection/websocket"
    );
  });

  it("leaves the login address verbatim for a remote server", () => {
    expect(
      resolveSpikeRealtimeUrl(ws, {
        pageHost: "127.0.0.1",
        base: "https://api.example.com",
      })
    ).toBe(ws);
  });

  it("does not read the Tauri shell's own localhost origin as local dev", () => {
    expect(
      resolveSpikeRealtimeUrl(ws, {
        pageHost: "localhost",
        base: "http://192.168.0.9:28000",
      })
    ).toBe(ws);
  });

  it("leaves an already-loopback address and a malformed one alone", () => {
    const loopback = "ws://127.0.0.1:28001/connection/websocket";
    expect(
      resolveSpikeRealtimeUrl(loopback, { pageHost: "127.0.0.1", base: "" })
    ).toBe(loopback);
    expect(
      resolveSpikeRealtimeUrl("not a url", { pageHost: "127.0.0.1", base: "" })
    ).toBe("not a url");
  });
});

describe("prefill focus", () => {
  const filled = {
    serverUrl: "https://api.example.com",
    email: "jihu@example.com",
    password: "pw",
    requiresServer: true,
  };

  it("lands on the first field the link could not fill", () => {
    expect(prefillFocus({ ...filled, email: "", password: "" })).toBe("email");
    expect(prefillFocus({ ...filled, password: "" })).toBe("password");
  });

  it("asks for a server first only where same-origin is not an option", () => {
    expect(prefillFocus({ ...filled, serverUrl: "" })).toBe("server");
    expect(
      prefillFocus({ ...filled, serverUrl: "", requiresServer: false })
    ).toBe("code");
  });
});

describe("failure copy", () => {
  it("splits the two meanings each invite status carries", () => {
    expect(msg(joinFailureCopy(new ApiError(410, "invite expired")))).toContain(
      "만료"
    );
    expect(msg(joinFailureCopy(new ApiError(410, "invite revoked")))).toContain(
      "회수"
    );
    expect(
      msg(joinFailureCopy(new ApiError(409, "invite exhausted")))
    ).toContain("사용 횟수");
  });

  it("sends an already-redeemed invite to the sign-in path", () => {
    const failure = joinFailureCopy(
      new ApiError(409, "invite already redeemed for this email")
    );
    expect(failure.suggestSignIn).toBe(true);
    expect(failure.onGateway).toBe(true);
  });

  it("marks invite-code statuses as S1 failures and leaves the rest on S2", () => {
    for (const status of [403, 404, 409, 410]) {
      const err = new ApiError(status, "invite");
      expect(joinFailureBelongsOnGateway(err)).toBe(true);
      expect(joinFailureCopy(err).onGateway).toBe(true);
    }
    expect(joinFailureBelongsOnGateway(new ApiError(401, "invalid"))).toBe(
      false
    );
    expect(joinFailureCopy(new ApiError(401, "invalid")).onGateway).toBeUndefined();
    expect(
      joinFailureCopy(new NetworkError("unreachable", 15_000)).onGateway
    ).toBeUndefined();
  });

  // Guest invites are paused (ADR-0128 D1 / ADR-0219 GS-0): the server refuses a guest
  // code with a 400 that names itself. It is a verdict on the code, so it is shown
  // beside the code field; it must not be mistaken for a field-shape 400 (which stays
  // on the account step), and it must not tell the person to ask for a new link,
  // because no new guest link can be made.
  it("shows a paused guest code beside the code field, without asking for a new link", () => {
    const paused = new ApiError(
      400,
      "guest invites are paused until channel-scoped invites are available",
      "guest_invites_paused"
    );
    expect(joinFailureBelongsOnGateway(paused)).toBe(true);
    const failure = joinFailureCopy(paused);
    expect(failure.onGateway).toBe(true);
    expect(failure.suggestSignIn).toBe(false);
    expect(failure.retryable).toBe(false);
    expect(msg(failure)).toContain("게스트 초대");
    expect(msg(failure)).toContain("멈춰");
    expect(msg(failure)).not.toContain("새 초대 링크");
    // The bare 400 and a 400 with some other code stay where they were.
    expect(joinFailureBelongsOnGateway(new ApiError(400, "invite code is invalid"))).toBe(false);
    expect(
      joinFailureBelongsOnGateway(new ApiError(400, "nope", "some_other_code"))
    ).toBe(false);
    expect(joinFailureCopy(new ApiError(400, "invite code is invalid")).onGateway).toBeUndefined();
  });

  // ADR-0215 D2 (#4593): the join password is held to the same new-password rule
  // as the claim screen's, and the server names the rule it broke. Before this a
  // 400 fell to the generic line and sent the person to ask an admin for a new
  // invite, when the invite was fine and the fix was the field they had typed.
  it("tells a join password the rule it broke, on the account step", () => {
    const short = joinFailureCopy(
      new ApiError(
        400,
        "password must be at least 10 characters",
        "password_too_short"
      )
    );
    expect(msg(short)).toContain("10자 이상");
    expect(msg(short)).not.toContain("초대");
    expect(short.onGateway).toBeUndefined();
    expect(short.retryable).toBe(false);
    expect(short.suggestSignIn).toBe(false);

    const long = joinFailureCopy(
      new ApiError(
        400,
        "password must be at most 72 bytes in UTF-8",
        "password_too_long"
      )
    );
    expect(msg(long)).toContain("72바이트");
    expect(msg(long)).toContain("한글은 한 자에 3바이트");
    expect(msg(long)).not.toContain("초대");
    expect(long.onGateway).toBeUndefined();
    expect(long.retryable).toBe(false);
  });

  it("keeps the generic join line for a 400 that names no password rule", () => {
    const generic = "요청을 처리하지 못했어요";
    // No code (an empty password, or any 400 older than the named rules).
    expect(
      msg(joinFailureCopy(new ApiError(400, "password is required")))
    ).toContain(generic);
    // A code this screen does not know must not borrow another rule's sentence.
    expect(
      msg(joinFailureCopy(
        new ApiError(
          400,
          "password must not contain a NUL character",
          "password_invalid_char"
        )
      ))
    ).toContain(generic);
    // A rule code on another status is not a password refusal.
    expect(
      msg(joinFailureCopy(new ApiError(429, "rate limit", "password_too_short")))
    ).toContain("잠시");
    const gateway = joinFailureCopy(
      new ApiError(404, "invite not found", "password_too_long")
    );
    expect(msg(gateway)).toContain("쓸 수 없는 초대 코드");
    expect(gateway.onGateway).toBe(true);
  });

  it("never shows a raw transport failure as an invite verdict", () => {
    const unreachable = new NetworkError("unreachable", 15_000);
    expect(msg(joinFailureCopy(unreachable))).toContain("서버에 닿지 못했어요");
    expect(msg(signInFailureCopy(unreachable))).toContain(
      "서버에 닿지 못했어요"
    );
    // A body that is not JSON is a client-side fault, not a verdict either.
    expect(msg(signInFailureCopy(new SyntaxError("bad json")))).toContain(
      "서버 응답을 읽지 못했어요"
    );
  });

  it("offers a retry only where sending the same thing again could work", () => {
    // Nothing answered: the input is fine, the address or the network is not.
    expect(signInFailureCopy(new NetworkError("timeout", 15_000)).retryable).toBe(
      true
    );
    expect(signInFailureCopy(new ApiError(500, "boom")).retryable).toBe(true);
    // A rejected password is corrected in the field, not by pressing again.
    expect(signInFailureCopy(new ApiError(401, "invalid")).retryable).toBe(false);
    expect(joinFailureCopy(new ApiError(410, "invite expired")).retryable).toBe(
      false
    );
  });

  it("names which absence happened, because the next move differs", () => {
    expect(msg(signInFailureCopy(new NetworkError("timeout", 15_000)))).toContain(
      "15초"
    );
  });

  it("rewords every sign-in status, including the ones nothing claims", () => {
    expect(msg(signInFailureCopy(new ApiError(401, "invalid credentials")))).toBe(
      "이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요."
    );
    // A suspended account is not a wrong password, and the next move is a
    // person rather than the keyboard.
    expect(msg(signInFailureCopy(new ApiError(403, "member is suspended")))).toContain(
      "관리자"
    );
    // Rate-limited sign-in keeps its own wait sentence (ADR-0227 D9 #6493).
    const rateLimited = signInFailureCopy(new ApiError(429, "too many attempts"));
    expect(msg(rateLimited)).toBe("시도가 너무 많아요. 잠시 뒤에 다시 해 보세요.");
    expect(rateLimited.retryable).toBe(false);
  });

  // goal B13 R2 High 1 & ADR-0227 D9 (#6493): the server refuses a workspace
  // whose shape is neither a name nor an ID. The refusal names both shapes and
  // says how to get past it. #6555: the way past it (leave the field empty)
  // is the default-workspace hint printed under the field, shown together with
  // this refusal — not repeated inside it, so the form says it exactly once.
  it("translates the workspace refusal and says how to get past it", () => {
    const copy = signInFailureCopy(
      new ApiError(
        400,
        "workspace must be a workspace id (uuid) or a workspace name, or omitted to use the default workspace"
      )
    );
    expect(msg(copy)).toContain("이름 또는 ID 형식");
    expect(msg(copy)).not.toContain("워크스페이스 ID 형식");
    expect(copy.message.key).toBe("auth.signIn.workspaceIdFormat");
    expect(msg(copy)).not.toContain("비워 두면");
    // The way past it lives in the paired hint, which must keep saying it.
    expect(formatMessage("auth.signIn.defaultWorkspaceHint")).toContain("비워 두면");
    expect(copy.retryable).toBe(false);
    expect(/[a-z]{4,}/.test(msg(copy))).toBe(false);
    // A 400 that is NOT about the workspace must not borrow that sentence.
    expect(
      msg(signInFailureCopy(new ApiError(400, "body shape rejected")))
    ).not.toContain("비워 두면");
  });

  // goal B13 (QA M/L): the login form used to print the server's own English
  // sentence for any status the mapping did not claim — this test asserted
  // exactly that ("boom"). The raw string belongs in the network tab, not under
  // the password field of the first screen anyone sees.
  it("never puts a raw server string in front of the person signing in", () => {
    for (const failure of [
      new ApiError(500, "boom"),
      new ApiError(418, "server is a teapot"),
      new ApiError(400, "invalid workspace"),
    ]) {
      const message = msg(signInFailureCopy(failure));
      expect(message).not.toContain(failure.message);
      expect(/[a-z]{4,}/.test(message)).toBe(false);
    }
    // …and the same on the invite side, whose doc comment already promised it.
    const join = msg(joinFailureCopy(new ApiError(500, "boom")));
    expect(join).not.toContain("boom");
  });
});

describe("identity derived from an email (mac client parity)", () => {
  it("title-cases the dotted local part", () => {
    expect(displayNameFromEmail("ji.hu@example.com")).toBe("Ji Hu");
    expect(handleFromEmail("Ji.Hu@example.com")).toBe("ji-hu");
  });

  it("never produces an empty handle", () => {
    expect(handleFromEmail("...@example.com")).toBe("oort-user");
  });

  // #1248. The join derives the display name from the NORMALISED address, so the
  // name matches the row the server writes instead of shouting back whatever
  // caps lock was doing.
  it("names the account after the address the server will store", () => {
    expect(normalizeEmail("  JI.HU@Example.COM\t")).toBe("ji.hu@example.com");
    expect(displayNameFromEmail(normalizeEmail("JI.HU@Example.COM"))).toBe("Ji Hu");
  });
});
