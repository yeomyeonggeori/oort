import type {MomoAppRunsNative} from '../../src/features/appRuns/native';

/**
 * 네이티브 장부(`modules/momo-app-runs-native`)의 메모리 대역 (#8174). 진짜 규칙은 `sim-check` 가 Swift 로 잰다. 여기서는 화면 코드가 그 규칙 위에서
 * 언제 무엇을 부르는지만 잰다: 줄에서 덜어 내 묶는 일은 한 번에, 지워진 묶음은 늦은 답이 되살리지 못하고, 끄면 아무것도 남지 않는다.
 */
interface Line {day: string; appVersion: string; build: string; sessions: number; endedUnknown: number}
interface Pending {batch: string; lines: Line[]; notBefore?: number}

const same = (a: Line, b: Line) => a.day === b.day && a.appVersion === b.appVersion && a.build === b.build;

export class FakeLedger implements MomoAppRunsNative {
  counts = true;
  off = false;
  /** 거짓이면 파일에 적지 못한다(저장 공간이 꽉 찼거나 잠긴 폰). */
  writes = true;
  /** 지금 열려 있는 서버. 로그인 전은 null. */
  slot: string | null = null;
  lines = new Map<string | null, Line[]>();
  pending = new Map<string, Pending>();

  reset(): void {
    this.off = false;
    this.writes = true;
    this.slot = null;
    this.lines.clear();
    this.pending.clear();
  }
  /** 파일이 남아 있는가. */
  get exists(): boolean {
    return this.lines.size > 0 || this.pending.size > 0;
  }
  /** 지금 열린 서버에서 끝난 몫. */
  used(sessions: number, over: Partial<Line> = {}): void {
    if (this.off) return;
    const known = this.lines.get(this.slot) ?? [];
    this.lines.set(this.slot, [...known, {day: '2026-12-24', appVersion: '0.1.52', build: '3120', sessions, endedUnknown: 0, ...over}]);
  }

  isOn = () => !this.off;
  setOn = (on: boolean) => {
    this.off = !on;
    if (on) return;
    this.slot = null;
    this.lines.clear();
    this.pending.clear();
  };
  openServer = (slot: string) => {
    if (this.off) return;
    this.slot = slot;
    const early = this.lines.get(null);
    if (early === undefined) return;
    this.lines.delete(null);
    this.lines.set(slot, [...(this.lines.get(slot) ?? []), ...early]);
  };
  closeServer = () => {
    this.slot = null;
  };
  forgetServer = (slot: string) => {
    if (!this.writes) return false;
    this.dropUnsent(slot);
    if (this.slot === slot) this.slot = null;
    return true;
  };
  dropUnsent = (slot: string) => {
    this.lines.delete(slot);
    this.pending.delete(slot);
  };
  unsent = (slot: string) =>
    this.off ? null : JSON.stringify({lines: this.lines.get(slot) ?? [], pending: this.pending.get(slot) ?? null});
  seal = (slot: string, batch: string, raw: string) => {
    const taken = JSON.parse(raw) as Line[];
    const left = (this.lines.get(slot) ?? []).map(line => ({...line}));
    if (this.off || this.pending.has(slot)) return false;
    for (const part of taken) {
      const line = left.find(one => same(one, part));
      if (line === undefined || line.sessions < part.sessions) return false;
      line.sessions -= part.sessions;
      line.endedUnknown -= part.endedUnknown;
    }
    this.lines.set(slot, left.filter(line => line.sessions > 0));
    this.pending.set(slot, {batch, lines: taken});
    return true;
  };
  keepPending = (batch: string, raw: string, notBefore: number | null) => {
    const lines = JSON.parse(raw) as Line[];
    for (const [slot, known] of this.pending) {
      if (known.batch !== batch) continue;
      if (lines.length === 0) this.pending.delete(slot);
      else this.pending.set(slot, {batch, lines, ...(notBefore === null ? {} : {notBefore})});
    }
  };
}

export const ledger = new FakeLedger();
