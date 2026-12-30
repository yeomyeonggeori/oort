import {CameraView} from 'expo-camera';
import React, {useRef, useState} from 'react';
import {Modal, StyleSheet, View, type LayoutChangeEvent} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {
  DEVICE_LINK_ADDRESS_FALLBACK_KEY,
  DEVICE_LINK_CAMERA_ERROR_KEY,
  DEVICE_LINK_CAMERA_OPENING_KEY,
  DEVICE_LINK_QR_INSTRUCTION_KEY,
  DEVICE_LINK_QR_KEY,
} from '@momo/core/features/auth/deviceLinkModel';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {OutlineButton, Sentence} from '../../design/atoms';
import {PageHeader} from '../../design/SheetChrome';
import {font, line, photoStage, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {SCANNER_CLOSE_LABEL_KEY} from '../onboarding/phoneFlow';

/** 네모의 한 변은 카메라 자리 폭의 7할이다. 큰 글자로 자리가 낮아지면 위아래 여백 안으로 줄어든다. */
const FRAME_SHARE = 0.7;
const FRAME_CORNER = space.xl + space.sm;
const FRAME_STROKE = space.xs;
/** 네모 밖을 덮는 막. 카메라 위라 테마를 따르지 않는다. */
const FRAME_DIM = `rgba(${photoStage.scrim.rgb}, 0.4)`;

/** QR을 비출 자리의 그림. 찍히는 자리는 카메라 전체이고, 이 그림은 손도 낭독도 받지 않는다. */
function ScanFrame(): React.JSX.Element {
  const [room, setRoom] = useState({width: 0, height: 0});
  const side = Math.max(0, Math.min(room.width * FRAME_SHARE, room.height - 2 * SAFE_GUTTER));
  // 막은 네모를 둘러싼 굵은 테두리 하나다: 안쪽 모서리가 네모의 둥근 모서리가 된다.
  const reach = Math.max(room.width, room.height);
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={({nativeEvent: {layout}}: LayoutChangeEvent) => setRoom({width: layout.width, height: layout.height})}
      style={frame.room}
      testID="qr-frame-room">
      {side > 0 ? (
        <View style={{width: side, height: side}} testID="qr-frame">
          <View style={[frame.dim, {top: -reach, left: -reach, right: -reach, bottom: -reach, borderWidth: reach, borderRadius: reach + radius.card}]} />
          <View style={frame.edge} />
          <View style={[frame.corner, frame.topLeft]} />
          <View style={[frame.corner, frame.topRight]} />
          <View style={[frame.corner, frame.bottomLeft]} />
          <View style={[frame.corner, frame.bottomRight]} />
        </View>
      ) : null}
    </View>
  );
}

export function QrScannerSheet({
  onClose,
  onScan,
  onAddressFallback,
}: {
  onClose: () => void;
  onScan: (data: string) => void;
  onAddressFallback?: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const insets = useSafeAreaInsets();
  const scanned = useRef(false);
  const [ready, setReady] = useState(false);
  const [mountError, setMountError] = useState(false);
  // 로그인된 폰의 「워크스페이스 추가」 에서도 선다(#4289): 알림이나 초대 링크로 들어오면 카메라가 새 화면을 덮고 있지 않는다.
  useDismissOnEntry(onClose);

  return (
    <Modal
      visible
      animationType="fade"
      onRequestClose={onClose}
      testID="qr-scanner-sheet">
      <View
        style={[
          styles.root,
          {paddingTop: insets.top, paddingBottom: insets.bottom},
        ]}>
        <PageHeader
          title={formatMessage(DEVICE_LINK_QR_KEY)}
          back={{label: formatMessage(SCANNER_CLOSE_LABEL_KEY), onPress: onClose, testID: 'header-back'}}
          titleTestID="header-title"
        />
        {/* 카메라를 못 열면 네모도 없으므로 「네모 안에 비춰요」도 말하지 않는다. */}
        {mountError ? null : (
          <Sentence style={styles.instruction} testID="qr-scanner-instruction">
            {formatMessage(DEVICE_LINK_QR_INSTRUCTION_KEY)}
          </Sentence>
        )}
        {mountError ? (
          <View style={styles.errorBlock}>
            <Sentence style={styles.errorCopy} testID="qr-camera-error">
              {formatMessage(DEVICE_LINK_CAMERA_ERROR_KEY)}
            </Sentence>
            <OutlineButton
              label={formatMessage(DEVICE_LINK_ADDRESS_FALLBACK_KEY)}
              onPress={onAddressFallback ?? onClose}
              testID="qr-camera-address-fallback"
            />
          </View>
        ) : (
          <View style={styles.cameraWrap}>
            <CameraView
              style={styles.camera}
              facing="back"
              barcodeScannerSettings={{barcodeTypes: ['qr']}}
              onCameraReady={() => setReady(true)}
              onMountError={() => setMountError(true)}
              onBarcodeScanned={({data}) => {
                if (scanned.current) return;
                scanned.current = true;
                onScan(data);
              }}
              testID="qr-camera-view"
            />
            <ScanFrame />
            {ready ? null : (
              <View pointerEvents="none" style={styles.openingRoom} testID="qr-camera-opening-room">
                <Sentence style={styles.opening} testID="qr-camera-opening">
                  {formatMessage(DEVICE_LINK_CAMERA_OPENING_KEY)}
                </Sentence>
              </View>
            )}
          </View>
        )}
      </View>
    </Modal>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {flex: 1, backgroundColor: color.bg},
    instruction: {
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
      fontSize: font.label,
      color: color.textMuted,
      lineHeight: line.label,
    },
    // 카메라가 열리기 전에도 네모와 글이 서는 어두운 자리다. 열리는 순간 아무것도 움직이지 않는다.
    cameraWrap: {flex: 1, overflow: 'hidden', backgroundColor: photoStage.bg},
    camera: {flex: 1},
    openingRoom: {...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center'},
    opening: {fontSize: font.label, lineHeight: line.label, color: photoStage.inkMuted, textAlign: 'center'},
    errorBlock: {
      paddingHorizontal: SAFE_GUTTER,
      paddingTop: space.md,
      gap: space.md,
    },
    errorCopy: {fontSize: font.label, color: color.text, lineHeight: line.label},
  });

const frame = StyleSheet.create({
  room: {...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center'},
  dim: {position: 'absolute', borderColor: FRAME_DIM},
  edge: {...StyleSheet.absoluteFill, borderRadius: radius.card, borderWidth: 1, borderColor: photoStage.glassBorder},
  corner: {position: 'absolute', width: FRAME_CORNER, height: FRAME_CORNER, borderColor: photoStage.ink},
  topLeft: {top: 0, left: 0, borderTopWidth: FRAME_STROKE, borderLeftWidth: FRAME_STROKE, borderTopLeftRadius: radius.card},
  topRight: {top: 0, right: 0, borderTopWidth: FRAME_STROKE, borderRightWidth: FRAME_STROKE, borderTopRightRadius: radius.card},
  bottomLeft: {bottom: 0, left: 0, borderBottomWidth: FRAME_STROKE, borderLeftWidth: FRAME_STROKE, borderBottomLeftRadius: radius.card},
  bottomRight: {bottom: 0, right: 0, borderBottomWidth: FRAME_STROKE, borderRightWidth: FRAME_STROKE, borderBottomRightRadius: radius.card},
});
