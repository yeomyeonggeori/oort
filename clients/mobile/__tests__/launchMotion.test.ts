import {readFileSync} from 'node:fs';
import path from 'node:path';

import {LAUNCH_VIEW} from '../src/boot/launchSky';

// =============================================================================
// 켤 때의 혜성이 확정 시안 그대로인가 (#8097). 움직임은 Swift가 셈하므로(`modules/momo-launch-native`) 여기서는 상수를 견준다: 길의 점 · 도는 시간 · 틈 ·
// 스프링. 셈의 결과(때마다의 자리와 틈)는 같은 표를 읽는 `sim-check/run.sh` 가 견준다.
//
// 길은 「가」로 정했고 「나」로 바뀔 수 있다. 둘 다 지킨다.
// =============================================================================

const MODULE = path.join(__dirname, '../modules/momo-launch-native');
const swift = readFileSync(path.join(MODULE, 'ios/MomoLaunchMotion.swift'), 'utf8');
type Stop = [number, number] | {seat: [number, number]};
const table = JSON.parse(readFileSync(path.join(MODULE, 'sim-check/launchCases.json'), 'utf8')) as {
  chosen: string;
  values: Record<string, number | number[]>;
  roads: Record<string, {from: Stop; legs: Stop[][]; run: number; tail: number}>;
};

const stops = (text: string): Stop[] =>
  [...text.matchAll(/\.(at|seat)\((-?[\d.]+), (-?[\d.]+)\)/g)].map(([, kind, x, y]) => (kind === 'at' ? [Number(x), Number(y)] : {seat: [Number(x), Number(y)]}));
function road(name: string) {
  const [, from, legs, run, tail] = new RegExp(`static let ${name} = LaunchRoad\\(\\s*from: (.+),\\s*legs: \\[([\\s\\S]*?)\\n    \\],\\s*run: ([\\d.]+), tail: ([\\d.]+)\\)`).exec(swift)!;
  return {from: stops(from!)[0], legs: legs!.trim().split('\n').map(stops), run: Number(run), tail: Number(tail)};
}
/** `name = 값` · `[값, 값]` · `LaunchSpring(…)` · `LaunchCurve(…)` 의 수들. */
function value(name: string): number | number[] {
  const [, text] = new RegExp(`\\b${name} = (LaunchSpring\\([^)]*\\)|LaunchCurve\\([^)]*\\)|\\[[^\\]]*\\]|[\\d.]+)`).exec(swift.slice(swift.indexOf('enum LaunchValue')))!;
  const all = (text!.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
  return /^[\d.]+$/.test(text!) ? all[0]! : all;
}

it.each(['ga', 'na'])('길 「%s」의 점과 시간이 시안과 같다', name => {
  expect(road(name)).toEqual(table.roads[name]);
});

it('고른 길은 「가」이고, 고르는 자리는 하나다', () => {
  expect(table.chosen).toBe('ga');
  expect(swift.match(/static let chosen = (\w+)/g)).toEqual(['static let chosen = ga']);
});

it('틈 · 머리 · 스프링 · 앉는 순간의 값이 시안과 같다', () => {
  const want = table.values;
  for (const name of ['beat', 'pace', 'split', 'wide', 'bow', 'lag', 'suck', 'ball', 'leave', 'bloom', 'knob']) expect([name, value(name)]).toEqual([name, want[name]]);
  expect([...(value('hit') as number[]), value('hitAt'), value('hitDeep')]).toEqual(want.hit);
  expect([...(value('dip') as number[]), value('dipDeep')]).toEqual(want.dip);
  expect(value('frame')).toEqual(want.frame);
  expect([...(value('row') as number[]), value('rowAt'), value('rowStep')]).toEqual(want.row);
});

it('네이티브가 찾는 뷰의 이름이 앱이 단 이름과 같다', () => {
  const stage = readFileSync(path.join(MODULE, 'ios/LaunchStage.swift'), 'utf8');
  expect([...stage.matchAll(/find\("([^"]+)"/g)].map(each => each[1]).sort()).toEqual(Object.values(LAUNCH_VIEW).sort());
});
