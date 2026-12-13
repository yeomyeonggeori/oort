// 꾸미기 카드 ① — `appearance.guide` · `appearance.reset`의 값과 사전 키(ADR-0186 증보 v10 C10-2 · C10-4 · C10-17,
// ADR-0229 R64 · R65, #7250). 화면과 떨어진 순수 함수이고 저장하지 않는다.
// - props(G3의 다섯 키)는 의도만 싣는다. 줄 · 지금 값 · 기록 · 바뀔 값은 **보는 기기**의 레코드(`device`)와 꾸미기 지도에서만
//   읽는다. 안내의 인자는 없고, 모르는 명령 · 대상 · 인자는 카드 0이다(C10-3 7).
// - 안내 줄 = 지도에서 `agent: "live"`인 항목. 초기화 대상 = 레코드 칸이 있는 지도 항목 · 그 항목이 든 설정 카드(묶음) ·
//   `all` · `last` · `agentChanges`.
// - 「기본」은 앱의 기본값이다. 기록(`marks`)에 직전 값이 없어 `last` · `agentChanges`도 기본값으로 돌린다.
// - 이 기기의 사진 배경은 바뀔 값에 넣지 않고 알린다. 부탁한 사람이 아닌 멤버에게는 제목 키 하나뿐이다(G4).

import type { PlainMessageKey } from "../i18n/keys";
import { DEFAULT_APPEARANCE, appearanceValues, type AppearanceV2 } from "./appearance";
import { APPEARANCE_LAYOUT, CUSTOMIZE_MAP, type CustomizeItem, type CustomizeItemId } from "./customizeMap";

type CustomizeMapLike = Readonly<Record<CustomizeItemId, CustomizeItem>>;

/** 지도 항목 → 모양 레코드의 칸. 칸이 따로 없는 항목(유리 투명도 · 대화 뒤 배경 등)은 초기화 대상이 아니다. */
const ITEM_FIELD: Partial<Record<CustomizeItemId, string>> = {
  scheme: "scheme", theme: "theme", accent: "signal", glass: "glass", prominentActive: "prominentActive",
  wallpaper: "wallpaper", wallpaperMotion: "animateWallpaper", sidebarColor: "overrides", fontSans: "fontSans", fontMono: "fontMono",
  fontSize: "fontSize", density: "density", threadLayout: "threadLayout", bubble: "bubble",
};

export const APPEARANCE_CARD_COPY = {
  guideTitle: "timeline.appearanceCard.guideTitle",
  guideFooter: "timeline.appearanceCard.guideFooter",
  guideEmpty: "timeline.appearanceCard.guideEmpty",
  resetTitle: "timeline.appearanceCard.resetTitle",
  resetEmpty: "timeline.appearanceCard.resetEmpty",
  keptPhoto: "settings.thisSetting.keptPhoto",
} as const satisfies Record<string, PlainMessageKey>;

/** `anchor`는 설정 › 모양에서 그 항목의 첫 줄, `current`는 이 기기의 지금 값(레코드 칸이 없으면 `undefined`). */
export interface AppearanceGuideRow { item: CustomizeItemId; anchor: string | null; current: unknown }
export interface AppearanceResetChange { item: CustomizeItemId; from: unknown; to: unknown }

export type AppearanceCardModel =
  | { kind: "guide"; titleKey: PlainMessageKey; rows: AppearanceGuideRow[]; emptyKey: PlainMessageKey | null; footerKey: PlainMessageKey }
  | { kind: "reset"; titleKey: PlainMessageKey; changes: AppearanceResetChange[]; canApply: boolean; emptyKey: PlainMessageKey | null; photoKeptKey: PlainMessageKey | null }
  /** 부탁한 사람이 아닌 멤버: 값을 실을 칸이 없다. */
  | { kind: "other"; titleKey: PlainMessageKey };

export interface AppearanceCardInput {
  commandId: string;
  args: unknown;
  viewer: "requester" | "other";
  /** 보는 기기의 모양 레코드. 기기마다 다르면 결과도 다르다. */
  device: AppearanceV2<string>;
  map?: CustomizeMapLike;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ids = (map: CustomizeMapLike) => Object.keys(map) as CustomizeItemId[];
const resetItems = (map: CustomizeMapLike) => ids(map).filter((id) => ITEM_FIELD[id] !== undefined);
const valuesOf = (state: AppearanceV2<string>) => appearanceValues(state) as unknown as Record<string, unknown>;

/** 묶음 id(설정 카드) → 그 카드에 든 초기화 항목. 항목이 없는 카드는 묶음이 아니다. */
function resetGroups(map: CustomizeMapLike): Map<string, CustomizeItemId[]> {
  const items = new Set(resetItems(map));
  const groups = new Map<string, CustomizeItemId[]>();
  for (const card of APPEARANCE_LAYOUT) {
    const inCard = [...new Set(card.rows.flatMap((row) => ("item" in row && items.has(row.item) ? [row.item] : [])))];
    if (inCard.length) groups.set(card.card, inCard);
  }
  return groups;
}

/** 이 빌드가 아는 `appearance.reset` 대상 전부. 항목 · 묶음은 지도에서 나온다. */
export function appearanceResetTargets(map: CustomizeMapLike = CUSTOMIZE_MAP): string[] {
  return ["all", "last", "agentChanges", ...resetItems(map), ...resetGroups(map).keys()];
}

function targetItems(target: string, device: AppearanceV2<string>, map: CustomizeMapLike): CustomizeItemId[] | null {
  const items = resetItems(map);
  const marked = items.flatMap((item) => {
    const mark = device.marks?.[ITEM_FIELD[item] as keyof NonNullable<AppearanceV2["marks"]>];
    return mark ? [{ item, ...mark }] : [];
  });
  if (target === "all") return items;
  if (target === "agentChanges") return marked.filter((m) => m.source === "agent-card").map((m) => m.item);
  if (target === "last") {
    // 한 번의 변경은 같은 시각을 받은 칸 전부다(`changeAppearance`): 가장 늦은 시각의 칸을 모두 되돌린다.
    const latest = Math.max(-1, ...marked.map((m) => m.changedAtMs ?? -1));
    const lastOnes = marked.filter((m) => m.changedAtMs === latest);
    return lastOnes.map((m) => m.item);
  }
  if ((items as string[]).includes(target)) return [target as CustomizeItemId];
  return resetGroups(map).get(target) ?? null;
}

function resetModel(args: unknown, device: AppearanceV2<string>, map: CustomizeMapLike): AppearanceCardModel | null {
  if (!isPlainObject(args) || Object.keys(args).length !== 1 || typeof args.target !== "string") return null;
  const items = targetItems(args.target, device, map);
  if (items === null) return null;
  const now = valuesOf(device);
  const base = valuesOf(DEFAULT_APPEARANCE);
  const photoKept = items.includes("wallpaper") && (now.wallpaper as { kind?: string } | undefined)?.kind === "image";
  const changes = items
    .filter((item) => !(item === "wallpaper" && photoKept))
    .map((item) => ({ item, from: now[ITEM_FIELD[item]!], to: base[ITEM_FIELD[item]!] }))
    .filter((change) => JSON.stringify(change.from) !== JSON.stringify(change.to));
  return {
    kind: "reset",
    titleKey: APPEARANCE_CARD_COPY.resetTitle,
    changes,
    canApply: changes.length > 0,
    emptyKey: changes.length ? null : APPEARANCE_CARD_COPY.resetEmpty,
    photoKeptKey: photoKept ? APPEARANCE_CARD_COPY.keptPhoto : null,
  };
}

function guideModel(args: unknown, device: AppearanceV2<string>, map: CustomizeMapLike): AppearanceCardModel | null {
  if (args !== undefined && !(isPlainObject(args) && Object.keys(args).length === 0)) return null;
  const now = valuesOf(device);
  const rows = ids(map)
    .filter((id) => map[id].agent === "live")
    .map((item) => {
      const row = APPEARANCE_LAYOUT.flatMap((card) => card.rows).find((r) => "item" in r && r.item === item);
      const field = ITEM_FIELD[item];
      return { item, anchor: row?.anchor ?? null, current: field === undefined ? undefined : now[field] };
    });
  return {
    kind: "guide",
    titleKey: APPEARANCE_CARD_COPY.guideTitle,
    rows,
    emptyKey: rows.length ? null : APPEARANCE_CARD_COPY.guideEmpty,
    footerKey: APPEARANCE_CARD_COPY.guideFooter,
  };
}

/** `appearance.guide` · `appearance.reset` 카드의 모델. 이 둘이 아니거나 인자를 모르면 `null`(카드 0, 본문 글만). */
export function appearanceCardModel(input: AppearanceCardInput): AppearanceCardModel | null {
  const map = input.map ?? CUSTOMIZE_MAP;
  const model =
    input.commandId === "appearance.guide" ? guideModel(input.args, input.device, map)
    : input.commandId === "appearance.reset" ? resetModel(input.args, input.device, map)
    : null;
  if (model === null) return null;
  return input.viewer === "requester" ? model : { kind: "other", titleKey: model.titleKey };
}
