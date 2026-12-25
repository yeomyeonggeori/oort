// 첨부가 앱 캐시 폴더에 잠깐 두는 것들의 이름. 만드는 곳과 시작 청소(`clipboardImage.ts`)가 함께 본다.

/** 붙인 그림의 임시 파일 이름 앞부분(네이티브 `MomoPasteFileWriter.tempFilePrefix` 와 같다). */
export const PASTED_FILE_PREFIX = 'oort-pasted-';

/** 올리기 전에 정리 · 축소한 사본이 서는 폴더(`imageSanitize.ts`). */
export const SANITIZE_CACHE_DIRECTORY = 'oort-sanitized-attach';
