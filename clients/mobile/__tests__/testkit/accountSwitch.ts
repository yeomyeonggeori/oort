import {act} from '@testing-library/react-native';
import {createAccountSwitch} from '@momo/core/testkit/accountSwitch';

export const accountSwitch = createAccountSwitch(async work => { await act(work); });
