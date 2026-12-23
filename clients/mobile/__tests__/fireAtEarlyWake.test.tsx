import React from 'react';
import {act, render} from '@testing-library/react-native';
import {useFireAt} from '../src/features/agents/railClock';

function Probe({at, onFire}: {at: number; onFire: () => void}) {
  useFireAt(at, onFire);
  return null;
}

describe('useFireAt (#8202)', () => {
  beforeEach(() => jest.useFakeTimers({now: 1_000}));
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('타이머가 마감 바로 앞에서 깨면 부르지 않고 다시 걸어, 마감에 한 번 부른다', async () => {
    const onFire = jest.fn();
    await render(<Probe at={1_500} onFire={onFire} />);
    // 타이머가 센 500ms와 벽시계가 1ms 어긋난다.
    const real = Date.now.bind(Date);
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() - 1);
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    expect(onFire).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    clock.mockRestore();
    expect(onFire).toHaveBeenCalledTimes(1);
  });
});
