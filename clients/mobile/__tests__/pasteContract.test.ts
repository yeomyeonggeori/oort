import {execFileSync} from 'child_process';
import {readFileSync, readdirSync, statSync} from 'fs';
import {join, resolve} from 'path';
import * as ts from 'typescript';

import {PASTED_FILE_PREFIX} from '../src/features/attachments/tempNames';

// =============================================================================
// #6589 (시안 9 V1) 계약 · 프라이버시 · 보안 경계 시험
//
// 1. 로컬 네이티브 모듈 `MomoPasteNative` 의 이름·이벤트·속성이 JS/Swift/config/podspec 에서 일치한다.
// 2. 클립보드 내용 임의 읽기 함수가 네이티브 모듈에도 `src/` 에도 0개다.
// 3. 우리 코드가 더하는 클립보드 조회는 편집 메뉴 표시 여부(`canPerformAction:paste:` -> `canPasteImage`
//    -> `UIPasteboard.general.hasImages`) 1곳뿐이고, `handlePaste` 안의 읽기 외에는 `UIPasteboard` 에
//    닿지 않는다(앱 시작 · 포그라운드 · 마운트 · 백그라운드 큐 0곳).
// 4. 감싼 글 칸만 가로채도록 `isDescendant(of:)` 경계를 지키며, 새 외부 의존이 0개다.
// 5. macOS 에서는 실제 Swift 파일을 컴파일해 돌린다: 분류기는 `sim-check/run.sh`, 글 칸에 걸린 뷰는 맥의 UIKit 으로
//    `sim-check/run-view.sh`. 「글 붙여넣기가 지금과 같다」 와 「붙일 때 말고는 클립보드를 묻지 않는다」 는 뒤쪽이 잰다.
// =============================================================================

const APP_ROOT = resolve(__dirname, '..');
const MODULE_DIR = join(APP_ROOT, 'modules/momo-paste-native');
const IOS_DIR = join(MODULE_DIR, 'ios');

function stripSwiftComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

const tsPrinter = ts.createPrinter({removeComments: true});
function stripTsComments(filePath: string): string {
  const source = readFileSync(filePath, 'utf8');
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  return tsPrinter.printFile(sf);
}

function walkTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkTsFiles(full, acc);
    } else if (/\.tsx?$/.test(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

describe('MomoPasteNative 모듈 모양 · 이름 계약 (#6589)', () => {
  it('expo-module.config.json · podspec · Swift · JS 가 같은 모듈 이름을 쓴다', () => {
    const config = JSON.parse(
      readFileSync(join(MODULE_DIR, 'expo-module.config.json'), 'utf8'),
    );
    expect(config).toEqual({
      platforms: ['apple'],
      apple: {modules: ['MomoPasteNativeModule']},
    });

    const podspec = readFileSync(join(IOS_DIR, 'MomoPasteNative.podspec'), 'utf8');
    expect(podspec).toMatch(/s\.name\s*=\s*'MomoPasteNative'/);
    expect(podspec).toMatch(/s\.platforms\s*=\s*\{\s*:ios\s*=>\s*'16\.4'\s*\}/);

    const swiftModule = stripSwiftComments(
      readFileSync(join(IOS_DIR, 'MomoPasteNativeModule.swift'), 'utf8'),
    );
    expect(swiftModule).toContain('Name("MomoPasteNative")');
    expect(swiftModule).toContain('View(MomoPasteInputView.self)');
    expect(swiftModule).toContain('Events("onPasteStart", "onPasteImages")');
    expect(swiftModule).toContain('Prop("enabled")');
    expect(swiftModule).toContain('Prop("offline")');
    expect(swiftModule).toContain('Prop("maxImages")');

    const jsFace = stripTsComments(
      join(APP_ROOT, 'src/features/attachments/pasteInput.tsx'),
    );
    expect(jsFace).toContain("const MODULE_NAME = 'MomoPasteNative'");
    expect(jsFace).toContain('requireOptionalNativeModule(MODULE_NAME)');
  });

  it('새 외부 붙여넣기 의존이 package.json 에 없다 (Acceptance A8)', () => {
    const pkg = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8'));
    const allDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    expect(allDeps.filter(name => /paste-input/i.test(name))).toEqual([]);
  });
});

describe('클립보드 프라이버시 · 보안 경계 (#6589 Acceptance A3)', () => {
  it('MomoPasteNativeModule 은 임의 클립보드 읽기 함수를 하나도 내보내지 않는다', () => {
    const swiftModule = stripSwiftComments(
      readFileSync(join(IOS_DIR, 'MomoPasteNativeModule.swift'), 'utf8'),
    );
    expect(swiftModule).not.toMatch(/\b(?:Async)?Function\s*\(/);
    expect(swiftModule).not.toMatch(/\bProperty\s*\(/);
    expect(swiftModule).not.toContain('UIPasteboard');
  });

  it('MomoPasteInputView 의 UIPasteboard.general 접근은 canPasteImage(메뉴 표시 1곳) 와 handlePaste(붙여넣기 동작 안) 뿐이다', () => {
    const swiftView = stripSwiftComments(
      readFileSync(join(IOS_DIR, 'MomoPasteInputView.swift'), 'utf8'),
    );

    const generalHits = swiftView.match(/UIPasteboard\.general/g) ?? [];
    expect(generalHits).toHaveLength(2);

    // 1) canPasteImage: hasImages 존재 확인 1곳만
    const canPasteIdx = swiftView.indexOf('func canPasteImage(');
    const handlePasteIdx = swiftView.indexOf('func handlePaste(');
    expect(canPasteIdx).toBeGreaterThan(-1);
    expect(handlePasteIdx).toBeGreaterThan(canPasteIdx);

    const beforeCanPaste = swiftView.slice(0, canPasteIdx);
    const canPasteBody = swiftView.slice(canPasteIdx, handlePasteIdx);
    const afterHandlePasteStart = swiftView.slice(handlePasteIdx);
    const writerQueueIdx = afterHandlePasteStart.indexOf('Self.writerQueue.async');
    expect(writerQueueIdx).toBeGreaterThan(-1);
    const handlePasteSyncBody = afterHandlePasteStart.slice(0, writerQueueIdx);
    const writerAndBelow = afterHandlePasteStart.slice(writerQueueIdx);

    // 초기화·마운트·레이아웃·포그라운드 알림에 UIPasteboard 접근 0곳
    expect(beforeCanPaste).not.toContain('UIPasteboard');
    expect(swiftView).not.toContain('willEnterForegroundNotification');
    expect(swiftView).not.toContain('didBecomeActiveNotification');
    expect(swiftView).not.toContain('changedNotification');

    // 메뉴 표시 여부 함수에는 오직 `UIPasteboard.general.hasImages` 만
    expect(canPasteBody.match(/UIPasteboard\.general\.\w+/g)).toEqual([
      'UIPasteboard.general.hasImages',
    ]);

    // `handlePaste` 동기 구간에 1곳, 백그라운드 파일 쓰기 블록에는 0곳
    expect(handlePasteSyncBody.match(/UIPasteboard\.general/g)).toHaveLength(1);
    expect(writerAndBelow).not.toContain('UIPasteboard.general');

    // 감싼 뷰 안의 글 칸만 가로채는 계층 확인이 있다
    expect(swiftView).toContain('textView.isDescendant(of: self)');
  });

  it('글 칸의 붙여넣기 설정(pasteConfiguration)을 바꾸지 않는다 — 바꾸면 끌어다 놓는 링크를 거절하고 그림을 말없이 버린다', () => {
    const swiftView = stripSwiftComments(
      readFileSync(join(IOS_DIR, 'MomoPasteInputView.swift'), 'utf8'),
    );
    expect(swiftView).not.toMatch(/pasteConfiguration/i);
  });

  it('임시 파일 이름의 앞부분이 Swift 와 JS 에서 같다 — 다르면 시작 청소가 못 지운다', () => {
    const classifier = readFileSync(join(IOS_DIR, 'MomoPasteClassifier.swift'), 'utf8');
    expect(classifier).toContain(`tempFilePrefix = "${PASTED_FILE_PREFIX}"`);
  });

  it('앱 제품 코드(src/)에는 앱이 스스로 클립보드 내용을 읽는 호출이 0곳이다', () => {
    const banned =
      /\b(?:getImageAsync|getStringAsync|getUrlAsync|addClipboardListener)\b/;
    const files = walkTsFiles(join(APP_ROOT, 'src'));
    const offenders = files.filter(file => banned.test(stripTsComments(file)));
    expect(offenders).toEqual([]);

    // `hasImageAsync` 는 첨부 메뉴 V2 (`clipboardImage.ts`) 한 파일에만 남는다.
    const hasImageCallers = files
      .filter(file => /\bhasImageAsync\b/.test(stripTsComments(file)))
      .map(file => file.slice(APP_ROOT.length + 1));
    expect(hasImageCallers).toEqual([
      'src/features/attachments/clipboardImage.ts',
    ]);
  });
});

describe('실제 Swift 파일을 돌리는 확인', () => {
  const run = process.platform === 'darwin' ? it : it.skip;

  run.each([
    ['분류기', 'run.sh', 'PASS momo-paste-native sim-check'],
    ['글 칸에 걸린 뷰', 'run-view.sh', 'PASS momo-paste-native view check'],
  ])('%s 확인이 모두 통과한다', (_name, script, passed) => {
    let output: string;
    try {
      output = execFileSync('bash', [join(MODULE_DIR, 'sim-check', script)], {
        encoding: 'utf8',
        stdio: 'pipe',
        env: {...process.env, TMPDIR: '/tmp'},
        timeout: 150_000,
      });
    } catch (err: unknown) {
      const error = err as {stdout?: string; stderr?: string};
      throw new Error(
        `momo-paste-native ${script} failed:\n${error.stdout ?? ''}\n${error.stderr ?? ''}`,
      );
    }
    expect(output).toContain(passed);
  }, 180_000);
});
