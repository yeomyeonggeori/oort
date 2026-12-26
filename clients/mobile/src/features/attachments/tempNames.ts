// 첨부가 앱 캐시 폴더에 잠깐 두는 것들의 이름. 만드는 곳과 시작 청소(`clipboardImage.ts`)가 함께 본다.

/** 붙인 그림의 임시 파일 이름 앞부분(네이티브 `MomoPasteFileWriter.tempFilePrefix` 와 같다). */
export const PASTED_FILE_PREFIX = 'oort-pasted-';

/** 올리기 전에 정리 · 축소한 사본이 서는 폴더(`imageSanitize.ts`). */
export const SANITIZE_CACHE_DIRECTORY = 'oort-sanitized-attach';

/** 사진 카드에서 고른 사진의 사본이 서는 폴더(`photosNative.ts`). */
export const PHOTO_ATTACH_DIRECTORY = 'oort-photo-attach';

/** 확장자 없는 파일을 미리 볼 때 이름을 붙인 사본이 서는 폴더(`filePreview.ts`). */
export const PREVIEW_DIRECTORY = 'oort-file-preview';

/** 고른 사진 · 파일의 사본, 미리 보는 사본과 올리는 동안의 몸이 서는 폴더 모두. 뒤의 넷은 시스템 고르기 창 · 줄이기 · 올리기가 만든다. */
export const COPY_DIRECTORIES = [
  SANITIZE_CACHE_DIRECTORY,
  PHOTO_ATTACH_DIRECTORY,
  PREVIEW_DIRECTORY,
  'ImagePicker',
  'DocumentPicker',
  'ImageManipulator',
  'uploads',
] as const;
