// 켤 때의 하늘(`modules/momo-launch-native`)의 대역 (#8097). 시험에는 네이티브가 없으므로 건넨 말을 적어 두고, 소식은 시험이 대신 보낸다.
import {act} from '@testing-library/react-native';

type Turn = 'ink' | 'end' | 'retry';
type Call = [name: string, value: unknown];

const heard = new Set<(turn: {what: Turn}) => void>();
export const sky = {up: true, calls: [] as Call[]};
const note = (name: string) => (...values: unknown[]) => void sky.calls.push([name, values.length > 1 ? values : values[0]]);

export const skyNative = {
  standing: () => sky.up,
  open: note('open'),
  prepare: note('prepare'),
  rest: note('rest'),
  say: note('say'),
  dismiss: note('dismiss'),
  addListener: (_event: 'turn', listener: (turn: {what: Turn}) => void) => {
    heard.add(listener);
    return {remove: () => heard.delete(listener)};
  },
};

export function resetSky(): void {
  sky.up = true;
  sky.calls.length = 0;
}
/** 그 이름으로 건넨 값들. */
export const told = (name: string): unknown[] => sky.calls.filter(call => call[0] === name).map(call => call[1]);
/** 네이티브가 소식을 보낸다. */
export const turn = (what: Turn) =>
  act(async () => {
    if (what === 'end') sky.up = false;
    [...heard].forEach(listener => listener({what}));
  });
