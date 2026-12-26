import {
  activateDeviceLinkSession,
  joinWithInvite,
  login,
  probeDeviceLinkAccess,
  redeemDeviceLink,
  type LoginResponse,
} from '@momo/core/lib/api';
import {
  EMAIL_AUTOFILL_HINT,
  joinFailureCopy,
  passwordAutofillHint,
  prefillFocus,
  signInFailureCopy,
  type ConnectFailure,
  type ConnectField,
  type ConnectMode,
} from '@momo/core/features/auth/connectModel';
import {
  DEVICE_LINK_EXPIRED_KEY,
  DEVICE_LINK_POLL_MS,
  DEVICE_LINK_RETRY_KEY,
  DEVICE_LINK_SAS_WAIT_KEY,
  DEVICE_LINK_SETTINGS_KEY,
  DEVICE_LINK_TTL_MS,
  DEVICE_LINK_UNREACHABLE_KEY,
  DeviceLinkFormatError,
  deviceLinkFailureCopy,
  deviceLinkSasDigits,
} from '@momo/core/features/auth/deviceLinkModel';
import {classifyEntry, classifyScan} from '@momo/core/features/auth/entryInput';
import type {DeviceLinkPrefill, JoinPrefill} from '@momo/core/features/auth/deepLink';
import {useCameraPermissions} from 'expo-camera';
import {displayNameFromEmail} from '@momo/core/lib/api';
import NetInfo from '@react-native-community/netinfo';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import {
  FailureBanner,
  NoticeBlock,
  OutlineButton,
  PrimaryButton,
  QuietButton,
  SAS_MAX_SCALE,
  Sentence,
} from '../design/atoms';
import {font, PRESSED_OPACITY, space, TOUCH_TARGET, type Palette} from '../design/tokens';
import {useKeyboardAppearance, usePalette, useStyles, useTheme} from '../design/theme';
import {
  arrivalFromDeviceLinkUrl,
  useDeviceLinkArrival,
} from '../deeplink/deviceLink';
import {fillFromInvite} from '../deeplink/joinFields';
import {takeJoinArrival, useJoinArrival} from '../deeplink/joinLink';
import {LanguageChip} from '../i18n/LanguageChip';
import {deviceLinkDevice} from '../features/deviceLink/deviceIdentity';
import {focusTextInput} from '../features/deviceLink/focusTextInput';
import {QrScannerSheet} from '../features/deviceLink/QrScannerSheet';
import {RememberEmailRow} from '../features/onboarding/RememberEmailRow';
import {ComettoGuide, OnboardingCanvas} from '../features/onboarding/ComettoGuide';
import {
  OnboardingLink,
  OnboardingLinkRow,
  OnboardingPhoneScreen,
  OnboardingSpinner,
  OnboardingTopBar,
  PHONE_OB,
  QrGlyph,
} from '../features/onboarding/OnboardingControls';
import {
  BACK_TO_ENTRY_HINT_KEY,
  CAMERA_DENIED_DETAIL_KEY,
  CAMERA_DENIED_LINE_KEY,
  ENTRY_CLAIM_UNSUPPORTED_KEY,
  ENTRY_DETAIL_KEY,
  ENTRY_PLACEHOLDER_KEY,
  ENTRY_TITLE_KEY,
  LINK_FAILED_LINE_KEY,
  noteConnectRoute,
  OFFLINE_LINE_KEY,
  phoneOnboardingDots,
  SAS_CANCEL_LABEL_KEY,
  SAS_DETAIL_KEY,
  SAS_LINE_KEY,
  SAS_MISMATCH_LABEL_KEY,
  SIGN_IN_LINE_KEY,
  WELCOME_ADDRESS_ENTRY_LABEL_KEY,
  WELCOME_LINE_KEY,
  WELCOME_QR_LABEL_KEY,
  WELCOME_TAGLINE_KEY,
} from '../features/onboarding/phoneFlow';
import {formRevealOffset, type RevealSpan} from '../lib/formReveal';
import {useReduceMotionRef} from '../lib/useReduceMotion';
import {isOnlineFromNetInfo} from '../query/queryClient';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {failureMessageText, type FailureMessage} from '@momo/core/features/auth/failureMessage';
import {SecretInput} from '../design/SecretInput';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {createMobileRememberedLogin} from '../storage/rememberedLogin';
import {
  normalizeServerUrl,
  SERVER_URL_PLACEHOLDER,
  setServerBase,
  getServerBase,
  requiresServerUrl,
} from '../storage/serverBase';

// =============================================================================
// The one screen a signed-out person sees. Three jobs behind one form: signing
// in, redeeming an invite (`oort://join?server=…&code=…`), and consuming a
// device-link voucher (`oort://link?server=…&token=…`, ADR-0180 D7).
//
// ## One flow, split into screens (#2819 OB2-13, ADR-0193 D7·D11, ADR-0185 §6)
//
// The form used to be one sheet: QR + address + code + email + password. It is
// now the same flow cut into the screens of the onboarding 2.0 mockup. Nothing
// new is asked, and every path below is one this file already had:
//
//   P1a welcome     Quiet start screen (#6728). Primary button 「QR로 로그인」
//                   requests camera permission and opens the scanner only when
//                   pressed. One small link underneath: 「주소 · 초대 링크로 들어가기」.
//                   A camera refusal turns Cometto flustered and points at the
//                   entry screen (M1 거부).
//   P1b scanner     `QrScannerSheet` (mounted only after 「QR로 로그인」).
//   entry           One-field classifier (`classifyEntry` from `@momo/core`):
//                   routes workspace addresses to M-b and invite links to M-a.
//   M2  SAS         Cometto thinking + the four digits; 취소 and 번호가 달라요 drop
//                   the voucher and return to M0. Poll, TTL 120s and the expiry
//                   banner are untouched.
//   M-b sign in     the old form in signIn mode (address + email + password).
//   M-a join        the old form in join mode, plus 「팀에서 보일 이름」. When an
//                   invite link filled the address AND the code, both show as one
//                   chip instead of two fields (desktop D1′ says the same).
//
// A `oort://join` link skips M0 (ADR-0193 D7). A device-link voucher skips it
// too (it lands on M2 or straight in the app). A session that expired opens on
// M-b: the stored address and the notice are what that person needs.
//
// M3 (알림 미리 안내, #2820) is not here: it stands after the session does, over
// the shell (`NotificationPrimer`). This file only tells it which route led
// there (`noteConnectRoute`), so its progress dots continue this row.
//
// ## Everything that decides is in the core
//
// This file has no opinion about what went wrong. `signInFailureCopy` and
// `joinFailureCopy` (`@momo/core/features/auth/connectModel`) turn a status into
// a Korean sentence, whether it is retryable, and whether the answer is "you
// already joined — sign in instead"; `normalizeServerUrl` decides what a usable
// address is and writes the rejection; `prefillFocus` decides where the cursor
// lands after a link fills what it could. The web client calls exactly these
// four, and the two screens therefore cannot drift into telling one person two
// different stories about the same 409.
//
// The previous version of this file wrote its own titles ("로그인 정보가 맞지
// 않습니다"). That was correct for a wiring proof and wrong now: two clients,
// two vocabularies, one server.
//
// ## Spike constraint 1 (#837 gate 1 case D) — every field is synchronous
//
// Each `value` below is plain local `useState`, updated inside `onChangeText`.
// Nothing routes an input value through a store, a query or the network and back.
// One `setTimeout(…, 0)` in that path was enough on a physical iPhone to sever
// the iOS IME's composition state so that jamo stopped combining entirely
// (표준 produced `ㅇㅏㄴㄴㅕㅇㅎㅏㅅㅔㅇㅛ` for 안녕하세요). The invite code and
// the server address are held to the same rule as the composer will be.
//
// ## With the keyboard up, the focused field and the button stay above it (#2678)
//
// Measured on an iPhone 13 mini (375×812, Release): with the address typed and
// the email field focused, the password field sat 26pt under the keyboard's top
// edge (468) and the 로그인 button 87pt under it. A Maestro `tapOn:
// password-input` landed on the keyboard, and the repo's login flow typed the
// password into the EMAIL field. At AX sizes a tap on the next field hit the
// keyboard outright (AX1: the email field 35pt under), and at AX5 the focused
// address field itself was 2pt under — the D6 class (ADR-0112): a control the
// keyboard reaches while the eye cannot.
//
// The viewport was right. `KeyboardAvoidingView` sized it exactly: the list's
// bottom edge stood on the keyboard's top edge (468 = 468). Its known trap —
// measuring its own frame in PARENT coordinates, see `ConversationLayout` — does
// not apply here, because this screen is the root of the tree (`App → Gate →
// ConnectScreen`) and `Screen` starts at the window's top, so parent coordinates
// ARE window coordinates. What was missing is the scroll: nothing moved the
// focused field into the viewport the keyboard left, and UIKit's own
// scroll-to-caret stops at the caret line (the password field was still 3pt
// under after it).
//
// So the form scrolls itself (`formReveal`): the focused field always, whole;
// the primary button too whenever field and button fit together, moving as
// little as possible. Everything is in content coordinates the list reports
// about itself — row `onLayout`, the list's own height, its offset — so there is
// no keyboard frame to reconcile. It runs when a field takes focus, when a row
// moves (the address hint appears on the first keystroke and pushes the rows
// below it down), when the list reports a new height, and once more when the
// keyboard has ARRIVED. The last two are both needed, and the device decided
// which covers what (the note at the `keyboardDidShow` listener).
//
// **Why not the conversation's `KeyboardPane`.** The pane only translates: it
// lifts everything by the keyboard's height, and that is right where the content
// is bottom-anchored (the newest message on the composer). Here it would carry
// the TOP of the form under the clip — the address field (y 217) would go
// 344pt up, out of sight, at the very moment it is focused. A form needs the
// viewport to shrink and the focused row scrolled in; the pane has no such
// mode, and giving it one is native work. **Why not
// `automaticallyAdjustKeyboardInsets`:** it scrolls the caret line (+15pt) into
// view, not the button, and a second thing scrolling the same list is the
// fight #2604 spent a round untangling.
//
// ## What this screen does NOT do when it succeeds
//
// It does not navigate. `login()` and `joinWithInvite()` both end in
// `coreSession().applyLogin(...)`, the session store notifies, and the gate above
// swaps the tree. A screen that also pushed a route would be a second source of
// truth for "am I signed in", and the two would disagree the first time a token
// rotation failed.
// =============================================================================

/** The form's rows: the core's four fields, the invite screen's name, and the optional workspace. */
type FormRow = ConnectField | 'name' | 'workspace';

interface Phase {
  busy: boolean;
  failure: ConnectFailure | null;
}

const IDLE: Phase = {busy: false, failure: null};

export default function ConnectScreen({
  sessionExpired = false,
}: {
  sessionExpired?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const keyboardAppearance = useKeyboardAppearance();
  const joinArrival = useJoinArrival();
  const deviceLinkArrival = useDeviceLinkArrival();

  const [mode, setMode] = useState<ConnectMode>('signIn');
  // P1a 시작('welcome') · 한 칸 입력('entry') · 로그인/참여 폼('form').
  // 확인 번호(M2)는 `sasWait`로 위에서 덮는다(#2819 · #6728).
  const [step, setStep] = useState<'welcome' | 'entry' | 'form'>(() =>
    sessionExpired ? 'form' : 'welcome',
  );
  // 폼에 들어온 경로: 한 칸을 거쳤으면 뒤로 갈 때 한 칸으로, 딥링크/만료로 바로 왔으면 P1a로 돌아간다.
  const [formOrigin, setFormOrigin] = useState<'entry' | 'direct'>('direct');
  // 한 칸 입력의 동기 로컬 상태(IME 조합 안전). 저장된 서버가 있으면 채우고, 첫 설치는 비운다.
  const [entry, setEntry] = useState(() => getServerBase() ?? '');
  // 저장된 주소가 그대로 든 칸은 사람이 친 칸이 아니다.
  const entryTyped = useRef(false);
  const [entryError, setEntryError] = useState<FailureMessage | null>(null);
  const [entryFocused, setEntryFocused] = useState(false);
  // An invite link filled the address and the code: they show as one chip.
  const [linkFilled, setLinkFilled] = useState(false);
  // Synchronous local state. See the note above before changing any of these.
  // The address is seeded from the device's stored choice: someone who signed
  // out an hour ago should not have to retype the server they self-host.
  const [serverUrl, setServerUrl] = useState(() => getServerBase() ?? '');
  // Whether the value above is the PERSON's or the device's. An invite link may
  // overwrite a stored address but never something being typed, and the two are
  // indistinguishable by looking at the string.
  const [serverTyped, setServerTyped] = useState(false);
  // 「이메일 기억하기」(#4669). 이메일은 서버 주소를 따라 채워진다: 이 서버에 기억한 이메일이 있으면 그것으로 시작하고,
  // 서버를 바꾸면 사람이 치지 않은 칸만 그 서버의 것으로 바뀐다.
  const [remembered] = useState(createMobileRememberedLogin);
  const [rememberOn, setRememberOn] = useState(() => remembered.isEnabled());
  const emailTyped = useRef(false);
  const [email, setEmail] = useState(() => remembered.recall(getServerBase() ?? '') ?? '');
  const [password, setPassword] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [codeTyped, setCodeTyped] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [phase, setPhase] = useState<Phase>(IDLE);
  const [online, setOnline] = useState(true);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [linkFailure, setLinkFailure] = useState<ConnectFailure | null>(null);
  const [sasWait, setSasWait] = useState<{
    session: LoginResponse;
    /** The server that issued `session` (`DeviceLinkRedeemResult.server`). */
    server: string;
    sas: string;
    startedAt: number;
    expired: boolean;
    unreachable: boolean;
  } | null>(null);
  const consumedLink = useRef<string | null>(null);
  const handledDeviceLink = useRef<typeof deviceLinkArrival>(null);
  // 지금 서버 칸의 값. 답을 기다린 뒤에도 그 순간의 값과 견준다.
  const serverNow = useRef(serverUrl);
  serverNow.current = serverUrl;
  // 이 화면이 새 일을 시작한 횟수(초대가 칸을 채움 · 로그인이나 참여를 보냄). 먼저 보낸 기기 연결의 늦은 답이 새 일의 서버를 되돌리지 못하게 한다.
  const turn = useRef(0);
  // P1a가 서는 것만으로 카메라를 켜거나 권한을 묻지 않는다(#6728).
  // 권한 확인과 요청은 「QR로 로그인」을 누른 바로 그때 한다.
  const [, requestCameraPermission, getCameraPermission] =
    useCameraPermissions({get: false, request: false});

  const fields = useRef<Partial<Record<FormRow, TextInput | null>>>({});
  const entryInputRef = useRef<React.ElementRef<typeof TextInput> | null>(null);
  const pendingEntryFocus = useRef(false);
  const openingScannerRef = useRef(false);
  // A focus asked for before the form is on screen (a link arriving on M0, the
  // camera-refusal fallback). Taken by the effect below once the field exists.
  const pendingFocus = useRef<FormRow | null>(null);

  // ---- the keyboard's room (#2678, header) --------------------------------
  // Refs, not state: these change on every scroll frame and every keyboard
  // travel, and nothing on screen is drawn from them.
  const scrollRef = useRef<ScrollView>(null);
  const reduceMotionRef = useReduceMotionRef();
  const room = useRef<{
    /** The list's own height — the viewport the keyboard left. */
    viewport: number;
    offset: number;
    /** Each field's row and the primary button, in content coordinates. */
    rows: Partial<Record<FormRow | 'action', RevealSpan>>;
  }>({viewport: 0, offset: 0, rows: {}});
  const focusedRef = useRef<FormRow | null>(null);
  // The same answer as state, for the focus ring only (시안 `.input.focus`).
  // Focus is a tap, not a keystroke: re-rendering here does not touch the IME.
  const [focusRow, setFocusRow] = useState<FormRow | null>(null);

  const reveal = useCallback(() => {
    const focused = focusedRef.current;
    if (focused === null) return;
    const {viewport, offset, rows} = room.current;
    const target = formRevealOffset({
      viewport,
      offset,
      field: rows[focused],
      action: rows.action,
      // The form's own row gap: the revealed block sits one row away from the
      // keyboard and from the top edge.
      margin: space.lg,
    });
    if (target === null) return;
    scrollRef.current?.scrollTo({y: target, animated: !reduceMotionRef.current});
  }, [reduceMotionRef]);

  /** Row `onLayout`s, one stable function per row. A row that moves re-reveals. */
  const rowLayout = useMemo(() => {
    const note = (key: FormRow | 'action') => (event: LayoutChangeEvent) => {
      const {y, height} = event.nativeEvent.layout;
      room.current.rows[key] = {top: y, bottom: y + height};
      reveal();
    };
    return {
      server: note('server'),
      code: note('code'),
      email: note('email'),
      password: note('password'),
      workspace: note('workspace'),
      name: note('name'),
      action: note('action'),
    };
  }, [reveal]);

  const onFormLayout = useCallback(
    (event: LayoutChangeEvent) => {
      room.current.viewport = event.nativeEvent.layout.height;
      reveal();
    },
    [reveal],
  );

  const onFormScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      room.current.offset = event.nativeEvent.contentOffset.y;
    },
    [],
  );

  const focused = useCallback(
    (field: FormRow) => {
      focusedRef.current = field;
      setFocusRow(field);
      reveal();
    },
    [reveal],
  );

  const blurred = useCallback((field: FormRow) => {
    if (focusedRef.current === field) focusedRef.current = null;
    setFocusRow(current => (current === field ? null : current));
  }, []);

  // Two moments the keyboard gives, and the device showed each one failing alone.
  //
  //   - **The list's new height** (`onFormLayout`) is the moment for a keyboard
  //     that changes IN PLACE — tapping from the address to the email field swaps
  //     the URL keyboard for the email one with no animation, and the probe saw
  //     `keyboardDidShow` arrive first and the new height (418) after it. Without
  //     this, the button stayed 10pt under.
  //   - **`keyboardDidShow`** is the moment for a keyboard that TRAVELS. The new
  //     height is final in JS as soon as it starts to move, but
  //     `KeyboardAvoidingView` animates the real frame along with it (383ms), and
  //     a `scrollTo` issued meanwhile is clamped by UIKit to the old, taller frame
  //     — a no-op whenever the form fits it (a returning person's stored address:
  //     the button stayed 60pt under). Moving to the password field makes it the
  //     common case: iOS lowers and raises the keyboard for a secure field, the
  //     reveal to 103.7 vanished into the clamp, and UIKit then scrolled only the
  //     caret in — the field's bottom on the keyboard's edge, the 로그인 button
  //     61pt under. `keyboardDidShow` comes once the frame is final and after
  //     UIKit has started that caret scroll, so this reveal is the one that stands.
  useEffect(() => {
    const arrived = Keyboard.addListener('keyboardDidShow', reveal);
    return () => arrived.remove();
  }, [reveal]);

  useEffect(() => {
    // The radio, not the server. Knowing there is no network turns a 15-second
    // deadline into an immediate, true sentence.
    const unsubscribe = NetInfo.addEventListener(state => {
      setOnline(isOnlineFromNetInfo(state));
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (step !== 'entry' || !pendingEntryFocus.current) return;
    pendingEntryFocus.current = false;
    focusTextInput(entryInputRef.current);
  });

  useEffect(() => {
    if (step !== 'form' || pendingFocus.current === null) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    focusTextInput(fields.current[target]);
  });

  useEffect(() => {
    if (entryError) {
      AccessibilityInfo.announceForAccessibility(
        failureMessageText(formatMessage, entryError),
      );
    }
  }, [entryError, formatMessage]);

  // Derived during render from the core, never stored. There is no second copy
  // of this answer to fall out of step with the field.
  const check = serverUrl.trim() === '' ? null : normalizeServerUrl(serverUrl);
  const joining = mode === 'join';

  // 서버가 바뀌면 그 서버에 기억한 이메일로 따라간다. 사람이 이메일 칸에 친 글자가 있으면 그것이 이긴다.
  const reseedBase = check?.ok === true ? check.base : null;
  useEffect(() => {
    if (emailTyped.current || reseedBase === null) return;
    setEmail(remembered.recall(reseedBase) ?? '');
  }, [reseedBase, remembered]);

  const canSubmit =
    check?.ok === true &&
    email.trim() !== '' &&
    password !== '' &&
    (!joining || inviteCode.trim() !== '') &&
    !phase.busy &&
    online;

  const onSubmit = useCallback(async () => {
    const checked = normalizeServerUrl(serverUrl);
    if (!checked.ok) {
      // The core wrote this sentence; it is shown rather than paraphrased.
      setPhase({busy: false, failure: {message: {raw: checked.message}, suggestSignIn: false, retryable: false}});
      focusTextInput(fields.current.server);
      return;
    }
    setPhase({busy: true, failure: null});
    turn.current += 1;
    // Stored BEFORE the request: the core reads the base through the host port
    // when it builds the URL — `login()` has no server argument, by design.
    setServerBase(checked.base);
    // Which row of progress dots M3 continues (#2820). Said before the request:
    // success unmounts this screen from inside `applyLogin`.
    noteConnectRoute(joining ? 'join' : 'signIn');
    try {
      if (joining) {
        await joinWithInvite(
          inviteCode.trim(),
          email.trim(),
          password,
          displayName,
        );
      } else {
        await login(email.trim(), password, workspace);
        // 로그인에 성공한 뒤에만 기억한다(오타는 남기지 않는다). 이 아래는 화면이 내려가는 중에도 한 번 돈다.
        remembered.remember(checked.base, email);
      }
      // Success is not handled here on purpose — see the header note. The
      // session store has already notified and this tree is on its way out, so
      // the busy state is simply left standing rather than cleared into a screen
      // that is about to unmount.
    } catch (error) {
      const failure = joining ? joinFailureCopy(error) : signInFailureCopy(error);
      setPhase({busy: false, failure});
      // "이미 이 초대로 가입한 계정입니다. 로그인하세요." is an instruction, so
      // the form follows it instead of leaving the person to find the toggle.
      if (failure.suggestSignIn) setMode('signIn');
      if (
        !joining &&
        'key' in failure.message &&
        failure.message.key === 'auth.signIn.workspaceIdFormat'
      ) {
        // 워크스페이스 모양 400 뒤에는 접혀 있던 칸을 펼치고 초점을 옮긴다(#6555).
        setWorkspaceOpen(true);
        pendingFocus.current = 'workspace';
      }
    }
  }, [displayName, email, inviteCode, joining, password, remembered, serverUrl, workspace]);

  // A failure is also SAID, once, when it arrives (#2678 R1) — the web banner is
  // `role="alert"`. On the phone that is `announceForAccessibility`, as in the
  // attachment tray and the approval card: `accessibilityLiveRegion` is
  // Android-only and would be a second reading there. Keyed on the failure
  // object, which `onSubmit` creates once per answer, so a re-render (the mode
  // following "로그인하세요") does not say it again.
  useEffect(() => {
    if (phase.failure) AccessibilityInfo.announceForAccessibility(connectFailureText(formatMessage, phase.failure));
  }, [phase.failure, formatMessage]);

  /** Rows that leave with the join form report nothing as they go. */
  const forgetJoinRows = useCallback(() => {
    // A stale row here would be revealed where nothing is.
    delete room.current.rows.code;
    delete room.current.rows.name;
    if (focusedRef.current === 'code' || focusedRef.current === 'name') {
      focusedRef.current = null;
    }
  }, []);

  /** Collapse or leave sign-in: stop revealing the unmounted workspace row. */
  const forgetWorkspaceRow = useCallback(() => {
    delete room.current.rows.workspace;
    if (focusedRef.current === 'workspace') {
      focusedRef.current = null;
      setFocusRow(current => (current === 'workspace' ? null : current));
    }
  }, []);

  /** M-a → M-b (「이미 이 서버 계정이 있나요? 로그인」). */
  const toggleMode = useCallback(() => {
    setMode(current => {
      const next = current === 'join' ? 'signIn' : 'join';
      if (next === 'join') forgetWorkspaceRow();
      return next;
    });
    setPhase(IDLE);
    forgetJoinRows();
  }, [forgetJoinRows, forgetWorkspaceRow]);

  /** P1a/entry → M-b / M-a. */
  const openForm = useCallback(
    (next: ConnectMode, focus?: FormRow) => {
      setMode(next);
      setPhase(IDLE);
      setLinkFailure(null);
      if (next === 'signIn') forgetJoinRows();
      else forgetWorkspaceRow();
      if (focus) pendingFocus.current = focus;
      setStep('form');
    },
    [forgetJoinRows, forgetWorkspaceRow],
  );

  /**
   * 사람이 서버 칸에 직접 치는 것 말고 서버가 바뀌는 길(초대 · 한 칸 입력 · 기기 연결)은 모두 여기를 지난다. 앞 서버에 치던 비밀번호는
   * 새 서버로 가지 않는다: 웹의 `commitServer`와 같은 규칙이다(#5785, #4253). 돌려주는 것은 칸에 남은 비밀번호다.
   */
  const moveServer = useCallback(
    (next: string): string => {
      const moved = serverIdentity(serverNow.current) !== serverIdentity(next);
      setServerUrl(next);
      if (moved) setPassword('');
      return moved ? '' : password;
    },
    [password],
  );

  /**
   * An invite fills the form (ADR-0243 D9): one that arrived as a link, one
   * pasted into the entry field, or one the scanner read. `fillFromInvite` has
   * the rule about whose value stands. Nothing is sent to its server from here;
   * that waits for 참여.
   */
  const fillInvite = useCallback(
    (invite: JoinPrefill, from: 'link' | 'entry' | 'scan') => {
      turn.current += 1;
      const fill = fillFromInvite(
        {serverUrl, serverTyped, inviteCode, codeTyped},
        invite,
        getServerBase(),
        from !== 'link',
      );
      const keptPassword = moveServer(fill.serverUrl);
      setServerTyped(fill.serverTyped);
      setInviteCode(fill.inviteCode);
      setCodeTyped(fill.codeTyped);
      setLinkFilled(fill.whole);
      // The newest thing the person opened is what they are looking at.
      setScannerOpen(false);
      setSasWait(null);
      setPermissionDenied(false);
      setFormOrigin(from === 'entry' ? 'entry' : 'direct');
      // Where the cursor goes is the core's decision: the first thing still
      // missing, with the email this server is about to bring back.
      const known = emailTyped.current ? email : (remembered.recall(fill.serverUrl) ?? '');
      openForm(
        fill.mode,
        prefillFocus({
          serverUrl: fill.serverUrl,
          email: known,
          password: keptPassword,
          requiresServer: requiresServerUrl(),
        }),
      );
    },
    [codeTyped, email, inviteCode, moveServer, openForm, remembered, serverTyped, serverUrl],
  );

  // Every link that arrives, not only the first. While a join is in the air it
  // waits: a refusal gives this form back and the link fills it, and a success
  // leaves the link for the signed-in shell to show.
  useEffect(() => {
    if (joinArrival === null || phase.busy) return;
    takeJoinArrival(joinArrival.token);
    fillInvite(joinArrival.prefill, 'link');
  }, [joinArrival, phase.busy, fillInvite]);

  /** P1a → 주소 · 초대 링크 한 칸 입력 화면 (#6728). */
  const openEntry = useCallback((focus = false) => {
    setEntryError(null);
    setLinkFailure(null);
    pendingEntryFocus.current = focus;
    setStep('entry');
  }, []);

  /** 한 칸 입력 판별: 웹과 같은 `@momo/core/features/auth/entryInput` 규칙으로 가른다. */
  const onEntrySubmit = useCallback(() => {
    setEntryError(null);
    const decision = classifyEntry(entry);
    switch (decision.kind) {
      case 'empty': {
        setEntryError({key: 'auth.entry.addressRequired'});
        focusTextInput(entryInputRef.current);
        return;
      }
      case 'server': {
        moveServer(decision.base);
        setServerTyped(entryTyped.current);
        setLinkFilled(false);
        setFormOrigin('entry');
        const recalled = emailTyped.current
          ? email
          : (remembered.recall(decision.base) ?? '');
        openForm('signIn', recalled.trim() === '' ? 'email' : 'password');
        return;
      }
      case 'invite': {
        fillInvite(decision, 'entry');
        return;
      }
      case 'claim': {
        // 폰에는 claim 화면이 없다. 토큰 원문은 오류 문구에 싣지 않는다.
        setEntryError({key: ENTRY_CLAIM_UNSUPPORTED_KEY});
        focusTextInput(entryInputRef.current);
        return;
      }
      case 'invalid': {
        setEntryError(decision.message);
        focusTextInput(entryInputRef.current);
        return;
      }
    }
  }, [email, entry, fillInvite, moveServer, openForm, remembered]);

  /** entry → P1a. 입력한 글자는 남긴다. */
  const backToWelcome = useCallback(() => {
    Keyboard.dismiss();
    setPhase(IDLE);
    setEntryError(null);
    setEntryFocused(false);
    setLinkFilled(false);
    focusedRef.current = null;
    setFocusRow(null);
    room.current = {viewport: 0, offset: 0, rows: {}};
    setStep('welcome');
  }, []);

  /** The form → entry(한 칸에서 왔을 때) 또는 P1a(딥링크/만료). What was typed stays. */
  const backFromForm = useCallback(() => {
    Keyboard.dismiss();
    setPhase(IDLE);
    setLinkFilled(false);
    focusedRef.current = null;
    setFocusRow(null);
    room.current = {viewport: 0, offset: 0, rows: {}};
    setStep(formOrigin === 'entry' ? 'entry' : 'welcome');
  }, [formOrigin]);

  /** M2 → M0 (취소 · 번호가 달라요): the voucher is dropped, nothing is kept. */
  const leaveSas = useCallback(() => {
    consumedLink.current = null;
    setLinkFailure(null);
    setSasWait(null);
    setScannerOpen(false);
    setStep('welcome');
  }, []);

  const closeScanner = useCallback(() => {
    setScannerOpen(false);
    setStep('welcome');
  }, []);

  useEffect(() => {
    if (step !== 'entry') setEntryFocused(false);
  }, [step]);

  const openScanner = useCallback(async () => {
    if (openingScannerRef.current) return;
    openingScannerRef.current = true;
    Keyboard.dismiss();
    setEntryFocused(false);
    setLinkFailure(null);
    try {
      const known = await getCameraPermission();
      const current =
        known?.granted === true
          ? known
          : await requestCameraPermission();
      if (current.granted) {
        setPermissionDenied(false);
        setScannerOpen(true);
        return;
      }
      setScannerOpen(false);
      setPermissionDenied(true);
      setStep('welcome');
    } finally {
      openingScannerRef.current = false;
    }
  }, [getCameraPermission, requestCameraPermission]);

  const retryQr = useCallback(() => {
    leaveSas();
    void openScanner();
  }, [leaveSas, openScanner]);

  const redeemPrefill = useCallback(
    async (link: DeviceLinkPrefill) => {
      setScannerOpen(false);
      setLinkFailure(null);
      setPermissionDenied(false);
      noteConnectRoute('qr');
      const previousBase = getServerBase();
      const previousField = serverUrl;
      const mine = turn.current;
      setServerBase(link.serverUrl);
      try {
        const result = await redeemDeviceLink(link.token, deviceLinkDevice());
        if (turn.current !== mine) return;
        moveServer(link.serverUrl);
        if (!result.pendingSas) return;
        setSasWait({
          session: result.session,
          server: result.server,
          sas: result.sas ?? deviceLinkSasDigits(link.token),
          startedAt: Date.now(),
          expired: false,
          unreachable: false,
        });
      } catch (error) {
        // A newer link (or a sign-in) moved the server while this one was in the
        // air: that one owns the server and the screen now, so this failure does
        // not put the older choice back over it (#5816).
        if (getServerBase() !== link.serverUrl || turn.current !== mine) return;
        setServerBase(previousBase);
        moveServer(previousField);
        setLinkFailure(deviceLinkFailureCopy(error));
        setStep(current => (current === 'entry' ? 'welcome' : current));
      }
    },
    [moveServer, serverUrl],
  );

  /** 찍거나 연 것이 쓸 수 없는 것일 때: 까닭을 말하고 다시 찍기를 준다. */
  const refuseLink = useCallback((failure: ConnectFailure) => {
    setScannerOpen(false);
    setSasWait(null);
    setPermissionDenied(false);
    setLinkFailure(failure);
    setStep(current => (current === 'entry' ? 'welcome' : current));
  }, []);

  const applyArrival = useCallback(
    (arrival: {kind: 'prefill'; prefill: DeviceLinkPrefill} | {kind: 'malformed'}) => {
      if (arrival.kind === 'malformed') {
        refuseLink(deviceLinkFailureCopy(new DeviceLinkFormatError()));
        return;
      }
      const key = `${arrival.prefill.serverUrl}\0${arrival.prefill.token}`;
      if (consumedLink.current === key) return;
      consumedLink.current = key;
      void redeemPrefill(arrival.prefill);
    },
    [redeemPrefill, refuseLink],
  );

  useEffect(() => {
    // Once per link: `applyArrival` is a new function whenever an invite moves the server.
    if (!deviceLinkArrival || handledDeviceLink.current === deviceLinkArrival) return;
    handledDeviceLink.current = deviceLinkArrival;
    applyArrival(deviceLinkArrival);
  }, [deviceLinkArrival, applyArrival]);

  /** 찍은 QR 하나 (ADR-0243 D10). 종류는 코어가 가르고, 찍은 주소를 브라우저로 여는 길은 없다. */
  const onScan = useCallback(
    (data: string) => {
      const scanned = classifyScan(data);
      switch (scanned.kind) {
        case 'invite':
          fillInvite(scanned, 'scan');
          return;
        case 'deviceLink':
          applyArrival(arrivalFromDeviceLinkUrl(data) ?? {kind: 'malformed'});
          return;
        case 'incomplete':
          refuseLink(scanFailure(SCAN_INCOMPLETE_INVITE_KEY));
          return;
        // 데스크탑을 로그인시키는 화면은 아직 폰에 없다(ADR-0237). 생길 때까지는 「그 밖」과 같은 말이다.
        case 'desktopLogin':
        case 'other':
          refuseLink(scanFailure(SCAN_UNKNOWN_KEY));
      }
    },
    [applyArrival, fillInvite, refuseLink],
  );

  const wasOnline = useRef(online);
  useEffect(() => {
    const becameOnline = online && !wasOnline.current;
    wasOnline.current = online;
    if (becameOnline) {
      setSasWait(current =>
        current && current.unreachable ? {...current, unreachable: false} : current,
      );
    }
  }, [online]);

  // Poll identity is the hold's start, not the unreachable flag — flipping that
  // flag must not cancel the timer (R2-H3). NetInfo coming back is a dep so a
  // radio edge restarts a tick immediately.
  const sasPollKey = sasWait
    ? `${sasWait.startedAt}:${sasWait.session.accessToken}:${sasWait.expired}`
    : '';

  useEffect(() => {
    if (!sasWait || sasWait.expired || !online) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = DEVICE_LINK_POLL_MS;
    const startedAt = sasWait.startedAt;
    const session = sasWait.session;
    const server = sasWait.server;
    const tick = async () => {
      if (Date.now() >= startedAt + DEVICE_LINK_TTL_MS) {
        setSasWait(current =>
          current ? {...current, expired: true, unreachable: false} : current,
        );
        return;
      }
      const outcome = await probeDeviceLinkAccess(
        session.accessToken,
        session.member.workspaceId,
        server,
      );
      if (cancelled) return;
      if (Date.now() >= startedAt + DEVICE_LINK_TTL_MS) {
        setSasWait(current =>
          current ? {...current, expired: true, unreachable: false} : current,
        );
        return;
      }
      if (outcome === 'active') {
        setSasWait(current =>
          current && current.unreachable
            ? {...current, unreachable: false}
            : current,
        );
        try {
          activateDeviceLinkSession(session, server);
        } catch (error) {
          // The device points at another server now: the core ended this held
          // session where it was issued instead of adopting it (#5816).
          setSasWait(current => (current?.startedAt === startedAt ? null : current));
          setLinkFailure(deviceLinkFailureCopy(error));
        }
        return;
      }
      if (outcome === 'unreachable') {
        setSasWait(current =>
          current && !current.unreachable
            ? {...current, unreachable: true}
            : current,
        );
        const wait = delay;
        delay = Math.min(delay * 2, DEVICE_LINK_POLL_MS * 4);
        timer = setTimeout(() => {
          void tick();
        }, wait);
        return;
      }
      setSasWait(current =>
        current && current.unreachable ? {...current, unreachable: false} : current,
      );
      delay = DEVICE_LINK_POLL_MS;
      timer = setTimeout(() => {
        void tick();
      }, DEVICE_LINK_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // sasPollKey, not sasWait: unreachable updates must not tear the loop down.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see sasPollKey
  }, [sasPollKey, online]);

  const {scheme} = useTheme();
  const insets = useSafeAreaInsets();
  const scanner = scannerOpen ? (
    <QrScannerSheet
      onClose={closeScanner}
      onScan={onScan}
      onAddressFallback={() => {
        setScannerOpen(false);
        openEntry(true);
      }}
    />
  ) : null;

  // ---- M2 확인 번호 -----------------------------------------------------------
  if (sasWait) {
    const sasFailure = sasWait.expired
      ? formatMessage(DEVICE_LINK_EXPIRED_KEY)
      : sasWait.unreachable
        ? formatMessage(DEVICE_LINK_UNREACHABLE_KEY)
        : null;
    const host = hostOf(serverUrl);
    return (
      <OnboardingPhoneScreen
        testID="device-link-sas"
        mainStyle={styles.mainWide}
        top={
          <OnboardingTopBar
            left={
              <QuietButton
                flush="start"
                label={formatMessage(SAS_CANCEL_LABEL_KEY)}
                onPress={leaveSas}
                accessibilityHint={formatMessage('connect.phoneVerification.cancelHint')}
                testID="device-link-sas-cancel"
              />
            }
            dots={phoneOnboardingDots('qr', 'sas')}
          />
        }
        bottom={
          <>
            {sasFailure || !online ? null : (
              <View style={styles.sys} testID="device-link-sas-wait">
                <OnboardingSpinner color={palette.textMuted} />
                <Sentence style={styles.sysText}>{formatMessage(DEVICE_LINK_SAS_WAIT_KEY)}</Sentence>
              </View>
            )}
            <OutlineButton
              label={formatMessage(SAS_MISMATCH_LABEL_KEY)}
              onPress={leaveSas}
              accessibilityHint={formatMessage('connect.phoneVerification.mismatchHint')}
              testID="device-link-sas-mismatch"
            />
          </>
        }>
        {scanner}
        <ComettoGuide
          expression={sasFailure || !online ? 'flustered' : 'thinking'}
          line={formatMessage(SAS_LINE_KEY)}
          detail={formatMessage(SAS_DETAIL_KEY)}
          header
        />
        <View
          style={styles.sasRow}
          accessible
          accessibilityRole="text"
          accessibilityLabel={formatMessage('connect.phoneVerification.digits', {digits: sasWait.sas.split('').join(', ')})}
          testID="device-link-sas-digits">
          {sasWait.sas.split('').map((digit, index) => (
            <View key={index} style={styles.sasTile}>
              <Text style={styles.sasDigit} maxFontSizeMultiplier={SAS_MAX_SCALE}>
                {digit}
              </Text>
            </View>
          ))}
        </View>
        {host ? (
          <View style={styles.chipRow}>
            <View style={styles.chip} testID="device-link-sas-server">
              <Text style={styles.chipText} numberOfLines={1}>
                {host}
              </Text>
            </View>
          </View>
        ) : null}
        {!online ? (
          <NoticeBlock
            headline={formatMessage(CONNECTION_KEYS.offlineTitle)}
            detail={formatMessage(CONNECTION_KEYS.bootOfflineDetail)}
            testID="connect-offline"
          />
        ) : null}
        {sasFailure ? (
          <FailureBanner
            message={sasFailure}
            retryLabel={formatMessage(DEVICE_LINK_RETRY_KEY)}
            onRetry={retryQr}
            testID="device-link-failure"
          />
        ) : null}
      </OnboardingPhoneScreen>
    );
  }

  // ---- P1a 시작 (M0 환영) ------------------------------------------------------
  if (step === 'welcome') {
    const dark = scheme === 'dark';
    // 한 번에 한 상태. 거부 > 연결 실패 > 오프라인 > 기다림 (D11 표정-상태 1:1).
    const guide = permissionDenied
      ? {expression: 'flustered' as const, line: formatMessage(CAMERA_DENIED_LINE_KEY), detail: formatMessage(CAMERA_DENIED_DETAIL_KEY)}
      : linkFailure
        ? {expression: 'flustered' as const, line: formatMessage(LINK_FAILED_LINE_KEY), detail: undefined}
        : !online
          ? {expression: 'flustered' as const, line: formatMessage(OFFLINE_LINE_KEY), detail: formatMessage(CONNECTION_KEYS.bootOfflineQrDetail)}
          : {expression: 'idle' as const, line: formatMessage(WELCOME_LINE_KEY), detail: undefined};
    const guideTestID = permissionDenied
      ? 'qr-permission-denied'
      : !linkFailure && !online
        ? 'connect-offline'
        : 'welcome-guide';
    return (
      <OnboardingPhoneScreen
        testID="connect-welcome"
        mainStyle={styles.welcomeMain}
        pinBottom
        top={<OnboardingTopBar dots={null} right={<LanguageChip />} />}
        decoration={dark ? <Stars /> : null}
        bottom={
          <>
            {permissionDenied ? (
              <PrimaryButton
                label={formatMessage(WELCOME_ADDRESS_ENTRY_LABEL_KEY)}
                onPress={() => openEntry(true)}
                testID="qr-permission-fallback"
              />
            ) : (
              <PrimaryButton
                label={formatMessage(WELCOME_QR_LABEL_KEY)}
                icon={<QrGlyph color={palette.onPrimary} />}
                onPress={() => void openScanner()}
                accessibilityHint={formatMessage('connect.phoneWelcome.cameraHint')}
                testID="qr-connect-button"
              />
            )}
            <OnboardingLinkRow>
              {permissionDenied ? (
                <OnboardingLink
                  label={formatMessage(DEVICE_LINK_SETTINGS_KEY)}
                  onPress={() => void Linking.openSettings()}
                  accessibilityHint={formatMessage('connect.phoneWelcome.settingsHint')}
                  testID="qr-permission-settings"
                />
              ) : (
                <OnboardingLink
                  label={formatMessage(WELCOME_ADDRESS_ENTRY_LABEL_KEY)}
                  onPress={() => openEntry()}
                  testID="welcome-address"
                />
              )}
            </OnboardingLinkRow>
          </>
        }>
        {scanner}
        <View testID={guideTestID}>
          <ComettoGuide
            size="hero"
            expression={guide.expression}
            line={guide.line}
            detail={guide.detail}
            header
            faceSide={dark ? WELCOME_DARK_HERO : undefined}
            faceBadge={dark}
            style={styles.welcomeGuide}
            bubbleStyle={styles.welcomeBubble}
            between={
              <>
                <Text
                  style={[styles.wordmark, dark && styles.wordmarkAfterBadge]}
                  accessibilityRole="text">
                  {formatMessage('auth.entry.brand')}
                </Text>
                <Sentence style={styles.tagline}>{formatMessage(WELCOME_TAGLINE_KEY)}</Sentence>
              </>
            }
          />
        </View>
        {!permissionDenied && linkFailure ? (
          <FailureBanner
            message={failureMessageText(formatMessage, linkFailure.message)}
            retryLabel={formatMessage(DEVICE_LINK_RETRY_KEY)}
            onRetry={retryQr}
            testID="device-link-failure"
          />
        ) : null}
      </OnboardingPhoneScreen>
    );
  }

  // ---- 주소 · 초대 링크 한 칸 입력 (#6728) ------------------------------------
  if (step === 'entry') {
    return (
      <OnboardingCanvas key="entry">
        {scanner}
        <View style={[styles.flex, {paddingTop: insets.top}]}>
          <KeyboardAvoidingView
            style={styles.flex}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <ScrollView
              style={styles.flex}
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              testID="connect-entry">
              <OnboardingTopBar
                left={
                  <QuietButton
                    flush="start"
                    label={formatMessage('auth.navigation.back')}
                    onPress={backToWelcome}
                    accessibilityHint={formatMessage('connect.phoneSignIn.backHint')}
                    testID="entry-back"
                  />
                }
                dots={null}
                right={<LanguageChip />}
              />

              <ComettoGuide
                expression={entryError || !online ? 'flustered' : 'idle'}
                line={formatMessage(ENTRY_TITLE_KEY)}
                detail={formatMessage(ENTRY_DETAIL_KEY)}
                header
              />

              {!online ? (
                <NoticeBlock
                  headline={formatMessage(CONNECTION_KEYS.offlineTitle)}
                  detail={formatMessage(CONNECTION_KEYS.bootOfflineDetail)}
                  testID="connect-offline"
                />
              ) : null}

              <Field label={formatMessage('auth.entry.addressLabel')}>
                <TextInput
                  ref={entryInputRef}
                  style={[styles.input, entryFocused && styles.inputFocus]}
                  value={entry}
                  onChangeText={next => {
                    entryTyped.current = true;
                    setEntry(next);
                    if (entryError !== null) setEntryError(null);
                  }}
                  placeholder={formatMessage(ENTRY_PLACEHOLDER_KEY)}
                  placeholderTextColor={palette.textMuted}
                  keyboardAppearance={keyboardAppearance}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="url"
                  keyboardType="url"
                  accessibilityLabel={formatMessage('auth.entry.addressLabel')}
                  returnKeyType="go"
                  onSubmitEditing={onEntrySubmit}
                  onFocus={() => setEntryFocused(true)}
                  onBlur={() => setEntryFocused(false)}
                  testID="entry-input"
                />
                {entryError ? (
                  <Sentence style={styles.hintBad} testID="entry-error">
                    {failureMessageText(formatMessage, entryError)}
                  </Sentence>
                ) : null}
              </Field>

              <PrimaryButton
                label={formatMessage('auth.navigation.continue')}
                onPress={onEntrySubmit}
                testID="entry-continue"
              />

              <OnboardingLinkRow>
                <OnboardingLink
                  label={formatMessage(WELCOME_QR_LABEL_KEY)}
                  icon={<QrGlyph color={palette.textMuted} />}
                  onPress={() => void openScanner()}
                  accessibilityHint={formatMessage('connect.phoneWelcome.cameraHint')}
                  testID="entry-qr-link"
                />
              </OnboardingLinkRow>
            </ScrollView>
          </KeyboardAvoidingView>
        </View>
      </OnboardingCanvas>
    );
  }

  // ---- M-b 로그인 · M-a 초대 ----------------------------------------------------
  const route = joining ? 'join' : 'signIn';
  const derivedName = email.trim() === '' ? '' : displayNameFromEmail(email.trim().toLowerCase());
  const workspaceFormatFailed =
    !joining &&
    phase.failure !== null &&
    'key' in phase.failure.message &&
    phase.failure.message.key === 'auth.signIn.workspaceIdFormat';
  const workspaceDefaultHint = formatMessage('auth.signIn.defaultWorkspaceHint');
  const workspaceAccessibilityHint =
    workspaceFormatFailed && phase.failure
      ? `${failureMessageText(formatMessage, phase.failure.message)} ${workspaceDefaultHint}`
      : workspaceDefaultHint;
  return (
    <OnboardingCanvas key="form">
      {scanner}
      <View style={[styles.flex, {paddingTop: insets.top}]}>
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView
            ref={scrollRef}
            style={styles.flex}
            contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            onLayout={onFormLayout}
            onScroll={onFormScroll}
            scrollEventThrottle={16}
            testID="connect-form">
            <OnboardingTopBar
              left={
                <QuietButton
                  flush="start"
                  label={formatMessage('auth.navigation.back')}
                  onPress={backFromForm}
                  accessibilityHint={formatMessage(
                    formOrigin === 'entry'
                      ? BACK_TO_ENTRY_HINT_KEY
                      : 'connect.phoneSignIn.backHint',
                  )}
                  testID="connect-back"
                />
              }
              dots={phoneOnboardingDots(route, joining ? 'join' : 'sign-in')}
              right={<LanguageChip />}
            />

            <ComettoGuide
              expression={
                phase.failure || !online ? 'flustered' : joining ? 'happy' : 'idle'
              }
              line={joining ? formatMessage(JOIN_LINE_KEY) : formatMessage(SIGN_IN_LINE_KEY)}
              detail={joining && linkFilled ? formatMessage(JOIN_DETAIL_KEY) : undefined}
              header
            />

            {linkFailure ? (
              <FailureBanner
                message={failureMessageText(formatMessage, linkFailure.message)}
                retryLabel={formatMessage(DEVICE_LINK_RETRY_KEY)}
                onRetry={retryQr}
                testID="device-link-failure"
              />
            ) : null}

            {sessionExpired ? (
              <NoticeBlock
                headline={formatMessage(CONNECTION_KEYS.sessionExpired)}
                testID="session-expired"
              />
            ) : null}

            {!online ? (
              <NoticeBlock
                headline={formatMessage(CONNECTION_KEYS.offlineTitle)}
                detail={formatMessage(CONNECTION_KEYS.bootOfflineDetail)}
                testID="connect-offline"
              />
            ) : null}

            {joining && linkFilled ? (
              <View style={styles.chipStart}>
                <View style={styles.chip} testID="invite-link-chip">
                  {/* 줄이지 않고 접는다: 긴 주소의 뒤가 잘리면 비밀번호를 어느 서버에 정하는지 알 수 없다. */}
                  <Text style={styles.chipText}>
                    {hostOf(serverUrl) ?? serverUrl}
                  </Text>
                </View>
              </View>
            ) : (
              <Field
                label={formatMessage('connect.phoneSignIn.serverAddress')}
                hint={formatMessage('connect.phoneSignIn.serverHint')}
                onLayout={rowLayout.server}>
                <TextInput
                  ref={node => {
                    fields.current.server = node;
                  }}
                  style={[styles.input, focusRow === 'server' && styles.inputFocus]}
                  value={serverUrl}
                  onChangeText={next => {
                    setServerTyped(true);
                    setServerUrl(next);
                  }}
                  placeholder={SERVER_URL_PLACEHOLDER}
                  placeholderTextColor={palette.textMuted}
                  keyboardAppearance={keyboardAppearance}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  accessibilityLabel={formatMessage('connect.phoneSignIn.serverAddress')}
                  returnKeyType="next"
                  // The keyboard's 다음 key moves to the next field, as it does in
                  // every other iOS form. Without this it dismisses the keyboard and
                  // the person has to reach back up and tap.
                  onSubmitEditing={() =>
                    (joining ? fields.current.code : fields.current.email)?.focus()
                  }
                  onFocus={() => focused('server')}
                  onBlur={() => blurred('server')}
                  testID="server-url-input"
                />
              </Field>
            )}

            {/* The core's answer, rendered verbatim. */}
            {check !== null && !(joining && linkFilled) ? (
              <Text
                style={check.ok ? styles.hintOk : styles.hintBad}
                testID="server-url-hint">
                {check.ok ? formatMessage('connect.phoneSignIn.requestAddress', {address: check.base}) : check.message}
              </Text>
            ) : null}

            {joining && !linkFilled ? (
              <Field label={formatMessage(INVITE_CODE_LABEL_KEY)} onLayout={rowLayout.code}>
                <TextInput
                  ref={node => {
                    fields.current.code = node;
                  }}
                  keyboardAppearance={keyboardAppearance}
                  style={[styles.input, focusRow === 'code' && styles.inputFocus]}
                  value={inviteCode}
                  onChangeText={next => {
                    setCodeTyped(true);
                    setInviteCode(next);
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  accessibilityLabel={formatMessage(INVITE_CODE_LABEL_KEY)}
                  returnKeyType="next"
                  onSubmitEditing={() => fields.current.email?.focus()}
                  onFocus={() => focused('code')}
                  onBlur={() => blurred('code')}
                  testID="invite-code-input"
                />
              </Field>
            ) : null}

            <Field label={formatMessage('auth.field.email')} onLayout={rowLayout.email}>
              <TextInput
                ref={node => {
                  fields.current.email = node;
                }}
                keyboardAppearance={keyboardAppearance}
                style={[styles.input, focusRow === 'email' && styles.inputFocus]}
                value={email}
                onChangeText={next => {
                  emailTyped.current = true;
                  setEmail(next);
                }}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                // 암호 자동 채움의 짝: 이메일 칸은 `username`, 비밀번호 칸은 `password`(가입은 `newPassword`).
                textContentType={EMAIL_AUTOFILL_HINT}
                accessibilityLabel={formatMessage('auth.field.email')}
                returnKeyType="next"
                onSubmitEditing={() => fields.current.password?.focus()}
                onFocus={() => focused('email')}
                onBlur={() => blurred('email')}
                testID="email-input"
              />
            </Field>

            <Field
              label={formatMessage('auth.field.password')}
              hint={
                joining
                  ? formatMessage('auth.join.passwordHint')
                  : undefined
              }
              onLayout={rowLayout.password}>
              <SecretInput
                ref={node => {
                  fields.current.password = node;
                }}
                style={[styles.input, focusRow === 'password' && styles.inputFocus]}
                value={password}
                onChangeText={setPassword}
                revealable={false}
                textContentType={passwordAutofillHint(mode)}
                autoCapitalize="none"
                accessibilityLabel={formatMessage('auth.field.password')}
                returnKeyType={joining || workspaceOpen ? 'next' : 'go'}
                onSubmitEditing={() => {
                  if (joining) {
                    fields.current.name?.focus();
                    return;
                  }
                  if (workspaceOpen) {
                    fields.current.workspace?.focus();
                    return;
                  }
                  if (canSubmit) void onSubmit();
                }}
                onFocus={() => focused('password')}
                onBlur={() => blurred('password')}
                testID="password-input"
              />
            </Field>

            {joining ? null : (
              <>
                <RememberEmailRow
                  checked={rememberOn}
                  onChange={next => {
                    // 끄는 순간 저장된 이메일이 전부 지워진다(코어 규칙). 칸에 떠 있는 글자는 로그인 중인 사람의 것이다.
                    remembered.setEnabled(next);
                    setRememberOn(next);
                  }}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{expanded: workspaceOpen}}
                  onPress={() => {
                    if (workspaceOpen) {
                      setWorkspaceOpen(false);
                      setWorkspace('');
                      forgetWorkspaceRow();
                    } else {
                      setWorkspaceOpen(true);
                    }
                  }}
                  style={({pressed}) => [
                    styles.workspaceToggle,
                    pressed && styles.reentryPressed,
                  ]}
                  testID="workspace-toggle">
                  <Sentence style={styles.workspaceToggleText}>
                    {formatMessage('auth.signIn.otherWorkspace')}
                  </Sentence>
                </Pressable>
                {workspaceOpen ? (
                  <Field
                    label={formatMessage('auth.signIn.workspaceId')}
                    hint={formatMessage('auth.signIn.defaultWorkspaceHint')}
                    onLayout={rowLayout.workspace}
                    labelTestID="workspace-label"
                    hintTestID="workspace-hint">
                    <TextInput
                      ref={node => {
                        fields.current.workspace = node;
                      }}
                      keyboardAppearance={keyboardAppearance}
                      keyboardType="ascii-capable"
                      style={[styles.input, focusRow === 'workspace' && styles.inputFocus]}
                      value={workspace}
                      onChangeText={value => {
                        setWorkspace(value);
                        if (workspaceFormatFailed) setPhase(IDLE);
                      }}
                      placeholder={formatMessage('auth.signIn.workspacePlaceholder')}
                      placeholderTextColor={palette.textMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete="off"
                      accessibilityLabel={formatMessage('auth.signIn.workspaceId')}
                      accessibilityHint={workspaceAccessibilityHint}
                      returnKeyType="go"
                      onSubmitEditing={() => {
                        if (canSubmit) void onSubmit();
                      }}
                      onFocus={() => focused('workspace')}
                      onBlur={() => blurred('workspace')}
                      testID="workspace-input"
                    />
                  </Field>
                ) : null}
              </>
            )}

            {joining ? (
              <Field
                label={formatMessage('auth.join.displayName')}
                hint={formatMessage('connect.phoneJoin.displayNameHint')}
                onLayout={rowLayout.name}>
                <TextInput
                  ref={node => {
                    fields.current.name = node;
                  }}
                  style={[styles.input, focusRow === 'name' && styles.inputFocus]}
                  value={displayName}
                  onChangeText={setDisplayName}
                  placeholder={derivedName}
                  placeholderTextColor={palette.textMuted}
                  keyboardAppearance={keyboardAppearance}
                  autoCorrect={false}
                  textContentType="name"
                  accessibilityLabel={formatMessage('auth.join.displayName')}
                  returnKeyType="go"
                  onSubmitEditing={() => {
                    if (canSubmit) void onSubmit();
                  }}
                  onFocus={() => focused('name')}
                  onBlur={() => blurred('name')}
                  testID="display-name-input"
                />
              </Field>
            ) : null}

            {/* ABOVE the button, as on the web (`ConnectPage` puts the failure over
                its submit), and that is the #2678 R1 fix, not taste. The button
                is pressed with the keyboard up, and the row after it is the
                keyboard's top edge: rendered below, this sentence arrived behind
                the keyboard (iPhone 13 mini: banner 468–514, keyboard 468). Here it
                sits between the focused field and the button — inside the block
                the reveal keeps above the keyboard — and its arrival pushes the
                button's row down, which is itself a reveal trigger. A direct child
                of the content, like every row: the button's `onLayout` reports
                content coordinates only because its parent is the content. */}
            {phase.failure ? (
              <FailureBanner
                message={connectFailureText(formatMessage, phase.failure)}
                // A retry is offered only where pressing again with the same input
                // could work — nothing answered, or the server faulted. A wrong
                // password or a spent invite needs the input to change first, and
                // a retry button there is an invitation to press it forever.
                onRetry={
                  phase.failure.retryable && canSubmit
                    ? () => void onSubmit()
                    : undefined
                }
                testID="failure"
              />
            ) : null}

            {/* A plain wrapper, only to report where the button is (#2678). One
                child in the content's gap chain, as the button alone was. */}
            <View onLayout={rowLayout.action}>
              <PrimaryButton
                label={joining ? formatMessage(JOIN_SUBMIT_LABEL_KEY) : formatMessage('auth.signIn.link')}
                busyLabel={joining ? formatMessage('connect.phoneJoin.joining') : formatMessage('connect.phoneSignIn.signingIn')}
                busy={phase.busy}
                disabled={!canSubmit}
                onPress={() => void onSubmit()}
                testID="submit-button"
              />
            </View>

            {joining ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={formatMessage('connect.phoneJoin.existingAccountLabel')}
                onPress={toggleMode}
                style={({pressed}) => [styles.reentry, pressed && styles.reentryPressed]}
                testID="mode-toggle">
                <Text
                  style={styles.reentryText}
                  lineBreakStrategyIOS="hangul-word">
                  {formatMessage('connect.phoneJoin.existingAccountPrompt')}<Text style={styles.reentryLink}>{formatMessage('auth.signIn.link')}</Text>
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </OnboardingCanvas>
  );
}

// ---- 이 화면의 문장 (「초대」는 이 파일에만 산다, #1584) ------------------------
const INVITE_CODE_LABEL_KEY = 'connect.phoneJoin.inviteCode';
const JOIN_LINE_KEY = 'connect.phoneJoin.line';
const JOIN_DETAIL_KEY = 'auth.connectGuide.joinDetail';
const JOIN_SUBMIT_LABEL_KEY = 'auth.join.submit';
const SCAN_INCOMPLETE_INVITE_KEY = 'connect.phoneScan.incompleteInvite';
const SCAN_UNKNOWN_KEY = 'connect.phoneScan.unknown';

/** 찍었지만 쓸 수 없는 QR. 다시 찍으면 되는 일이다. */
const scanFailure = (
  key: typeof SCAN_INCOMPLETE_INVITE_KEY | typeof SCAN_UNKNOWN_KEY,
): ConnectFailure => ({message: {key}, suggestSignIn: false, retryable: true});

/**
 * 로그인·참여 실패의 글. 끝난 초대는 그 사실을 까닭 앞에 말한다(ADR-0243 D9). 웹처럼 얼굴 옆 줄에 두지 않는 것은 키보드가 올라온 폰에서
 * 그 줄이 화면 밖이기 때문이다(#2678).
 */
function connectFailureText(
  formatMessage: ReturnType<typeof useFormatMessage>,
  failure: ConnectFailure,
): string {
  const reason = failureMessageText(formatMessage, failure.message);
  return failure.inviteOver ? formatMessage('connect.phoneJoin.inviteOver', {reason}) : reason;
}

/** 다크 M0 히어로(시안 `.phone.T.dark .hero-k{width:176px;margin-bottom:10px}`). */
const WELCOME_DARK_HERO = 176;

/** 시안 M0·M2 값. */
const WELCOME = {
  /** `.wordmark{font-size:36px;font-weight:700;letter-spacing:-.045em;line-height:1}` */
  wordmark: 36,
  wordmarkTracking: -1.62,
  /** 다크 `margin-bottom:10px` (배지 아래) */
  badgeGap: 10,
  /** `.bubble{margin-top:10px}` (M0 인라인) */
  bubbleTop: 10,
} as const;
const SAS = {
  /** `.sas{gap:10px}` · `.sas i{width:62px;height:78px;border-radius:14px;font:600 40px/1 mono}` */
  tileGap: 10,
  width: 62,
  height: 78,
  radius: 14,
  digit: 40,
  /** `.chip{height:28px;padding:0 10px;font-size:13px;gap:6px}` */
  chip: 28,
  chipPadH: 10,
} as const;

/** 두 주소가 같은 서버인지 견줄 때의 글자. 손으로 친 `team.example.com`과 링크의 `https://team.example.com`은 같다. */
function serverIdentity(url: string): string {
  const checked = normalizeServerUrl(url);
  return checked.ok ? checked.base : url.trim();
}

/** 주소의 호스트(칩). 읽을 수 없으면 null. */
function hostOf(url: string): string | null {
  const checked = url.trim() === '' ? null : normalizeServerUrl(url);
  if (!checked || !checked.ok) return null;
  try {
    return new URL(checked.base).host;
  } catch {
    return null;
  }
}

/** 다크 M0의 옅은 별(시안 `.stars`). 장식이다. */
const STAR_POINTS: ReadonlyArray<{x: string; y: string; size: number; tint: string}> = [
  {x: '12%', y: '18%', size: 1, tint: 'rgba(255,255,255,0.55)'},
  {x: '72%', y: '12%', size: 1, tint: 'rgba(255,255,255,0.45)'},
  {x: '86%', y: '34%', size: 1.5, tint: 'rgba(255,220,190,0.6)'},
  {x: '28%', y: '44%', size: 1, tint: 'rgba(255,255,255,0.35)'},
  {x: '55%', y: '26%', size: 1, tint: 'rgba(255,255,255,0.4)'},
  {x: '8%', y: '70%', size: 1, tint: 'rgba(255,255,255,0.3)'},
  {x: '92%', y: '76%', size: 1.5, tint: 'rgba(255,255,255,0.35)'},
];

const starStyles = StyleSheet.create({star: {position: 'absolute'}});

function Stars(): React.JSX.Element {
  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={StyleSheet.absoluteFill}
      testID="welcome-stars">
      {STAR_POINTS.map((star, index) => (
        <View
          key={index}
          style={[
            starStyles.star,
            {
              left: star.x as `${number}%`,
              top: star.y as `${number}%`,
              width: star.size,
              height: star.size,
              borderRadius: star.size / 2,
              backgroundColor: star.tint,
            },
          ]}
        />
      ))}
    </View>
  );
}

function Field({
  label,
  hint,
  onLayout,
  labelTestID,
  hintTestID,
  children,
}: {
  label: string;
  hint?: string;
  /** Where this row is, for the keyboard reveal (#2678). */
  onLayout?: (event: LayoutChangeEvent) => void;
  labelTestID?: string;
  hintTestID?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.field} onLayout={onLayout}>
      <Sentence style={styles.label} testID={labelTestID}>{label}</Sentence>
      {children}
      {hint ? <Sentence style={styles.fieldHint} testID={hintTestID}>{hint}</Sentence> : null}
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  flex: {flex: 1},
  content: {
    paddingHorizontal: PHONE_OB.gutter,
    paddingBottom: space.xl * 2,
    gap: PHONE_OB.formGap,
  },
  // `.field{gap:6px}` · `label{13px/600 ink2}` · `.hint{12.5px ink2}` (D1′ 시안)
  field: {gap: PHONE_OB.fieldGap},
  label: {fontSize: font.label, fontWeight: '600', color: color.textMuted},
  fieldHint: {fontSize: font.meta, color: color.textMuted},
  input: {
    minHeight: PHONE_OB.input,
    borderWidth: 1,
    // `.input{border:1px solid var(--lineStrong)}` — 입력 그릇의 테두리는 컨트롤이라 3:1.
    borderColor: color.textFaint,
    borderRadius: PHONE_OB.inputRadius,
    paddingHorizontal: PHONE_OB.inputPadH,
    paddingVertical: space.sm,
    fontSize: font.body,
    color: color.text,
    // 입력 그릇만 surface(D11).
    backgroundColor: color.surface,
  },
  // 신호색은 진행 점과 포커스뿐(D11): 확인된 주소의 메아리는 흐린 잉크다.
  // `.input.focus{box-shadow:0 0 0 2px var(--surface),0 0 0 4px var(--signal)}`
  inputFocus: {boxShadow: `0 0 0 2px ${color.surface}, 0 0 0 4px ${color.accent}`},
  hintOk: {fontSize: font.meta, color: color.textMuted},
  hintBad: {fontSize: font.meta, color: color.danger},
  workspaceToggle: {
    minHeight: TOUCH_TARGET,
    minWidth: TOUCH_TARGET,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    paddingVertical: space.xs,
  },
  workspaceToggleText: {
    fontSize: font.label,
    fontWeight: '600',
    color: color.textMuted,
    textDecorationLine: 'underline',
  },
  reentry: {
    minHeight: TOUCH_TARGET,
    justifyContent: 'center',
    alignItems: 'center',
  },
  reentryPressed: {opacity: PRESSED_OPACITY},
  // `.reentry{font-size:12.5px;color:ink2;text-align:center}` · `.link{signal-text 600 underline}`
  reentryText: {fontSize: font.meta, color: color.textMuted, textAlign: 'center'},
  reentryLink: {
    color: color.accentText,
    fontWeight: '600',
    textDecorationLine: 'underline',
  },
  welcomeMain: {alignItems: 'stretch', gap: PHONE_OB.heroGap},
  welcomeGuide: {alignSelf: 'stretch'},
  // 시안 `.p-main{align-items:center}`: 말풍선은 글자만큼이다.
  welcomeBubble: {marginTop: WELCOME.bubbleTop, alignSelf: 'center'},
  wordmark: {
    fontSize: WELCOME.wordmark,
    fontWeight: '700',
    letterSpacing: WELCOME.wordmarkTracking,
    color: color.text,
    textAlign: 'center',
  },
  wordmarkAfterBadge: {marginTop: WELCOME.badgeGap},
  tagline: {fontSize: font.body, color: color.textMuted, textAlign: 'center'},
  mainWide: {gap: PHONE_OB.mainGapWide},
  sasRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: SAS.tileGap,
  },
  sasTile: {
    minWidth: SAS.width,
    minHeight: SAS.height,
    borderRadius: SAS.radius,
    backgroundColor: color.surface,
    boxShadow: color.elevationRest,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sasDigit: {
    fontSize: SAS.digit,
    fontWeight: '600',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    color: color.text,
  },
  chipRow: {flexDirection: 'row', justifyContent: 'center'},
  chipStart: {flexDirection: 'row'},
  chip: {
    minHeight: SAS.chip,
    paddingHorizontal: SAS.chipPadH,
    paddingVertical: space.xs,
    borderRadius: SAS.chip / 2,
    backgroundColor: color.surfaceMuted,
    justifyContent: 'center',
    maxWidth: '100%',
  },
  chipText: {fontSize: font.label, color: color.text, fontWeight: '600'},
  sys: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
  },
  sysText: {fontSize: font.label, color: color.textMuted, flexShrink: 1},
});
