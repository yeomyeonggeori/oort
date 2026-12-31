import type {Directory} from '@momo/core/features/workspace/directory';
import React from 'react';
import {StyleSheet, View} from 'react-native';
import {HOME_PANE} from '../../design/tokens';
import {CircleCutout} from '../../lib/edgeFade';
import {Avatar} from './Avatar';

/** 홈 두 얼굴의 비율을 머리와 정보에도 그대로 쓴다. 사람을 고르는 순서는 코어가 정한다. */
export function GroupDmFaces({ids, directory, size, ground = 'muted', home = false}: {
  ids: readonly string[];
  directory: Directory;
  size: number;
  ground?: 'lift' | 'muted';
  home?: boolean;
}): React.JSX.Element | null {
  const [back, front] = ids;
  if (!back) return null;
  if (!front) return <Avatar directory={directory} memberId={back} size={size} ground={ground} />;
  const face = Math.round(size * HOME_PANE.groupFace / HOME_PANE.face);
  const tile = {width: face, height: face};
  const center = size - face / 2;
  return (
    <View style={{width: size, height: size}} testID={home ? 'home-row-group-face' : 'group-dm-faces'} accessible={false}>
      <CircleCutout x={center} y={center} radius={face / 2 + HOME_PANE.groupCut} style={[styles.back, tile]} testID={home ? 'home-group-face-back' : undefined}>
        <Avatar directory={directory} memberId={back} size={face} squareRadius={HOME_PANE.groupCorner} ground={ground} />
      </CircleCutout>
      <View style={[styles.front, tile]} testID={home ? 'home-group-face-front' : undefined}>
        <Avatar directory={directory} memberId={front} size={face} squareRadius={HOME_PANE.groupCorner} ground={ground} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  back: {position: 'absolute', left: 0, top: 0},
  front: {position: 'absolute', right: 0, bottom: 0},
});
