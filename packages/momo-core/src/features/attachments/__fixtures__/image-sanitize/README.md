# 사진 올리기 정리 공통 규칙 · 시험 자료 (#7344)

사람이 대화에 올린 사진은 서버가 풀지 않고 그대로 저장·전달한다(ADR-0151 증보 5 D5 · 증보 9).
그래서 메타데이터 제거와 카메라 사진 줄이기는 보내는 기기(웹·데스크탑·폰)가 같은 규칙으로 수행한다.
코드 정본은 [`imageSanitizePolicy.ts`](../../imageSanitizePolicy.ts)와 [`imageSanitizeInspect.ts`](../../imageSanitizeInspect.ts)다.

## 규칙 표

| 들어온 것 | 웹 · 데스크탑 | 폰 | 줄이기 |
|---|---|---|---|
| JPEG · PNG · 멈춘 WebP | 정리 | 정리 | 폰의 카메라 사진만 |
| 움직이는 GIF · 움직이는 WebP | 프레임 수를 지키며 정리 | 같음 | 안 줄임 |
| HEIC · HEIF · AVIF 정지 사진 | 항목별로 정리 | 파일·공유는 같은 처리, 기존 카메라·보관함 HEIC는 JPEG 변환 | 폰의 카메라 사진만 |
| 깨졌거나 정리하지 못한 사진 | 올리지 않음 | 올리지 않음 | — |
| 파일·공유의 사진 | 정리 | 정리 | 안 줄임 |
| PDF · 압축 · 영상 | 원본 | 원본 | 안 줄임 |

- 위치·카메라 일련번호·촬영자 등 개인 정보와 꼬리 바이트를 지워요.
- 무손실 정리에서는 방향 값만 담은 EXIF와 색 프로필을 남겨요. 기존 폰 카메라·보관함 변환에서는 방향을 화소에 반영해요.
- 지원하지 않는 정지 사진 구조는 웹에서 PNG로 다시 그려요. 다시 그릴 수 없거나 움직임이 사라지는 구조는 원본을 유지해요. 깨진 사진은 실패로 처리해요.
- **줄이기**: 폰에서 카메라로 찍은 사진, 또는 보관함의 스크린샷이 아닌 JPEG·HEIC 중 긴 변이 2560px를 넘는 경우에만 긴 변 2560px · JPEG 품질 0.8로 축소

## 시험 자료 목록 (무엇을 심었나)

모든 좌표(`0°01'23"S, 0°04'56"W` 공해상), 기기 이름(`OortTestCam-9000`), XMP 표지(`OORT-FIXTURE-XMP-MARKER-7344`), 꼬리 바이트(`OORT-FIXTURE-TRAILING-BYTES-7344`)는 지어낸 값이며 실제 위치·사람 정보가 없다. 기계 판독 정본은 [`manifest.json`](./manifest.json)이다.

| 파일 | 형식 | 원본 크기 | 표시 크기 | 프레임 | 심은 표지 | 비고 |
|---|---|---|---|---:|---|---|
| `photo-gps-meta.jpg` | JPEG | 24×16 | 24×16 | 1 | `exif-gps`, `device-name`, `xmp`, `trailing-bytes` (4건) | 기본 사진 |
| `photo-gps-meta.png` | PNG | 24×16 | 24×16 | 1 | `exif-gps`, `device-name`, `xmp`, `trailing-bytes` (4건) | `eXIf` + `iTXt` XMP + IEND 꼬리 |
| `photo-gps-meta.webp` | 멈춘 WebP | 24×16 | 24×16 | 1 | `exif-gps`, `device-name`, `xmp`, `trailing-bytes` (4건) | `VP8X` + `EXIF` + `XMP ` + RIFF 꼬리 |
| `anim-gps-meta.webp` | 움직이는 WebP | 16×16 | 16×16 | 3 | `exif-gps`, `device-name`, `xmp`, `trailing-bytes` (4건) | 3프레임 유지 확인용 |
| `anim-gps-meta.gif` | 움직이는 GIF | 16×16 | 16×16 | 3 | `exif-gps`, `device-name`, `xmp`, `trailing-bytes` (4건) | 3프레임, Comment + `XMP DataXMP` + 꼬리 |
| `photo-gps-meta.heic` | HEIC | 24×16 | 24×16 | 1 | `exif-gps`, `device-name`, `xmp`, `trailing-bytes` (4건) | ISO-BMFF `hvc1` + `Exif` + `mime` XMP + 꼬리 |
| `portrait-orientation-6.jpg` | JPEG | 24×16 | 16×24 | 1 | `exif-gps`, `device-name` (2건) + EXIF Orientation 6 | 세로 방향 화소 반영 확인용 |
| `text-fixed-copy.png` | PNG | 146×34 | 146×34 | 1 | `device-name`, `xmp` (2건) | 고정 문구 `OORT 7344` 포함 |
| `corrupt.jpg` | 깨진 JPEG | — | — | — | 없음 | SOF/EOI 누락, 올리지 않음 확인용 |

`clean/` 아래에는 표지를 지운(세로 사진은 방향을 화소에 반영한) 대조용 사본이 있다.
