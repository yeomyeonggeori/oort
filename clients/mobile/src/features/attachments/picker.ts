import * as Device from 'expo-device';
import * as DocumentPicker from 'expo-document-picker';
import {File} from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';

import type {ImageUploadSource} from '@momo/core/features/attachments/imageSanitizePolicy';
import type {UploadIssue} from '@momo/core/features/attachments/model';

export interface PickedAttachmentFile {
  uri: string;
  name: string;
  mime: string;
  sizeBytes: number;
  /** provider 값 또는 읽을 수 있는 native 파일에서 실제로 잰 값인가. */
  sizeKnown: boolean;
  /** 앱이 만든 임시 파일인가(붙여넣기 단추 · 사진 정리본, #6367 · #7346) — 첨부를 빼거나 보낸 뒤 지운다. 고른 파일은 건드리지 않는다. */
  temporary?: boolean;
  /** 사진·파일이 들어온 길(#7346). `'file'`은 화소를 다시 압축하지 않는다. */
  uploadSource?: ImageUploadSource;
  /** OS/앨범이 알려 준 스크린샷 여부(#7346). 스크린샷은 줄이지 않고 정리만 한다. */
  isScreenshot?: boolean;
}

type AttachmentPickerOutcome =
  | {kind: 'picked'; files: PickedAttachmentFile[]}
  | {kind: 'issue'; issue: UploadIssue};

function fileNameFromUri(uri: string, fallback: string): string {
  const last = uri.split('/').pop();
  if (!last) return fallback;
  try {
    return decodeURIComponent(last) || fallback;
  } catch {
    return last;
  }
}

function fileSize(
  uri: string,
  reported: number | undefined,
): {sizeBytes: number; sizeKnown: boolean} {
  if (reported !== undefined && Number.isFinite(reported) && reported >= 0) {
    return {sizeBytes: reported, sizeKnown: true};
  }
  try {
    const file = new File(uri);
    const measured = file.size;
    if (file.exists && Number.isFinite(measured) && measured >= 0) {
      return {sizeBytes: measured, sizeKnown: true};
    }
  } catch {
    // 아래의 명시적인 unknown으로 접는다.
  }
  return {sizeBytes: 0, sizeKnown: false};
}

/** 사진 한 장을 고른(또는 찍은) 결과를 첨부 입력으로. picker 둘이 같은 모양으로 답한다. */
function photoOutcome(
  result: ImagePicker.ImagePickerResult,
  uploadSource: 'camera' | 'library',
): AttachmentPickerOutcome {
  if (result.canceled || result.assets.length === 0) {
    return {kind: 'issue', issue: 'selection-cancelled'};
  }
  const asset = result.assets[0];
  const size = fileSize(asset.uri, asset.fileSize);
  const name = asset.fileName ?? fileNameFromUri(asset.uri, 'photo.jpg');
  const isScreenshot =
    uploadSource === 'library' && /(?:screenshot|스크린샷)/i.test(name);
  return {
    kind: 'picked',
    files: [
      {
        uri: asset.uri,
        name,
        mime: asset.mimeType ?? 'image/jpeg',
        ...size,
        uploadSource,
        ...(isScreenshot ? {isScreenshot: true} : {}),
      },
    ],
  };
}

/**
 * PHPicker 사진 선택. iOS 14+에서는 읽기 권한을 선제 요청하지 않는다.
 *
 * 계약상 거부 상태는 버리지 않는다. 정상 경로를 막는 사전 권한 확인 대신 picker
 * 자체가 실패한 뒤에만 실제 권한 상태를 물어, 그 답이 거부일 때 설정 안내로 잇는다.
 */
export async function pickPhoto(): Promise<AttachmentPickerOutcome> {
  try {
    return photoOutcome(
      await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: false,
        quality: 1,
      }),
      'library',
    );
  } catch {
    try {
      const permission = await ImagePicker.getMediaLibraryPermissionsAsync();
      if (
        permission.status === 'denied' ||
        permission.accessPrivileges === 'none'
      ) {
        return {kind: 'issue', issue: 'permission-denied'};
      }
    } catch {
      // 권한 상태조차 읽지 못하면 아래의 일반 실패로 접는다.
    }
    return {kind: 'issue', issue: 'unavailable'};
  }
}

/**
 * 카메라로 사진 한 장 (#4180, ADR-0168 범위). 사진 보관함과 달리 카메라는 **먼저 권한을 받아야** 한다:
 * `launchCameraAsync` 는 권한이 없으면 묻지 않고 거절한다(`MissingCameraPermissionException`). 그래서
 * 여기서 묻고, 거부면 시스템 카메라를 띄우지 않고 곧장 `camera-permission-denied` 로 접는다. 기존
 * `permission-denied` 와 같은 트레이 길(문장 + 기기 설정 링크)이지만 **문장은 카메라라고 말한다** —
 * 설정의 oort 페이지에 「카메라」와 「사진」은 다른 행이라, 카메라를 거부한 사람에게 「사진 접근을 허용」
 * 하라고 하면 같은 실패가 반복된다(design-review High-1). 첫 요청은 시스템 알림이 서고, 거부한 뒤에는
 * 묻지 않고 거부로 답한다.
 *
 * 사진만 찍는다(`mediaTypes: ['images']`) — 동영상 모드는 마이크를 쓰는데, 이 앱의 마이크는 받아쓰기만 쓴다
 * (`Info.plist` · `projectShape.test.ts`). 카메라가 열리지 못하면 `camera-unavailable` — 올린 적이 없으니
 * 「업로드 실패」(`unavailable`)가 아니라 카메라가 안 열렸다고 말한다.
 *
 * **카메라가 없는 곳(시뮬레이터)에서는 열지 않는다 — 앱이 죽는다.** expo-image-picker 의 iOS 구현은 카메라가
 * 있는지 묻지 않고 `UIImagePickerController.sourceType = .camera` 를 설정하고, 카메라가 없으면 그 setter 가
 * NSInvalidArgumentException 을 던져 SIGABRT 로 끝난다(시뮬레이터에서 「허용」을 누른 직후 실측, 크래시 리포트
 * `ImagePickerModule.launchLegacyImagePicker` → `-[UIImagePickerController setSourceType:]`). 네이티브 예외라
 * 아래 `try/catch` 가 못 잡는다. 그래서 권한을 받은 **뒤** 실기기(`Device.isDevice`)가 아니면 그대로 접는다.
 * 권한 알림은 시뮬레이터에서도 서므로 거부 길은 같다. (카메라가 꺼진 실기기 — 화면 시간·MDM 제한 — 는 iOS 가
 * 권한 상태를 거부로 답해 위 거부 길로 간다. 실기기가 아닌데 `isDevice` 가 참인 환경, 예컨대 카메라 없는 Mac 의
 * iPad 앱은 이 확인이 못 거르는 미검증 위험이다.)
 */
export async function pickCamera(): Promise<AttachmentPickerOutcome> {
  try {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      return {kind: 'issue', issue: 'camera-permission-denied'};
    }
    if (!Device.isDevice) {
      return {kind: 'issue', issue: 'camera-unavailable'};
    }
    return photoOutcome(
      await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 1,
      }),
      'camera',
    );
  } catch {
    return {kind: 'issue', issue: 'camera-unavailable'};
  }
}

/** 파일 provider에서 한 건을 앱 캐시로 받아 네이티브 업로더가 바로 읽게 한다. */
export async function pickDocument(): Promise<AttachmentPickerOutcome> {
  try {
    const result = await DocumentPicker.getDocumentAsync({
      type: '*/*',
      multiple: false,
      copyToCacheDirectory: true,
    });
    if (result.canceled || result.assets.length === 0) {
      return {kind: 'issue', issue: 'selection-cancelled'};
    }
    const asset = result.assets[0];
    const size = fileSize(asset.uri, asset.size);
    return {
      kind: 'picked',
      files: [
        {
          uri: asset.uri,
          name: asset.name,
          mime: asset.mimeType ?? 'application/octet-stream',
          ...size,
          uploadSource: 'file',
        },
      ],
    };
  } catch {
    return {kind: 'issue', issue: 'unavailable'};
  }
}
