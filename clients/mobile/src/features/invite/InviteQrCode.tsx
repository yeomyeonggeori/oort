import {encodeQr} from '@momo/core/lib/qr';
import React, {useMemo} from 'react';
import {PixelRatio, StyleSheet, View} from 'react-native';

import {INVITE_PANE, lightPalette, radius, type Palette} from '../../design/tokens';
import {useAppForeground} from '../readState/useViewingBeat';

export interface QrRun {
  x: number;
  y: number;
  width: number;
}

/** 이어진 어두운 칸을 줄마다 한 토막으로 묶는다. 칸마다 뷰 하나면 천 개가 넘는다. */
export function qrRuns(modules: readonly (readonly boolean[])[]): QrRun[] {
  const runs: QrRun[] = [];
  modules.forEach((row, y) => {
    let from = -1;
    for (let x = 0; x <= row.length; x += 1) {
      if (row[x] && from < 0) from = x;
      if (!row[x] && from >= 0) {
        runs.push({x: from, y, width: x - from});
        from = -1;
      }
    }
  });
  return runs;
}

/**
 * 초대 QR (ADR-0243 D10). 내용은 붙이는 글에 선 주소와 글자까지 같다. 그림 파일로 굽지 않고 뷰로 그린다: 그림은 캐시에 남고, 이 QR은 이
 * 페이지와 함께 사라져야 한다. 한 칸은 화면 픽셀로 떨어지는 크기라 토막 사이에 실금이 없다. 종이는 어두운 테마에서도 밝다: 밝은 칸이 어두우면
 * 못 읽는 카메라가 있다.
 */
export function InviteQrCode({
  link,
  label,
  logo,
}: {
  link: string;
  label: string;
  /** 가운데에 얹는 로고. 가려진 칸은 QR의 오류 정정이 되살린다. */
  logo: React.ReactNode;
}): React.JSX.Element {
  const {size, modules} = useMemo(() => encodeQr(link), [link]);
  const runs = useMemo(() => qrRuns(modules), [modules]);
  const unit = Math.floor((INVITE_PANE.qr * PixelRatio.get()) / size) / PixelRatio.get();
  // iOS 는 앱을 떠나는 순간의 화면을 그림 파일로 남긴다(앱 전환기의 카드). 그 그림의 QR도 그대로 읽히므로 앱이 앞에 있을 때만 그린다.
  const inFront = useAppForeground();
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      style={paper.sheet}
      testID="invite-qr">
      <View style={{width: unit * size, height: unit * size}}>
        {inFront &&
          runs.map(({x, y, width}) => (
            <View
              key={`${x}.${y}`}
              style={[paper.run, {left: x * unit, top: y * unit, width: width * unit, height: unit}]}
            />
          ))}
      </View>
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        <View style={paper.middle}>
          <View style={paper.ring}>{logo}</View>
        </View>
      </View>
    </View>
  );
}

const buildPaper = (color: Palette) =>
  StyleSheet.create({
    sheet: {
      width: INVITE_PANE.paper,
      height: INVITE_PANE.paper,
      borderRadius: INVITE_PANE.paperRadius,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
      alignItems: 'center',
      justifyContent: 'center',
    },
    run: {position: 'absolute', backgroundColor: color.text},
    middle: {flex: 1, alignItems: 'center', justifyContent: 'center'},
    ring: {
      padding: INVITE_PANE.logoRing,
      borderRadius: radius.row + INVITE_PANE.logoRing,
      backgroundColor: color.surface,
    },
  });
const paper = buildPaper(lightPalette);
