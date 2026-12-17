import React, {forwardRef, useEffect, useState} from 'react';
import {TextInput, type TextInputProps} from 'react-native';

import {useFormatMessage} from '../i18n/useFormatMessage';
import {QuietButton} from './atoms';
import {useKeyboardAppearance} from './theme';

export type SecretInputProps = Omit<TextInputProps, 'secureTextEntry' | 'keyboardAppearance'> & {
  /** 로그인 칸은 네이티브 자동 완성과 기존 배치를 유지한다. */
  revealable?: boolean;
};

export const SecretInput = forwardRef<TextInput, SecretInputProps>(
  function SecretInputField({revealable = true, editable, ...inputProps}, ref) {
    const keyboardAppearance = useKeyboardAppearance();
    const formatMessage = useFormatMessage();
    // 보기 상태는 이 칸에서만 들고, 칸이 사라지면 함께 버린다.
    const [shown, setShown] = useState(false);
    useEffect(() => {
      if (!revealable) setShown(false);
    }, [revealable]);

    const input = (
      <TextInput
        {...inputProps}
        ref={ref}
        editable={editable}
        keyboardAppearance={keyboardAppearance}
        secureTextEntry={!revealable || !shown}
      />
    );
    if (!revealable) return input;
    return (
      <>
        {input}
        <QuietButton
          label={formatMessage(shown ? 'settings.secretInput.hide' : 'settings.secretInput.show')}
          disabled={editable === false}
          onPress={() => setShown(value => !value)}
        />
      </>
    );
  },
);
