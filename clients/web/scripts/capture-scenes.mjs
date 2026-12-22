// 캡처 장면 실행기 (#8032). `capture-screens.mjs`는 한 장면이 던지면 거기서 전부 멈췄다: 여덟 갈래 중 일곱이 첫 실패 뒤의
// 화면을 하나도 남기지 못했다. 장면을 이 실행기로 감싸면 실패는 적어 두고 다음 장면으로 간다.
//
//   CAPTURE_SCENES=channel-create,mobile-*   # 이름(또는 묶음 이름)으로 고른다. `*`는 아무 글자나.
//
// 고르기는 **묶음 이름**에도 걸린다: `CAPTURE_SCENES=welcome`은 welcome 묶음의 장면을 전부 찍는다.

/** @param {string | undefined} raw */
export function parseScenePatterns(raw) {
  return (raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** @param {string} pattern @param {string} name */
export function sceneMatches(pattern, name) {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name);
}

/**
 * @param {{
 *   patterns?: string[],
 *   beforeScene?: (name: string) => unknown,
 *   afterScene?: (name: string, failed: boolean) => unknown,
 *   onFailure?: (failure: { name: string, scheme: string, error: unknown }) => unknown,
 *   isFatal?: () => boolean,
 * }} [options] `isFatal`이 참이면 실패를 삼키지 않는다: 프리뷰나 브라우저가 죽은 뒤의 장면은 전부 거짓 실패다.
 */
export function createSceneRun({
  patterns = [],
  beforeScene = () => undefined,
  afterScene = () => undefined,
  onFailure = () => undefined,
  isFatal = () => false,
} = {}) {
  const known = new Set();
  const used = new Set();
  const failures = [];
  const groups = [];
  let ran = 0;

  function selected(name) {
    if (patterns.length === 0) return true;
    const hits = patterns.filter((pattern) =>
      [...groups, name].some((candidate) => sceneMatches(pattern, candidate))
    );
    for (const hit of hits) used.add(hit);
    return hits.length > 0;
  }

  async function record(name, scheme, error) {
    if (isFatal()) throw error;
    const failure = { name, scheme, error };
    failures.push(failure);
    await onFailure(failure);
  }

  return {
    failures,
    known,
    get ran() {
      return ran;
    },
    /** 고른 이름 중 아무 장면에도 걸리지 않은 것. 오타가 「0장, 초록」이 되지 않게 끝에서 실패로 센다. */
    unusedPatterns: () => patterns.filter((pattern) => !used.has(pattern)),

    /** 장면 하나. 던지면 적고 넘어간다. 고르지 않은 장면은 부르지 않는다. */
    async scene(name, scheme, run) {
      known.add(name);
      if (!selected(name)) return;
      ran += 1;
      let failed = false;
      await beforeScene(name);
      try {
        await run();
      } catch (error) {
        failed = true;
        await record(name, scheme, error);
      } finally {
        await afterScene(name, failed);
      }
    },

    /** 장면 묶음. 안의 장면이 스스로 골라지므로 언제나 들어가고, 장면 밖에서 던진 것은 묶음 이름으로 적는다. */
    async group(name, scheme, run) {
      groups.push(name);
      try {
        await run();
      } catch (error) {
        await record(name, scheme, error);
      } finally {
        groups.pop();
      }
    },
  };
}
