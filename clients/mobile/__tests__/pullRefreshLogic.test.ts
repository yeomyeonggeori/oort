import {
  PULL_HEADER_HEIGHT,
  PULL_LOADER_SIZE,
  PULL_SEEN,
  PULL_TRIGGER,
  PULL_TRIGGER_BOTTOM,
  PULL_TRIGGER_TOP,
  pullCrossed,
  pullProgress,
  pullTriggerFor,
  refreshFailed,
} from '../src/design/pullRefresh';

// =============================================================================
// 당겨서 새로고침의 순수 판정 (#3962 · #8126): 문턱 둘(위 70 · 아래 100),
// 열린 자리 56, 로더 크기 34, 거리 → 진행도, 문턱 통과, 재조회 실패 판정.
//
// red proof (이 파일이 지키는 것):
//   - 문턱을 옛 값(147)으로 되돌리면 → 「문턱과 열린 자리」가 붉다
//   - `pullProgress` 의 clamp 를 지우면 → 「1 을 넘지 않는다」가 붉다
//   - `pullCrossed` 경계를 바꾸면 → 「문턱 통과」가 붉다
//   - `refreshFailed` 가 배열을 안 훑으면 → 「묶음 재조회」가 붉다
// =============================================================================

describe('문턱과 열린 자리 (#8126)', () => {
  it('위 문턱 70, 아래 문턱 100, 열린 자리 56, 작은 혜성 크기 34 다', () => {
    expect(PULL_TRIGGER_TOP).toBe(70);
    expect(PULL_TRIGGER_BOTTOM).toBe(100);
    expect(PULL_TRIGGER).toBe(PULL_TRIGGER_TOP);
    expect(PULL_HEADER_HEIGHT).toBe(56);
    expect(PULL_LOADER_SIZE).toBe(34);
    expect(PULL_SEEN).toEqual({from: 0.16, whole: 0.46});
    expect(pullTriggerFor('top')).toBe(70);
    expect(pullTriggerFor('bottom')).toBe(100);
  });

  it('문턱을 넘는 순간 참이다(1pt 모자라면 거짓)', () => {
    expect(pullCrossed(PULL_TRIGGER_TOP - 1, PULL_TRIGGER_TOP)).toBe(false);
    expect(pullCrossed(PULL_TRIGGER_TOP, PULL_TRIGGER_TOP)).toBe(true);
    expect(pullCrossed(PULL_TRIGGER_BOTTOM - 1, PULL_TRIGGER_BOTTOM)).toBe(false);
    expect(pullCrossed(PULL_TRIGGER_BOTTOM, PULL_TRIGGER_BOTTOM)).toBe(true);
    expect(pullCrossed(0, PULL_TRIGGER_TOP)).toBe(false);
    expect(pullCrossed(-10, PULL_TRIGGER_TOP)).toBe(false);
  });
});

describe('진행도', () => {
  it('넘치지 않으면 0, 문턱에서 1, 그 너머로도 1 이다', () => {
    expect(pullProgress(0)).toBe(0);
    expect(pullProgress(24)).toBe(0); // 아래로 스크롤(양수)은 당김이 아니다
    expect(pullProgress(Number.NaN)).toBe(0);
    expect(pullProgress(-PULL_TRIGGER_TOP / 2)).toBeCloseTo(0.5, 10);
    expect(pullProgress(-PULL_TRIGGER_TOP)).toBe(1);
    expect(pullProgress(-PULL_TRIGGER_TOP * 3)).toBe(1);
    expect(pullProgress(-50, PULL_TRIGGER_BOTTOM)).toBeCloseTo(0.5, 10);
    expect(pullProgress(-PULL_TRIGGER_BOTTOM, PULL_TRIGGER_BOTTOM)).toBe(1);
  });

  it('거리에 비례한다', () => {
    for (const f of [0.1, 0.25, 0.75]) {
      expect(pullProgress(-PULL_TRIGGER_TOP * f)).toBeCloseTo(f, 10);
      expect(pullProgress(-PULL_TRIGGER_BOTTOM * f, PULL_TRIGGER_BOTTOM)).toBeCloseTo(f, 10);
    }
  });
});

describe('재조회 결과가 실패인가', () => {
  it('결과를 모르면(void) 실패라고 단정하지 않는다', () => {
    expect(refreshFailed(undefined)).toBe(false);
    expect(refreshFailed(null)).toBe(false);
    expect(refreshFailed('x')).toBe(false);
    expect(refreshFailed(3)).toBe(false);
  });

  it('react-query 결과의 오류 상태를 실패로 본다 (refetch 는 실패해도 던지지 않는다)', () => {
    expect(refreshFailed({isError: true})).toBe(true);
    expect(refreshFailed({status: 'error'})).toBe(true);
    expect(refreshFailed({isError: false, status: 'success'})).toBe(false);
    expect(refreshFailed({})).toBe(false);
  });

  it('묶음 재조회(Promise.all 의 배열)는 하나라도 오류면 실패다', () => {
    expect(refreshFailed([{status: 'success'}, {status: 'success'}])).toBe(false);
    expect(refreshFailed([{status: 'success'}, {isError: true}])).toBe(true);
    expect(refreshFailed([[{status: 'success'}], [{status: 'error'}]])).toBe(true);
    expect(refreshFailed([])).toBe(false);
  });
});
