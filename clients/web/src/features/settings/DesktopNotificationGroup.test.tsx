// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DesktopNotificationGroup,
  DesktopNotificationPermissionPanel,
} from "./DesktopNotificationGroup";
import {
  desktopNotificationKinds,
  reloadDesktopNotificationKindsForTest,
} from "@/features/notifications/preference";
import { koreanLocale } from "@/testing/koLocale";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";

const readPermission = vi.hoisted(() => vi.fn());
const requestPermission = vi.hoisted(() => vi.fn());
const openSettings = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  openNotificationSettings: () => openSettings() as Promise<boolean>,
}));

vi.mock("@/features/notifications/permission", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/notifications/permission")>();
  return {
    ...actual,
    readDesktopNotificationPermission: () => readPermission() as Promise<string>,
    requestDesktopNotificationPermission: () =>
      requestPermission() as Promise<string>,
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

let ko: AppLocale;
let DESKTOP_NOTIFICATION_DEFAULT_DETAIL: string;
let DESKTOP_NOTIFICATION_DENIED_MESSAGE: string;
let DESKTOP_NOTIFICATION_ENABLE_LABEL: string;
let DESKTOP_NOTIFICATION_GRANTED_LABEL: string;
let DESKTOP_NOTIFICATION_REQUESTING_LABEL: string;
let DESKTOP_NOTIFICATION_UNSUPPORTED_MESSAGE: string;
beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  DESKTOP_NOTIFICATION_DEFAULT_DETAIL = ko.service.formatMessage("settings.desktopNotif.desktopDefaultDetail");
  DESKTOP_NOTIFICATION_DENIED_MESSAGE = ko.service.formatMessage("settings.desktopNotif.desktopDeniedMessage");
  DESKTOP_NOTIFICATION_ENABLE_LABEL = ko.service.formatMessage("settings.desktopNotif.enableLabel");
  DESKTOP_NOTIFICATION_GRANTED_LABEL = ko.service.formatMessage("settings.desktopNotif.grantedLabel");
  DESKTOP_NOTIFICATION_REQUESTING_LABEL = ko.service.formatMessage("settings.desktopNotif.requestingLabel");
  DESKTOP_NOTIFICATION_UNSUPPORTED_MESSAGE = ko.service.formatMessage("settings.desktopNotif.desktopUnsupportedMessage");
});

beforeEach(() => {
  readPermission.mockReset();
  requestPermission.mockReset();
  openSettings.mockReset();
  openSettings.mockResolvedValue(true);
  readPermission.mockResolvedValue("default");
  localStorage.clear();
  reloadDesktopNotificationKindsForTest(localStorage);
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  reloadDesktopNotificationKindsForTest(null);
});

function mount(tree: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => mountedRoot?.render(createElement(LocaleProvider, { locale: ko, children: tree })));
  return host;
}

describe("DesktopNotificationPermissionPanel", () => {
  it("shows 켜짐 in an --ok-soft vessel when permission is granted", () => {
    const host = mount(
      createElement(DesktopNotificationPermissionPanel, {
        permission: "granted",
        requesting: false,
        onRequest: () => undefined,
      })
    );
    const panel = host.querySelector(
      '[data-testid="desktop-notifications-permission"]'
    );
    expect(panel?.getAttribute("data-state")).toBe("granted");
    const status = host.querySelector(
      '[data-testid="desktop-notifications-granted"]'
    );
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent).toContain(DESKTOP_NOTIFICATION_GRANTED_LABEL);
    const chip = host.querySelector(
      '[data-testid="desktop-notifications-granted-chip"]'
    );
    expect(chip?.className).toContain("bg-ok-soft");
    expect(chip?.className).not.toContain("border-ok");
    expect(
      host.querySelector('[data-testid="desktop-notifications-enable"]')
    ).toBeNull();
  });

  it("shows 알림 켜기 as an intrinsic-width row button, then 요청 중", () => {
    const onRequest = vi.fn();
    const host = mount(
      createElement(DesktopNotificationPermissionPanel, {
        permission: "default",
        requesting: false,
        onRequest,
      })
    );
    expect(host.textContent).toContain(DESKTOP_NOTIFICATION_DEFAULT_DETAIL);
    expect(host.textContent).not.toContain("밖으로");
    const button = host.querySelector(
      '[data-testid="desktop-notifications-enable"]'
    ) as HTMLButtonElement;
    expect(button.textContent).toBe(DESKTOP_NOTIFICATION_ENABLE_LABEL);
    expect(button.parentElement?.className).toContain("flex-wrap");
    expect(button.parentElement?.className).toContain("items-center");
    expect(button.className).not.toContain("w-full");
    act(() => button.click());
    expect(onRequest).toHaveBeenCalledTimes(1);

    act(() =>
      mountedRoot?.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(DesktopNotificationPermissionPanel, {
            permission: "default",
            requesting: true,
            onRequest,
          }),
        })
      )
    );
    const busy = host.querySelector(
      '[data-testid="desktop-notifications-enable"]'
    ) as HTMLButtonElement;
    expect(busy.textContent).toBe(DESKTOP_NOTIFICATION_REQUESTING_LABEL);
    expect(busy.getAttribute("aria-busy")).toBe("true");
  });

  it("shows the macOS notification-settings sentence when denied", () => {
    const host = mount(
      createElement(DesktopNotificationPermissionPanel, {
        permission: "denied",
        requesting: false,
        onRequest: () => undefined,
      })
    );
    expect(
      host
        .querySelector('[data-testid="desktop-notifications-permission"]')
        ?.getAttribute("data-state")
    ).toBe("denied");
    expect(
      host.querySelector('[data-testid="desktop-notifications-denied"]')
        ?.textContent
    ).toBe(DESKTOP_NOTIFICATION_DENIED_MESSAGE);
    expect(DESKTOP_NOTIFICATION_DENIED_MESSAGE).toContain("시스템 설정");
    expect(DESKTOP_NOTIFICATION_DENIED_MESSAGE).not.toContain("브라우저");
    expect(DESKTOP_NOTIFICATION_DENIED_MESSAGE).not.toContain("새로고침");
  });

  // #2684: macOS는 한 번 정한 앱에 다시 묻지 않는다. 막혔을 때 길은 시스템 설정뿐이라 그 단추가 배너 안에 선다.
  it("denied in the desktop app: 「시스템 설정 열기」 opens the OS settings", () => {
    const onOpenSettings = vi.fn();
    const host = mount(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(DesktopNotificationPermissionPanel, {
          permission: "denied",
          requesting: false,
          onRequest: () => undefined,
          onOpenSettings,
        }),
      })
    );
    const banner = host.querySelector('[data-testid="desktop-notifications-denied"]');
    const button = banner?.querySelector("button");
    expect(button?.textContent).toBe("시스템 설정 열기");
    expect(host.querySelector('[data-testid="desktop-notifications-enable"]')).toBeNull();
    act(() => button?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("denied in a browser tab: no 「시스템 설정 열기」, even when a handler is passed", () => {
    const host = mount(
      createElement(DesktopNotificationPermissionPanel, {
        permission: "denied",
        requesting: false,
        onRequest: () => undefined,
        surface: "browser",
        onOpenSettings: () => undefined,
      })
    );
    expect(host.querySelector('[data-testid="desktop-notifications-denied"] button')).toBeNull();
  });

  it("granted and default show no settings button", () => {
    for (const permission of ["granted", "default"] as const) {
      const host = mount(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(DesktopNotificationPermissionPanel, {
            permission,
            requesting: false,
            onRequest: () => undefined,
            onOpenSettings: () => undefined,
          }),
        })
      );
      const labels = Array.from(host.querySelectorAll("button"), (b) => b.textContent);
      expect(labels, permission).not.toContain("시스템 설정 열기");
      expect(host.textContent, permission).not.toContain("시스템 설정 열기");
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
    }
  });

  it("shows the unsupported banner for a webview without the shell", () => {
    const host = mount(
      createElement(DesktopNotificationPermissionPanel, {
        permission: "unsupported",
        requesting: false,
        onRequest: () => undefined,
      })
    );
    expect(
      host
        .querySelector('[data-testid="desktop-notifications-permission"]')
        ?.getAttribute("data-state")
    ).toBe("unsupported");
    expect(
      host.querySelector('[data-testid="desktop-notifications-unsupported"]')
        ?.textContent
    ).toBe(DESKTOP_NOTIFICATION_UNSUPPORTED_MESSAGE);
  });
});

describe("DesktopNotificationGroup", () => {
  it("turns the request button to 요청 중, then moves focus onto 켜짐", async () => {
    let grant: ((value: string) => void) | null = null;
    requestPermission.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          grant = resolve;
        })
    );
    const host = mount(createElement(DesktopNotificationGroup));
    await act(async () => {
      await Promise.resolve();
    });
    const button = host.querySelector(
      '[data-testid="desktop-notifications-enable"]'
    ) as HTMLButtonElement;
    expect(button.textContent).toBe(DESKTOP_NOTIFICATION_ENABLE_LABEL);
    button.focus();
    expect(document.activeElement).toBe(button);

    act(() => button.click());
    expect(
      (
        host.querySelector(
          '[data-testid="desktop-notifications-enable"]'
        ) as HTMLButtonElement
      ).textContent
    ).toBe(DESKTOP_NOTIFICATION_REQUESTING_LABEL);

    await act(async () => {
      grant?.("granted");
    });
    expect(
      host
        .querySelector('[data-testid="desktop-notifications-permission"]')
        ?.getAttribute("data-state")
    ).toBe("granted");
    const granted = host.querySelector(
      '[data-testid="desktop-notifications-granted"]'
    );
    expect(granted?.getAttribute("role")).toBe("status");
    expect(host.textContent).toContain(DESKTOP_NOTIFICATION_GRANTED_LABEL);
    expect(document.activeElement).toBe(granted);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("denied: the settings button asks the shell to open 시스템 설정 › 알림 (#2684)", async () => {
    readPermission.mockResolvedValue("denied");
    const host = mount(
      createElement(LocaleProvider, { locale: ko, children: createElement(DesktopNotificationGroup) })
    );
    await act(async () => {
      await Promise.resolve();
    });
    const button = host.querySelector(
      '[data-testid="desktop-notifications-denied"] button'
    ) as HTMLButtonElement | null;
    expect(button?.textContent).toBe("시스템 설정 열기");
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(openSettings).toHaveBeenCalledTimes(1);
    // 여는 것은 권한을 묻는 일이 아니다.
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("re-reads permission when the window is focused again", async () => {
    let native = "denied";
    readPermission.mockImplementation(async () => native);
    const host = mount(createElement(DesktopNotificationGroup));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      host
        .querySelector('[data-testid="desktop-notifications-permission"]')
        ?.getAttribute("data-state")
    ).toBe("denied");

    native = "granted";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(
      host
        .querySelector('[data-testid="desktop-notifications-permission"]')
        ?.getAttribute("data-state")
    ).toBe("granted");
  });

  it("locks kind toggles to the unsupported reason", async () => {
    readPermission.mockResolvedValue("unsupported");
    const host = mount(createElement(DesktopNotificationGroup));
    await act(async () => {
      await Promise.resolve();
    });
    const reason = host.querySelector(
      '[data-testid="desktop-notifications-unsupported"]'
    );
    expect(reason?.textContent).toBe(DESKTOP_NOTIFICATION_UNSUPPORTED_MESSAGE);
    expect(reason?.id).toBeTruthy();
    const mention = host.querySelector(
      '[data-testid="desktop-notification-kind-mention"]'
    ) as HTMLButtonElement;
    const approval = host.querySelector(
      '[data-testid="desktop-notification-kind-approval"]'
    ) as HTMLButtonElement;
    expect(mention.disabled).toBe(true);
    expect(approval.disabled).toBe(true);
    expect(mention.getAttribute("aria-describedby")).toContain(reason!.id);
    expect(approval.getAttribute("aria-describedby")).toContain(reason!.id);
    act(() => mention.click());
    expect(mention.getAttribute("aria-checked")).toBe("true");
  });

  it("writes a kind toggle to this-device storage", async () => {
    const host = mount(createElement(DesktopNotificationGroup));
    await act(async () => {
      await Promise.resolve();
    });
    const mention = host.querySelector(
      '[data-testid="desktop-notification-kind-mention"]'
    ) as HTMLButtonElement;
    expect(mention.getAttribute("aria-checked")).toBe("true");
    expect(mention.disabled).toBe(false);
    act(() => mention.click());
    expect(mention.getAttribute("aria-checked")).toBe("false");
    expect(
      host.querySelector('[data-testid="desktop-notification-kind-approval"]')
    ).not.toBeNull();
    expect(host.textContent).not.toContain("준비");
  });

  it("종류 × 채널 표: 기본값, DM 배너는 꺼짐·DM 독 배지는 켬(#5660), 폰 열은 정보뿐 (#3339)", async () => {
    const host = mount(createElement(DesktopNotificationGroup));
    await act(async () => {
      await Promise.resolve();
    });
    const box = (id: string) =>
      host.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;
    for (const id of ["approval", "pane-waiting", "mention", "thread-reply", "work-mine-done"]) {
      expect(box(`desktop-notification-kind-${id}`).getAttribute("aria-checked")).toBe("true");
    }
    expect(box("desktop-notification-kind-dm").getAttribute("aria-checked")).toBe("false");
    // 안 읽은 DM은 메뉴 막대 점·독 배지를 켠다(owner 11-11). 배너(OS 알림 열)는 그대로 기본 끔이다.
    expect(box("desktop-notification-dock-dm").getAttribute("aria-checked")).toBe("true");
    expect(box("desktop-notification-dock-badge").getAttribute("aria-checked")).toBe("true");
    // 폰 푸시 열에는 입력이 없다(폰 설정은 폰 앱에서).
    const rows = host.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.querySelectorAll('td:last-child input, td:last-child [role="switch"]')).toHaveLength(0);
    }
    // OS 알림 열의 스위치는 스위치를 가진 일곱 종류(팀 작업 끝남은 「연결 전」)와 같다.
    expect(
      host.querySelectorAll('[data-testid="desktop-notification-kinds"] tbody td:nth-child(2) [role="switch"]')
    ).toHaveLength(7);
    expect(host.textContent).toContain("팀 작업 끝남");
    act(() => box("desktop-notification-kind-dm").click());
    expect(box("desktop-notification-kind-dm").getAttribute("aria-checked")).toBe("true");
  });
});

describe("참여한 스레드의 새 답글 행 (#4890)", () => {
  async function mountKorean(): Promise<HTMLElement> {
    const host = mount(
      createElement(LocaleProvider, { locale: ko, children: createElement(DesktopNotificationGroup) })
    );
    await act(async () => {
      await Promise.resolve();
    });
    return host;
  }
  const row = (host: HTMLElement) =>
    host.querySelector('[data-testid="desktop-notification-kind-thread-reply"]')!.closest("tr")!;

  it("사전에서 읽은 이름·설명으로 서고, 기본은 켜짐이며, 독 배지는 세고(#5660) 폰 푸시 열은 「곧 열려요」다", async () => {
    const host = await mountKorean();
    const target = row(host);
    expect(target.textContent).toContain("참여한 스레드의 새 답글");
    expect(target.textContent).toContain("따라가는 스레드에 남이 쓴 새 답글이에요.");
    const toggle = host.querySelector('[data-testid="desktop-notification-kind-thread-reply"]') as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("참여한 스레드의 새 답글 OS 알림");
    const cells = target.querySelectorAll("td");
    expect(cells[1]?.textContent).toBe("수에 포함");
    expect(cells[2]?.textContent).toBe("곧 열려요");
  });

  it("끄면 이 기기의 설정에만 저장된다 — 폰에는 스위치가 없다(서버 저장소가 생기기 전의 가짜 토글을 만들지 않는다)", async () => {
    const host = await mountKorean();
    const toggle = host.querySelector('[data-testid="desktop-notification-kind-thread-reply"]') as HTMLButtonElement;
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(desktopNotificationKinds()["thread-reply"]).toBe(false);
    expect(JSON.parse(localStorage.getItem("momo.web.notifications.v1") ?? "{}")["thread-reply"]).toBe(false);
    expect(row(host).querySelectorAll('td:last-child input, td:last-child [role="switch"]')).toHaveLength(0);
  });
});

