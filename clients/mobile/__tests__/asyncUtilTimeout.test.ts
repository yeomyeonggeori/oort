import '@testing-library/react-native';
import {getConfig} from '@testing-library/react-native/build/config';

it('waitFor와 findBy의 기본 대기 시간은 최소 5초다', () => {
  expect(getConfig().asyncUtilTimeout).toBeGreaterThanOrEqual(5_000);
});
