import { ApiError } from "../../lib/api";
import { NetworkError, networkErrorRef } from "../../lib/http";
import { GUEST_INVITES_PAUSED_CODE } from "../settings/model";
import type { FailureMessage } from "./failureMessage";
import { passwordRuleCopy } from "./passwordRuleCopy";

// =============================================================================
// Connect-screen decisions, kept out of the component so they can be tested
// without a DOM: which field to land on after a deep link, and what an invite
// failure actually says.
// =============================================================================

export type ConnectMode = "signIn" | "join";

export type ConnectField = "server" | "email" | "password" | "code";

/**
 * 로그인 칸 둘이 암호 관리자(iOS 암호 자동 채움)에게 하는 말 (#4669). 값은 RN `textContentType`의
 * 낱말과 같다. 이메일 칸은 `username`이어야 짝 암호를 같이 채우고(`emailAddress`는 연락처 메일을
 * 제안한다), 비밀번호 칸은 로그인에서는 저장된 암호를 찾는 `password`, 새 암호를 정하는 가입에서는
 * 강한 암호를 제안하는 `newPassword`다. 문구가 아니라 시스템에 건네는 표지라서 코어에 둔다.
 */
export const EMAIL_AUTOFILL_HINT = "username";

export function passwordAutofillHint(mode: ConnectMode): "password" | "newPassword" {
  return mode === "join" ? "newPassword" : "password";
}

/** HTTP statuses whose copy is about the invite code, not the password. */
const INVITE_CODE_STATUSES = new Set([403, 404, 409, 410]);

/**
 * The server turns a guest code away with a 400 that names itself (guest invites
 * are paused, ADR-0128 D1 / ADR-0219 GS-0). It is a verdict on the code, not on
 * the form, so it is told apart by its `error.code` and not by the bare 400,
 * which also carries field-shape refusals.
 */
function isGuestInvitePaused(cause: unknown): boolean {
  return (
    cause instanceof ApiError &&
    cause.status === 400 &&
    cause.code === GUEST_INVITES_PAUSED_CODE
  );
}

/**
 * Join failures that belong on S1 with the code field, not on S2 (which has
 * no code field). Password / transport / 5xx stay on the account step.
 */
export function joinFailureBelongsOnGateway(cause: unknown): boolean {
  return (
    (cause instanceof ApiError && INVITE_CODE_STATUSES.has(cause.status)) ||
    isGuestInvitePaused(cause)
  );
}

/**
 * Where the cursor goes after a deep link filled what it could. The link
 * carries server and code, so the person should land on the first thing still
 * missing rather than at the top of a form that is already half done (same rule
 * as the mac chooser's `deepLinkPrefillFocus`).
 */
export function prefillFocus(form: {
  serverUrl: string;
  email: string;
  password: string;
  requiresServer: boolean;
}): ConnectField {
  if (form.requiresServer && form.serverUrl.trim() === "") return "server";
  if (form.email.trim() === "") return "email";
  if (form.password === "") return "password";
  return "code";
}

/** A failure the connect screen can state plainly, with what to do next. */
export interface ConnectFailure {
  /** 사전의 문장(`auth.*`) 또는 전송 오류가 들고 온 글. 화면이 `failureMessageText`로 푼다. */
  message: FailureMessage;
  /**
   * Invite-code verdicts (404/409/410/403) render on S1 next to the code
   * field. Password and transport failures stay on S2.
   */
  onGateway?: boolean;
  /**
   * The invite itself has ended, for whoever holds it: expired, revoked, used up,
   * its role paused, or not there at all. The screen says so above the reason and
   * leaves what was typed alone (ADR-0243 D9). Refusals about the person (403, a
   * taken email) are not this: the same invite may still let somebody else in.
   */
  inviteOver?: boolean;
  /** The invite is spent or wrong, and signing in is the way forward. */
  suggestSignIn: boolean;
  /**
   * Pressing again with the SAME input could work: nothing answered, or the
   * server answered with its own fault. A rejected password or a spent invite
   * is not retryable — the input has to change first — so the error offers no
   * retry there and the person edits the field instead.
   */
  retryable: boolean;
}

/**
 * The transport never got an answer (MOMO-609). `NetworkError` already carries
 * user-facing copy that names which of the two happened — the deadline blew, or
 * the address answered nothing — so it is passed through rather than flattened
 * into one sentence that fits neither.
 */
function transportFailure(cause: unknown): ConnectFailure | null {
  if (cause instanceof NetworkError) {
    return { message: networkErrorRef(cause), suggestSignIn: false, retryable: true };
  }
  if (cause instanceof ApiError) return null;
  // Anything else reaching here is a client-side fault (a malformed response
  // body, say). It still ends the busy state with something actionable.
  return {
    message: { key: "auth.failure.unreadableResponse" },
    suggestSignIn: false,
    retryable: true,
  };
}

/**
 * Invite failures to distinct copy. The HTTP status is the canonical split in
 * the spec (404 invalid, 409 spent or already redeemed, 410 expired or revoked,
 * 403 not eligible) and the server's stable English message splits the two
 * statuses that carry two meanings. An unrecognised message falls back to the
 * per-status copy, never to a raw English string in front of the user.
 */
export function joinFailureCopy(cause: unknown): ConnectFailure {
  const copied = joinFailureCopyBody(cause);
  if (joinFailureBelongsOnGateway(cause)) {
    return { ...copied, onGateway: true, inviteOver: isInviteOver(cause) };
  }
  return copied;
}

/** The server's list of ended invites (`InviteEnd`), read off the answers it gives for them. */
function isInviteOver(cause: unknown): boolean {
  if (isGuestInvitePaused(cause)) return true;
  if (!(cause instanceof ApiError)) return false;
  return (
    cause.status === 404 ||
    cause.status === 410 ||
    (cause.status === 409 && cause.message.toLowerCase().includes("exhausted"))
  );
}

function joinFailureCopyBody(cause: unknown): ConnectFailure {
  const transport = transportFailure(cause);
  if (transport) return transport;
  const failure = cause as ApiError;
  // ADR-0215 D2 (#4593): the join password is held to the same new-password rule
  // as the claim screen's, and the server names the rule it broke
  // (`error.code`). Say it here, on the account step where the password is, not
  // "ask an admin for a new invite": the refusal comes before the invite is read,
  // so the invite is still good and the fix is the field the person just typed.
  // A 400 that names no rule, or one this screen does not know, falls through to
  // the generic line below.
  if (failure.status === 400) {
    const rule = passwordRuleCopy(failure.code);
    if (rule) return { message: rule, suggestSignIn: false, retryable: false };
    // A guest code: there is no new link to ask for, so the sentence does not say so.
    if (isGuestInvitePaused(failure)) {
      return {
        message: { key: "auth.join.guestPaused" },
        suggestSignIn: false,
        retryable: false,
      };
    }
  }
  const detail = failure.message.toLowerCase();
  switch (failure.status) {
    case 404:
      return {
        message: { key: "auth.join.invalidCode" },
        suggestSignIn: false,
        retryable: false,
      };
    case 410:
      if (detail.includes("expired")) {
        return {
          message: { key: "auth.join.expired" },
          suggestSignIn: false,
          retryable: false,
        };
      }
      if (detail.includes("revoked")) {
        return {
          message: { key: "auth.join.revoked" },
          suggestSignIn: false,
          retryable: false,
        };
      }
      return {
        message: { key: "auth.join.unusable" },
        suggestSignIn: false,
        retryable: false,
      };
    case 409:
      if (detail.includes("already redeemed")) {
        return {
          message: { key: "auth.join.alreadyRedeemed" },
          suggestSignIn: true,
          retryable: false,
        };
      }
      if (detail.includes("exhausted")) {
        return {
          message: { key: "auth.join.exhausted" },
          suggestSignIn: false,
          retryable: false,
        };
      }
      return {
        message: { key: "auth.join.cannotJoin" },
        suggestSignIn: false,
        retryable: false,
      };
    case 403:
      return {
        message: { key: "auth.join.notPermitted" },
        suggestSignIn: false,
        retryable: false,
      };
    case 429:
      return {
        message: { key: "auth.failure.tooManyRequests" },
        suggestSignIn: false,
        retryable: false,
      };
    default:
      // goal B13 (QA M/L): this branch used to return `failure.message`, which
      // is the server's own English sentence ("invalid credentials", "member is
      // suspended"). The doc comment above already promised it never did, and
      // the promise is now true: an unmapped status says what happened in the
      // language of the form, and the raw string stays where it is useful — the
      // network tab.
      return {
        message: unmappedMessage(failure.status, "auth.join.unmapped"),
        suggestSignIn: false,
        retryable: failure.status >= 500,
      };
  }
}

/**
 * Copy for a status nothing above claimed.
 *
 * Split into its own function because both surfaces need it and because the one
 * distinction worth keeping from the raw string is the one a person can act on:
 * a 5xx is worth retrying and a 4xx is not.
 */
function unmappedMessage(
  status: number,
  clientError: "auth.join.unmapped" | "auth.signIn.unmapped"
): FailureMessage {
  return status >= 500 ? { key: "auth.failure.serverError" } : { key: clientError };
}

/**
 * Sign-in failures (ADR-0227 D9, #6493).
 *
 * 401 collapses nonexistent workspace name, non-member workspace, and wrong
 * password into one sentence (`auth.signIn.invalidCredentials`). 400 for a
 * malformed workspace shape and 429 for rate limiting each keep their own
 * sentence without probing workspace existence.
 */
export function signInFailureCopy(cause: unknown): ConnectFailure {
  const transport = transportFailure(cause);
  if (transport) return transport;
  const failure = cause as ApiError;
  if (failure.status === 401) {
    return {
      message: { key: "auth.signIn.invalidCredentials" },
      suggestSignIn: false,
      retryable: false,
    };
  }
  // goal B13 R2 High 1 & ADR-0227 D9 (#6493). The server refuses a `workspace`
  // whose shape is neither a workspace name (slug) nor a UUID. Keyed on the
  // server's stable English wording rather than bare 400, because a body-shape
  // rejection is also 400 and does not deserve this sentence.
  if (
    failure.status === 400 &&
    failure.message.toLowerCase().includes("workspace")
  ) {
    return {
      message: { key: "auth.signIn.workspaceIdFormat" },
      suggestSignIn: false,
      retryable: false,
    };
  }
  if (failure.status === 429) {
    return {
      message: { key: "auth.signIn.tooManyAttempts" },
      suggestSignIn: false,
      retryable: false,
    };
  }
  if (failure.status === 403) {
    // `PasswordLogin::Suspended` — the credential is right and the account is
    // not usable, which is a different sentence and a different next step from
    // "the password is wrong".
    return {
      message: { key: "auth.signIn.suspended" },
      suggestSignIn: false,
      retryable: false,
    };
  }
  return {
    message: unmappedMessage(failure.status, "auth.signIn.unmapped"),
    suggestSignIn: false,
    retryable: failure.status >= 500,
  };
}
