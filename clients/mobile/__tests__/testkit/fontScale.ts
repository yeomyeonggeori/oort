import {act} from '@testing-library/react-native';
import {Dimensions} from 'react-native';

type Frames = readonly {x: number; width: number}[];

/** Supply window-relative layout measurements. Jest does not lay out native views. */
export async function withFontScale(measure: () => Frames | Promise<Frames>): Promise<void> {
  const window = Dimensions.get('window');
  const screen = Dimensions.get('screen');
  const large = {width: 375, fontScale: 2.0};
  try {
    act(() => Dimensions.set({window: {...window, ...large}, screen: {...screen, ...large}}));
    const frames = await measure();
    for (const display of ['window', 'screen'] as const) {
      const size = Dimensions.get(display);
      if (size.width !== large.width || size.fontScale !== large.fontScale) {
        throw new Error('Expected width 375 and fontScale 2');
      }
    }
    if (!frames.length) throw new Error('Missing layout measurements');
    frames.forEach(({x, width}, index) => {
      if (!(x >= 0 && width > 0 && x + width <= large.width)) {
        throw new Error(`Frame ${index} outside 375pt window`);
      }
    });
  } finally {
    act(() => Dimensions.set({window, screen}));
  }
}
