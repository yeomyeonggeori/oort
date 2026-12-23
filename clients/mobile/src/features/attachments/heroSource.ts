import {useCallback, useRef, useState} from 'react';
import {Dimensions, type View} from 'react-native';
import {validStageRect, type StageRect} from '@momo/core/lib/stageTransition';

export type MeasureHeroSource = (id: string) => Promise<StageRect | null>;
/** Per-message registry: stable attachment IDs survive paging; unmounted tiles have no destination. */
export function useHeroSources() {
  const nodes = useRef(new Map<string, View>());
  const register = useCallback((id: string, node: View | null) => {
    if (node) nodes.current.set(id, node);
    else nodes.current.delete(id);
  }, []);
  const measure = useCallback<MeasureHeroSource>(id => new Promise(resolve => {
    const node = nodes.current.get(id);
    if (!node) { resolve(null); return; }
    // Measurement must not strand the close control if Fabric drops a callback after unmount.
    const timeout = setTimeout(() => resolve(null), 100);
    node.measureInWindow((x, y, width, height) => {
      clearTimeout(timeout);
      const rect = {x, y, width, height};
      resolve(nodes.current.get(id) === node && validStageRect(rect) ? rect : null);
    });
  }), []);
  const has = (id: string) => nodes.current.has(id);
  return {register, measure, has};
}

/** 격자에서 연 전체 보기. `pending`은 누른 칸을 재는 중이다. */
export interface GridStageViewing {
  index: number;
  origin: StageRect | null;
  pending: boolean;
}

/**
 * 격자(사진 · 동영상)에서 연 전체 보기 — 누른 칸에서 자라며 열리고, 닫으면 지금 보던 장의 칸으로 돌아간다. 움직임은
 * `AttachmentViewer`의 것 그대로이고(동작 줄이기면 바로 열고 닫는다) 여기는 **어느 칸인가**만 안다.
 *
 * 돌아갈 칸이 화면 끝이나 머리 · 붙은 제목 뒤에 걸쳐 있으면 **보이는 만큼**으로 줄어들고, 거의 다 가려졌으면 자리가 없는 것으로 쳐서 아래로
 * 물러난다(머리 뒤로 날아 들어가지 않는다). `coveredTop`은 격자 창 위쪽을 덮는 붙은 제목의 높이다.
 */
export function useGridStage() {
  const {register, measure, has} = useHeroSources();
  const [viewing, setViewing] = useState<GridStageViewing | null>(null);
  const windowRef = useRef<View | null>(null);
  const coveredTop = useRef(0);
  const open = useCallback(
    (index: number, id: string, still: boolean) => {
      // 영상과 못 그리는 형식은 맞는 사진 모양이 없어 자라지 않고 바로 선다.
      const opening: GridStageViewing = {index, origin: null, pending: still && has(id)};
      setViewing(opening);
      if (!opening.pending) return;
      void measure(id).then(origin => {
        setViewing(current => (current === opening ? {...opening, origin, pending: false} : current));
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `has`는 같은 ref 를 읽는다.
    [measure],
  );
  const close = useCallback(() => setViewing(null), []);
  const measureSource = useCallback<MeasureHeroSource>(
    async id => {
      const [rect, top] = await Promise.all([measure(id), windowTop(windowRef.current)]);
      return rect === null ? null : visiblePart(rect, (top ?? 0) + coveredTop.current, Dimensions.get('window').height);
    },
    [measure],
  );
  return {viewing, open, close, register, measureSource, windowRef, coveredTop};
}

/** 칸에서 `top` ~ `bottom` 사이에 보이는 부분. 4분의 1도 안 보이면 `null`. */
function visiblePart(rect: StageRect, top: number, bottom: number): StageRect | null {
  const y = Math.max(rect.y, top);
  const height = Math.min(rect.y + rect.height, bottom) - y;
  return height >= rect.height / 4 ? {...rect, y, height} : null;
}

/** 격자 창의 윗변(창 좌표). 잴 수 없으면 `null` — 닫기가 기다리다 멈추지 않게 짧게 끊는다. */
function windowTop(node: View | null): Promise<number | null> {
  return new Promise(resolve => {
    if (node === null || typeof node.measureInWindow !== 'function') {
      resolve(null);
      return;
    }
    const timeout = setTimeout(() => resolve(null), 100);
    node.measureInWindow((_x, y) => {
      clearTimeout(timeout);
      resolve(Number.isFinite(y) ? y : null);
    });
  });
}
