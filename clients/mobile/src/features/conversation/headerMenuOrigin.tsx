import React from 'react';
import {View} from 'react-native';
import type {MessageService} from '@momo/core/i18n/types';
import {HeaderActionGroup} from '../../design/HeaderActionGroup';
import {HEADER_PARTS} from '../../design/headerParts';
import type {MenuOrigin} from './MoreMenu';

/**
 * 머리의 ⋮ 를 눌렀을 때 메뉴가 자랄 자리와, 흐린 바탕 위에 그대로 남는 단추 묶음(검색 · ⋮ — 확정 시안). 잰 것은 ⋮ 한 칸이고 묶음은 그 왼쪽으로 한 칸
 * 더 간다. 남는 묶음은 그림일 뿐이라 누르지도 읽히지도 않는다(`PressMenu` 의 `held`).
 */
export function headerMenuOrigin(
  cell: MenuOrigin['anchor'],
  formatMessage: MessageService['formatMessage'],
): MenuOrigin {
  const width = 2 * HEADER_PARTS.groupCell;
  return {
    anchor: {...cell, x: cell.x + cell.width - width, width},
    held: (
      <View>
        <HeaderActionGroup
          testID="held-header-group"
          actions={[
            {key: 'search', testID: 'held-search', label: formatMessage('mobile.convSearch.open'), icon: 'search', onPress: noop},
            {key: 'menu', testID: 'held-menu', label: formatMessage('chat.header.openMenu'), icon: 'kebab', onPress: noop},
          ]}
        />
      </View>
    ),
  };
}

function noop(): void {}
