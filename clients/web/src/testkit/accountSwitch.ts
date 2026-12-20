import {act} from 'react';
import {createAccountSwitch} from '@momo/core/testkit/accountSwitch';

export const accountSwitch = createAccountSwitch(async work => { await act(work); });
