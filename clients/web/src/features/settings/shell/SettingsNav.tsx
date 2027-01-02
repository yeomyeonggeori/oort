import type { KeyboardEvent } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Ban,
  Bell,
  Brain,
  Building2,
  ChartColumn,
  Download,
  Flag,
  Keyboard,
  MonitorSmartphone,
  Newspaper,
  Palette,
  Server,
  ShieldCheck,
  FileLock2,
  Sparkles,
  Terminal,
  UserRound,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { UpdateButton } from "@/features/updates/UpdateButton";
import { cn } from "@/design/lib/cn";
import { useMessages } from "@/i18n/useMessages";
import {
  SETTINGS_GROUPS,
  settingsGroupLabel,
  settingsSectionLabel,
  type SettingsSectionId,
  type SettingsSectionMeta,
} from "../settingsNav";

// 설정 목록 (#3578 S1). 앱 사이드바와 **같은 행 문법**이다(`sidebar-row` ·
// `sidebar-row-selected`: 34px, 아이콘 18, 선택은 `--selected-row` 면). 그룹은 라벨과
// 위 여백뿐이고 선·상자가 없다(앞 판의 세로선·구분 상자가 허공에 떴다).
//
// 아이콘은 lucide 정적 named import다(ADR-0172). 의미는 라벨이 지고 아이콘은 훑어
// 찾는 것을 돕는 장식이므로 `aria-hidden`이다.

const ICONS: Record<SettingsSectionId, LucideIcon> = {
  profile: UserRound,
  appearance: Palette,
  notifications: Bell,
  shortcuts: Keyboard,
  devices: MonitorSmartphone,
  security: ShieldCheck,
  aiConsent: FileLock2,
  myReports: Flag,
  blockedPeople: Ban,
  workspace: Building2,
  members: UsersRound,
  memory: Brain,
  usage: ChartColumn,
  code: Server,
  updates: Download,
  releaseNotes: Newspaper,
  devTools: Terminal,
  aiHub: Sparkles,
};

const ROW_CLASS =
  "settings-nav-item sidebar-row tap-target text-left hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring";

export function SettingsNav({
  sections,
  current,
  onSelect,
  onBack,
  onKeyDown,
  registerRef,
}: {
  sections: SettingsSectionMeta[];
  current: SettingsSectionId;
  onSelect: (item: SettingsSectionMeta) => void;
  onBack: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  registerRef: (id: SettingsSectionId, el: HTMLButtonElement | null) => void;
}) {
  const messages = useMessages();
  return (
    <nav
      aria-label={messages.formatMessage("settings.shellD.navAriaLabel")}
      onKeyDown={onKeyDown}
      className="settings-nav p-2"
      data-testid="settings-nav"
    >
      {/* 폰 폭에서 나가는 단추는 미는 줄 밖에 선다(#8057): 줄 안에 있으면 뒤쪽 섹션을 고른 순간 화면 밖으로 밀려났다. 그 폭에서는
          화살표만 보이고 이름은 접근 이름으로 남는다. 가로로 미는 상자는 아래 줄 하나라 `data-scroll-x`도 그 줄에만 있다. */}
      <div className="settings-nav-group first:pt-0">
        <button
          type="button"
          onClick={onBack}
          aria-label={messages.formatMessage("settings.shellD.backToApp")}
          data-testid="settings-back-to-app"
          className={ROW_CLASS}
        >
          <span data-row-icon>
            <ArrowLeft aria-hidden />
          </span>
          <span className="wide-only">{messages.formatMessage("settings.shellD.backToApp")}</span>
        </button>
      </div>
      <div className="settings-nav-strip" data-scroll-x="" data-testid="settings-section-strip">
      {SETTINGS_GROUPS.map((group) => {
        const items = sections.filter((item) => item.group === group);
        if (items.length === 0) return null;
        const groupLabel = settingsGroupLabel(group, messages);
        return (
          <div key={group} role="group" aria-label={groupLabel} className="settings-nav-group">
            <p aria-hidden="true" className="settings-nav-label">
              {groupLabel}
            </p>
            <ul className="settings-nav-list">
              {items.map((item) => {
                const Icon = ICONS[item.id];
                const active = current === item.id;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      ref={(el) => registerRef(item.id, el)}
                      onClick={() => onSelect(item)}
                      aria-current={active ? "page" : undefined}
                      data-testid={`settings-nav-${item.id}`}
                      data-link={item.link}
                      className={cn(ROW_CLASS, active && "sidebar-row-selected")}
                    >
                      <span data-row-icon>
                        <Icon aria-hidden />
                      </span>
                      {settingsSectionLabel(item, messages)}
                      {item.link ? (
                        <span data-row-icon className="ms-auto">
                          <ArrowUpRight aria-hidden />
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      <SettingsUpdatePill />
      </div>
    </nav>
  );
}

/**
 * 설정 전면에는 사이드바가 없다: 새 판이 있는 동안 같은 알약·카드를 목록 아래에 세운다(#8115). 앱 화면의 알약과 같은 조건이라
 * 어느 화면에서든 받고, 다시 시작할지 답할 수 있다. 언제 서는지는 알약이 정한다: 알약이 없으면 이 칸은 비어 접힌다(`empty:hidden`).
 */
function SettingsUpdatePill() {
  return (
    // 목록 스크롤 바닥에 붙는다(sticky): 창이 낮아 목록이 넘쳐도 알약 · 카드가 창 안에 선다(수리 3회차 M1). 바닥 색(`canvas-mid`)을 깔아
    // 아래로 지나가는 목록 글자가 알약 뒤로 비치지 않게 하고, 목록의 아래 안쪽 여백(8px)까지 덮는다(`-bottom-2`).
    <div className="settings-nav-group sticky -bottom-2 bg-canvas-mid pb-4 empty:hidden" data-testid="settings-update-pill">
      <UpdateButton placement="row" />
    </div>
  );
}
