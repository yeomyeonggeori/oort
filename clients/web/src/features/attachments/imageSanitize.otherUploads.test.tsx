// @vitest-environment jsdom

import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateSanitizeResult,
  inspectImageMarkers,
} from "@momo/core/features/attachments/imageSanitizeInspect";
import { ApiError, type Channel, type RosterMember } from "@momo/core/lib/api";
import type { WorkspaceIdentity } from "@momo/core/features/settings/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import {
  MakeStepError,
  makeFailureKey,
  resumeAttempt,
  runMakeAttempt,
} from "@/features/expressions/makeFlow";
import { uploadAgentAvatar, uploadMyAvatar } from "@/features/settings/uploadMyAvatar";
import { memberAvatarUploadError } from "@/features/settings/memberAvatarCopy";
import { WorkspaceSection } from "@/features/settings/WorkspaceSection";

const openDirectMessage = vi.hoisted(() => vi.fn());
const createAttachmentUpload = vi.hoisted(() => vi.fn());
const completeAttachmentUpload = vi.hoisted(() => vi.fn());
const sendMessage = vi.hoisted(() => vi.fn());
const createMyAvatarUpload = vi.hoisted(() => vi.fn());
const completeMyAvatarUpload = vi.hoisted(() => vi.fn());
const createAgentAvatarUpload = vi.hoisted(() => vi.fn());
const completeAgentAvatarUpload = vi.hoisted(() => vi.fn());
const createWorkspaceAvatarUpload = vi.hoisted(() => vi.fn());
const completeWorkspaceAvatarUpload = vi.hoisted(() => vi.fn());
const fetchWorkspaceUnfurlSettings = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());
const putAttachmentBytes = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    openDirectMessage: (...args: unknown[]) => openDirectMessage(...args),
    createAttachmentUpload: (...args: unknown[]) => createAttachmentUpload(...args),
    completeAttachmentUpload: (...args: unknown[]) => completeAttachmentUpload(...args),
    sendMessage: (...args: unknown[]) => sendMessage(...args),
    createMyAvatarUpload: (...args: unknown[]) => createMyAvatarUpload(...args),
    completeMyAvatarUpload: (...args: unknown[]) => completeMyAvatarUpload(...args),
    createAgentAvatarUpload: (...args: unknown[]) => createAgentAvatarUpload(...args),
    completeAgentAvatarUpload: (...args: unknown[]) => completeAgentAvatarUpload(...args),
    createWorkspaceAvatarUpload: (...args: unknown[]) => createWorkspaceAvatarUpload(...args),
    completeWorkspaceAvatarUpload: (...args: unknown[]) => completeWorkspaceAvatarUpload(...args),
    fetchWorkspaceUnfurlSettings: (...args: unknown[]) => fetchWorkspaceUnfurlSettings(...args),
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args),
  };
});

vi.mock("./uploadTransport", () => ({
  putAttachmentBytes: (...args: unknown[]) => putAttachmentBytes(...args),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIXTURES_DIR = resolve(
  process.cwd(),
  "../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize",
);
const WEB_SRC_DIR = resolve(process.cwd(), "src");

function loadFixtureBytes(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURES_DIR, relativePath)));
}

function makeFile(bytes: Uint8Array, name: string, type: string): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type });
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const buf = await new Promise<ArrayBuffer>((resolveBuf, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolveBuf(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buf);
}

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const AGENT_ID = "00000000-0000-7000-8000-000000000201";
const DM_ID = "00000000-0000-7000-8000-0000000000d1";

let ko: AppLocale;
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(async () => {
  ko = await koreanLocale();
});

beforeEach(() => {
  openDirectMessage.mockReset().mockResolvedValue({
    channel: {
      id: DM_ID,
      workspaceId: WS,
      kind: "dm",
      muted: false,
      memberIds: [MEMBER_ID, AGENT_ID],
    } as unknown as Channel,
    created: true,
  });
  createAttachmentUpload.mockReset().mockResolvedValue({
    id: "att-make-1",
    status: "pending",
    uploadUrl: "https://archive.invalid/make-upload",
  });
  completeAttachmentUpload.mockReset().mockResolvedValue({
    id: "att-make-1",
    status: "complete",
  });
  sendMessage.mockReset().mockResolvedValue({ id: "msg-1" });
  createMyAvatarUpload.mockReset().mockResolvedValue({
    id: "avatar-1",
    status: "pending",
    uploadUrl: "https://archive.invalid/avatar-upload",
  });
  completeMyAvatarUpload.mockReset().mockResolvedValue({
    id: "avatar-1",
    memberId: MEMBER_ID,
    status: "ready",
    avatarUrl: "/v1/workspaces/w/members/u/avatar/content?v=avatar-1",
  });
  createWorkspaceAvatarUpload.mockReset().mockResolvedValue({
    id: "ws-avatar-1",
    status: "pending",
    uploadUrl: "https://archive.invalid/ws-avatar-upload",
  });
  completeWorkspaceAvatarUpload.mockReset().mockResolvedValue({
    id: "ws-avatar-1",
    status: "ready",
  });
  fetchWorkspaceUnfurlSettings.mockReset().mockResolvedValue({ enabled: false });
  fetchWorkspace.mockReset().mockResolvedValue({
    id: WS,
    name: "Test Workspace",
    slug: "test-ws",
    avatarUrl: undefined,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    updatedAtMs: 0,
    subscriptionAgentsEnabled: false,
  } satisfies WorkspaceIdentity);
  putAttachmentBytes.mockReset().mockImplementation(() => ({
    done: Promise.resolve({ ok: true }),
    abort: () => undefined,
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  vi.unstubAllGlobals();
});

function mountWorkspaceSection(): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  mountedHost = host;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const selfMember: RosterMember = {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    role: "owner",
    displayName: "Owner",
    handle: "owner",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
  queryClient.setQueryData(["roster", WS], [selfMember]);
  queryClient.setQueryData(["settings", "workspace-unfurls", WS], { enabled: false });
  queryClient.setQueryData(workspaceIdentityKey(WS), {
    id: WS,
    name: "Test Workspace",
    slug: "test-ws",
    avatarUrl: undefined,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    updatedAtMs: 0,
    subscriptionAgentsEnabled: false,
  } satisfies WorkspaceIdentity);

  const sessionValue: SessionContextValue = {
    status: "authenticated",
    workspaceId: WS,
    session: {
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        displayName: "Owner",
        handle: "owner",
        kind: "human",
      },
      workspaceId: WS,
      token: "tok",
    } as unknown as SessionContextValue["session"],
    signOut: vi.fn(),
    switchWorkspace: vi.fn(),
  } as unknown as SessionContextValue;

  const tree: ReactElement = createElement(LocaleProvider, {
    locale: ko,
    children: createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        SessionProvider,
        { value: sessionValue },
        createElement(WorkspaceSection, { workspaceId: WS, offline: false }),
      ),
    ),
  });
  mountedRoot = createRoot(host);
  act(() => mountedRoot?.render(tree));
  return host;
}

describe("웹 추가 사진 업로드 경로 정리 (#7359)", () => {
  it("길 1 (AI와 만들기): 위치 정보가 든 사진은 정리된 바이트·크기·형식으로 올라가고 표지 0건", async () => {
    const before = loadFixtureBytes("photo-gps-meta.jpg");
    expect(inspectImageMarkers(before).count).toBeGreaterThan(0);

    const file = makeFile(before, "make-photo.jpg", "image/jpeg");
    const attempt = resumeAttempt(null, { agentId: AGENT_ID, file, body: "bounce" }, () => "cid-1");
    const result = await runMakeAttempt(WS, attempt, {
      step: () => undefined,
      uploading: () => undefined,
      cancelled: () => false,
    });

    expect(result).not.toBe("cancelled");
    expect(createAttachmentUpload).toHaveBeenCalledTimes(1);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    expect(completeAttachmentUpload).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const uploadedFile = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedMime = putAttachmentBytes.mock.calls[0]?.[2] as string;
    const after = await readBlobBytes(uploadedFile);

    expect(inspectImageMarkers(after).count).toBe(0);
    expect(evaluateSanitizeResult(before, after).passed).toBe(true);
    expect(createAttachmentUpload).toHaveBeenCalledWith(WS, DM_ID, {
      name: "make-photo.jpg",
      mime: uploadedMime,
      size: after.byteLength,
    });
    expect(after.byteLength).toBeLessThan(before.byteLength);
  });

  it("길 1 (AI와 만들기): 깨진 사진은 올리기 요청 0건이고 기존 업로드 실패 처리로 떨어진다", async () => {
    const corrupt = loadFixtureBytes("corrupt.jpg");
    const file = makeFile(corrupt, "broken.jpg", "image/jpeg");
    const attempt = resumeAttempt(null, { agentId: AGENT_ID, file, body: "bounce" }, () => "cid-2");

    const error = await runMakeAttempt(WS, attempt, {
      step: () => undefined,
      uploading: () => undefined,
      cancelled: () => false,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(MakeStepError);
    const stepErr = error as MakeStepError;
    expect(stepErr.step).toBe("upload");
    expect(makeFailureKey(stepErr.step, stepErr.cause)).toBe("expressions.make.failUpload");
    expect(createAttachmentUpload).not.toHaveBeenCalled();
    expect(putAttachmentBytes).not.toHaveBeenCalled();
    expect(completeAttachmentUpload).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("길 2 (내 프로필 사진): 위치 정보가 든 사진은 정리된 바이트·크기·형식으로 올라가고 표지 0건", async () => {
    const before = loadFixtureBytes("photo-gps-meta.jpg");
    expect(inspectImageMarkers(before).count).toBeGreaterThan(0);

    const file = makeFile(before, "avatar.jpg", "image/jpeg");
    await uploadMyAvatar(WS, file, () => undefined);

    expect(createMyAvatarUpload).toHaveBeenCalledTimes(1);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    expect(completeMyAvatarUpload).toHaveBeenCalledTimes(1);

    const uploadedFile = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedMime = putAttachmentBytes.mock.calls[0]?.[2] as string;
    const after = await readBlobBytes(uploadedFile);

    expect(inspectImageMarkers(after).count).toBe(0);
    expect(evaluateSanitizeResult(before, after).passed).toBe(true);
    expect(createMyAvatarUpload).toHaveBeenCalledWith(WS, {
      name: "avatar.jpg",
      mime: uploadedMime,
      size: after.byteLength,
    });
    expect(after.byteLength).toBeLessThan(before.byteLength);
  });

  it("길 2 (에이전트의 사진, #8092): 같은 정리를 거쳐 그 에이전트의 길로만 올라간다", async () => {
    createAgentAvatarUpload.mockResolvedValue({ id: "m-agent", status: "pending", uploadUrl: "https://drive.test/agent" });
    completeAgentAvatarUpload.mockResolvedValue({ id: "m-agent", memberId: "bot", status: "ready", avatarUrl: "/agent" });
    const before = loadFixtureBytes("photo-gps-meta.jpg");
    await uploadAgentAvatar(WS, "bot", makeFile(before, "bot.jpg", "image/jpeg"));
    const after = await readBlobBytes(putAttachmentBytes.mock.calls[0]?.[1] as File);
    expect(inspectImageMarkers(after).count).toBe(0);
    expect(createAgentAvatarUpload).toHaveBeenCalledWith(WS, "bot", { name: "bot.jpg", mime: putAttachmentBytes.mock.calls[0]?.[2], size: after.byteLength });
    expect(completeAgentAvatarUpload).toHaveBeenCalledWith(WS, "bot", "m-agent");
    expect(createMyAvatarUpload).not.toHaveBeenCalled();
  });

  it("길 2 (내 프로필 사진): 깨진 사진은 올리기 요청 0건이고 기존 프로필 업로드 실패 처리로 떨어진다", async () => {
    const corrupt = loadFixtureBytes("corrupt.jpg");
    const file = makeFile(corrupt, "broken-avatar.jpg", "image/jpeg");

    const error = await uploadMyAvatar(WS, file, () => undefined).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect(memberAvatarUploadError(error)).toBe("settings.avatar.uploadFailed");
    expect(createMyAvatarUpload).not.toHaveBeenCalled();
    expect(putAttachmentBytes).not.toHaveBeenCalled();
    expect(completeMyAvatarUpload).not.toHaveBeenCalled();
  });

  it("길 3 (워크스페이스 아이콘): 위치 정보가 든 사진은 정리된 바이트·크기·형식으로 올라가고 표지 0건", async () => {
    const before = loadFixtureBytes("photo-gps-meta.jpg");
    expect(inspectImageMarkers(before).count).toBeGreaterThan(0);

    const host = mountWorkspaceSection();
    const input = host.querySelector('[data-testid="workspace-avatar-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    const file = makeFile(before, "ws-icon.jpg", "image/jpeg");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(completeWorkspaceAvatarUpload).toHaveBeenCalledTimes(1);
    });

    expect(createWorkspaceAvatarUpload).toHaveBeenCalledTimes(1);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);

    const uploadedFile = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedMime = putAttachmentBytes.mock.calls[0]?.[2] as string;
    const after = await readBlobBytes(uploadedFile);

    expect(inspectImageMarkers(after).count).toBe(0);
    expect(evaluateSanitizeResult(before, after).passed).toBe(true);
    expect(createWorkspaceAvatarUpload).toHaveBeenCalledWith(WS, {
      name: "ws-icon.jpg",
      mime: uploadedMime,
      size: after.byteLength,
    });
    expect(after.byteLength).toBeLessThan(before.byteLength);
  });

  it("길 3 (워크스페이스 아이콘): 깨진 사진은 올리기 요청 0건이고 기존 오류 줄을 표시한다", async () => {
    const corrupt = loadFixtureBytes("corrupt.jpg");
    const host = mountWorkspaceSection();
    const input = host.querySelector('[data-testid="workspace-avatar-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    const file = makeFile(corrupt, "broken-icon.jpg", "image/jpeg");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await vi.waitFor(() => {
      const errorNode = host.querySelector('[data-testid="workspace-avatar-error"]');
      expect(errorNode?.textContent).toBe("요청을 끝내지 못했어요. 잠시 뒤에 다시 시도해 주세요.");
    });

    expect(createWorkspaceAvatarUpload).not.toHaveBeenCalled();
    expect(putAttachmentBytes).not.toHaveBeenCalled();
    expect(completeWorkspaceAvatarUpload).not.toHaveBeenCalled();
  });
});

function walkProductionSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkProductionSourceFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

describe("업로드 전송 호출 자리 전수 가드 (#7359)", () => {
  it("파일 선택 · 붙여넣기 · 대화 첨부 진입점 목록이 바뀌면 전송 바이트 검사를 추가한다", () => {
    const paths = walkProductionSourceFiles(WEB_SRC_DIR).filter(full => {
      const source = readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      return /type\s*=\s*["']file["']|\.getAsFile\(|\baddFiles\s*\(/.test(source);
    }).map(full => relative(WEB_SRC_DIR, full).replaceAll("\\", "/")).sort();
    expect(paths).toEqual([
      "features/attachments/AttachmentTray.tsx",
      "features/attachments/draftStore.ts",
      "features/attachments/useComposerDropZone.ts",
      "features/chat/Composer.tsx",
      "features/chat/GroupDraftRoute.tsx",
      "features/expressions/ExpressionDraftCard.tsx",
      "features/expressions/ExpressionMakeForm.tsx",
      "features/expressions/ExpressionPhotoForm.tsx",
      "features/expressions/TeamExpressionsPanel.tsx",
      // 고른 파일은 uploadAgentAvatar(길 2)로만 나간다.
      "features/hostedAgents/agentPhoto.tsx",
      "features/settings/ProfileAvatarField.tsx",
      "features/settings/WorkspaceSection.tsx",
      "features/settings/appearance/ThisSettingBody.tsx",
      "features/settings/appearance/WallpaperRow.tsx",
      "features/timeline/ThreadComposer.tsx",
    ]);
  });

  /** 사진이 지날 수 있어 반드시 sanitizeImageFile을 거쳐야 하는 업로드 호출 자리. */
  const SANITIZED_UPLOAD_CALLERS = [
    "features/attachments/draftStore.ts",
    "features/expressions/makeFlow.ts",
    "features/settings/WorkspaceSection.tsx",
    "features/settings/uploadMyAvatar.ts",
  ].sort();

  /** 사진이 아닌 고정 데이터만 올려 정리를 거치지 않는 예외 호출 자리. */
  const NON_IMAGE_UPLOAD_CALLERS: Record<string, RegExp> = {
    "features/settings/appearance/ShareThisSettingDialog.tsx": /const FILE_MIME = "application\/json"/,
  };

  it("clients/web/src에서 putAttachmentBytes를 부르는 모든 자리를 대조하고, 사진 길은 모두 sanitizeImageFile을 거친다", () => {
    const files = walkProductionSourceFiles(WEB_SRC_DIR);
    const callers: string[] = [];

    for (const full of files) {
      const rel = relative(WEB_SRC_DIR, full).replaceAll("\\", "/");
      if (rel === "features/attachments/uploadTransport.ts") continue;
      const source = readFileSync(full, "utf8");
      if (/\bputAttachmentBytes\b/.test(source)) {
        callers.push(rel);
      }
    }

    const expectedAll = [
      ...SANITIZED_UPLOAD_CALLERS,
      ...Object.keys(NON_IMAGE_UPLOAD_CALLERS),
    ].sort();
    expect(callers.sort()).toEqual(expectedAll);

    for (const rel of SANITIZED_UPLOAD_CALLERS) {
      const source = readFileSync(resolve(WEB_SRC_DIR, rel), "utf8");
      expect(source, `${rel} must import sanitizeImageFile`).toMatch(
        /import\s*\{[^}]*\bsanitizeImageFile\b[^}]*\}\s*from/,
      );
      const sanitizeCallIdx = source.indexOf("sanitizeImageFile(");
      const putCallIdx = source.indexOf("putAttachmentBytes(");
      expect(sanitizeCallIdx, `${rel} must call sanitizeImageFile(...)`).toBeGreaterThan(-1);
      expect(putCallIdx, `${rel} must call putAttachmentBytes(...)`).toBeGreaterThan(-1);
      expect(sanitizeCallIdx, `${rel} must sanitize before putAttachmentBytes`).toBeLessThan(putCallIdx);
    }

    for (const [rel, nonImageProof] of Object.entries(NON_IMAGE_UPLOAD_CALLERS)) {
      const source = readFileSync(resolve(WEB_SRC_DIR, rel), "utf8");
      expect(source, `${rel} must remain non-image upload`).toMatch(nonImageProof);
      expect(source, `${rel} should not sanitize non-image files`).not.toContain("sanitizeImageFile(");
    }
  });
});
