import {renderHook} from '@testing-library/react-native';
import {Dimensions, useWindowDimensions} from 'react-native';
import {withFontScale} from './index';

it('sets the dimensions seen by the hook and restores both displays', async () => {
  const before = Dimensions.get('window');
  const {result} = renderHook(() => useWindowDimensions());
  await withFontScale(() => {
    expect(result.current).toMatchObject({width: 375, fontScale: 2});
    expect(Dimensions.get('screen')).toMatchObject({width: 375, fontScale: 2});
    return [{x: 15, width: result.current.width - 15}];
  });
  expect(result.current).toEqual(before);
});

it('rejects missing, clipped and overflowing frames and restores even on failure', async () => {
  const window = Dimensions.get('window');
  const screen = Dimensions.get('screen');
  await expect(withFontScale(() => [])).rejects.toThrow('Missing');
  for (const x of [-1, 1]) {
    await expect(withFontScale(() => [{x, width: 375}])).rejects.toThrow('outside');
  }
  expect(Dimensions.get('window')).toEqual(window);
  expect(Dimensions.get('screen')).toEqual(screen);
});
