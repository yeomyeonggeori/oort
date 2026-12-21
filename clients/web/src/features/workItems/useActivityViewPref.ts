import { useCallback, useState } from "react";
import {
  activityViewPrefValue,
  parseActivityViewPref,
  WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY,
} from "@momo/core/features/workItems/activityView";

// 눈 단추 켬/끔(#7292, 증보 H8) — 기기마다 기억한다(계정 · 서버에 올리지 않는다). 열쇠 · 값은 코어 것이다.

function readPref(): boolean {
  try {
    return parseActivityViewPref(window.localStorage.getItem(WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY));
  } catch {
    return false;
  }
}

/** 눈 단추 켬/끔 — 이 기기의 기억(코어 열쇠 · 값). 저장소가 막혀도 화면은 선다. */
export function useActivityViewPref(): readonly [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(readPref);
  const choose = useCallback((next: boolean) => {
    setOn(next);
    try {
      window.localStorage.setItem(WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY, activityViewPrefValue(next));
    } catch {
      // 기기 기억은 편의다.
    }
  }, []);
  return [on, choose] as const;
}
