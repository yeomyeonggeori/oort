/**
 * #6348 — 폰 계측 하네스(`measure/`)와 세션 게이트(`gate/`)가 출시 번들에 들어가지 않게 지킨다.
 *
 * 세 층을 잰다:
 *   1. `index.js` 소스 계약: 최상위 `import` 에 하네스가 없고, 모든 하네스 `require` 는 `if (__DEV__)` 안에 있다.
 *   2. 실행 계약: `__DEV__ === false` 에서는 실행 인자가 모두 넘어와도 `devRoot`·`measure/*`·`gate/*` 를
 *      전혀 평가하지 않고 `App` 만 등록한다. `__DEV__ === true` 에서는 기존 개발/계측/세션 게이트 경로가 그대로 돈다.
 *   3. Metro 리졸버 안전망(`metro.config.js`): 실제 `metro-resolver` 로 `dev: false` 일 때 `devRoot`·`measure/*`·
 *      `gate/*` 해석을 막고, `dev: true` 일 때는 그대로 허용한다.
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';

const APP_ROOT = path.resolve(__dirname, '..');
const REAL_APP_ROOT = fs.realpathSync.native(APP_ROOT);
const REPO_ROOT = path.resolve(APP_ROOT, '../..');
const REAL_REPO_ROOT = fs.realpathSync.native(REPO_ROOT);
const INDEX_FILE = path.join(APP_ROOT, 'index.js');

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

const codeOnly = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function withDevFlag<T>(dev: boolean, body: () => T): T {
  const scope = globalThis as unknown as {__DEV__: boolean};
  const original = scope.__DEV__;
  scope.__DEV__ = dev;
  try {
    return body();
  } finally {
    scope.__DEV__ = original;
  }
}

describe('index.js — 출시 번들에서 하네스 정적 참조를 남기지 않는다', () => {
  const source = codeOnly(fs.readFileSync(INDEX_FILE, 'utf8'));

  it('최상위 import 에 measure/ · gate/ · devRoot 가 없다', () => {
    const imports = [
      ...source.matchAll(/^import\s+(?:.*\s+from\s+)?['"](.+)['"];/gm),
    ].map(match => match[1]);
    const harnessImports = imports.filter(spec =>
      /^\.\/(?:measure\/|gate\/|devRoot(?:$|\.))/.test(spec),
    );
    expect(harnessImports).toEqual([]);
  });

  it('index.js 안의 모든 하네스 require 는 if (__DEV__) 블록 안에 있다', () => {
    const harnessRequires = [
      ...source.matchAll(/require\(\s*['"](\.\/(?:measure\/|gate\/|devRoot)[^'"]*)['"]\s*\)/g),
    ];
    expect(harnessRequires.length).toBeGreaterThanOrEqual(2);
    // `if (__DEV__) { ... }` 블록을 모두 지웠을 때 하네스 require 가 0건이어야 한다.
    const withoutDevBlocks = source.replace(/if\s*\(\s*__DEV__\s*\)\s*\{[^{}]*\}/g, '');
    const remaining = [
      ...withoutDevBlocks.matchAll(/require\(\s*['"](\.\/(?:measure\/|gate\/|devRoot)[^'"]*)['"]\s*\)/g),
    ].map(match => match[1]);
    expect(remaining).toEqual([]);
  });
});

describe('index.js / devRoot.ts — 실행 시점 분기 (__DEV__ false vs true)', () => {
  interface BootRun {
    root: React.ComponentType;
    mockApp: React.ComponentType;
    mockMeasureHarness: React.ComponentType;
    mockStatesHarness: React.ComponentType;
    mockSurfacesHarness: React.ComponentType<{name: string; scheme: string}>;
    mockGateHarness: React.ComponentType;
    loadedModules: string[];
    ignoreAllLogsCalls: unknown[][];
  }

  function runEntry(dev: boolean, launchArguments: Record<string, unknown>): BootRun {
    const loadedModules: string[] = [];
    const mockApp: React.ComponentType = () => null;
    const mockMeasureHarness: React.ComponentType = () => null;
    const mockStatesHarness: React.ComponentType = () => null;
    const mockSurfacesHarness: React.ComponentType<{name: string; scheme: string}> = () => null;
    const mockGateHarness: React.ComponentType = () => null;
    let root: React.ComponentType = () => null;
    let ignoreAllLogsCalls: unknown[][] = [];

    const mocked = [
      '../App',
      '../measure/harness',
      '../measure/states',
      '../measure/surfaces',
      '../gate/harness',
      '../devRoot',
      '../measure/automation',
    ];

    try {
      withDevFlag(dev, () => {
        jest.isolateModules(() => {
          const {AppRegistry, LogBox, Settings} = require('react-native');
          Settings.set({
            momoAutomation: undefined,
            momoMeasure: undefined,
            momoSessionGate: undefined,
            momoGateControl: undefined,
            ...launchArguments,
          });
          const register = jest
            .spyOn(AppRegistry, 'registerComponent')
            .mockImplementation(() => 'MomoMobile');
          const ignore = jest
            .spyOn(LogBox, 'ignoreAllLogs')
            .mockImplementation(() => {});

          jest.doMock('../App', () => ({__esModule: true, default: mockApp}));
          jest.doMock('../measure/harness', () => {
            loadedModules.push('measure/harness');
            return {__esModule: true, default: mockMeasureHarness};
          });
          jest.doMock('../measure/states', () => {
            loadedModules.push('measure/states');
            return {__esModule: true, default: mockStatesHarness};
          });
          jest.doMock('../measure/surfaces', () => {
            loadedModules.push('measure/surfaces');
            return {__esModule: true, default: mockSurfacesHarness};
          });
          jest.doMock('../gate/harness', () => {
            loadedModules.push('gate/harness');
            return {__esModule: true, default: mockGateHarness};
          });
          if (!dev) {
            jest.doMock('../devRoot', () => {
              loadedModules.push('devRoot');
              return {resolveDevRoot: () => mockApp};
            });
            jest.doMock('../measure/automation', () => {
              loadedModules.push('measure/automation');
              return {silenceLogBoxForAutomation: () => false};
            });
          }

          require('../index');
          const provider = register.mock.calls[0]?.[1] as
            | (() => React.ComponentType)
            | undefined;
          expect(typeof provider).toBe('function');
          root = provider!();
          ignoreAllLogsCalls = ignore.mock.calls;
        });
      });
    } finally {
      mocked.forEach(specifier => jest.dontMock(specifier));
    }

    return {
      root,
      mockApp,
      mockMeasureHarness,
      mockStatesHarness,
      mockSurfacesHarness,
      mockGateHarness,
      loadedModules,
      ignoreAllLogsCalls,
    };
  }

  it('출시 모드(__DEV__ = false)에서는 모든 인자가 들어와도 App 만 등록하고 devRoot·하네스를 전혀 읽지 않는다', () => {
    const run = runEntry(false, {
      momoAutomation: 'YES',
      momoMeasure: 'YES',
      momoSessionGate: 'login',
      momoGateControl: 'http://127.0.0.1:52344',
    });
    expect(run.root).toBe(run.mockApp);
    expect(run.loadedModules).toEqual([]);
    expect(run.ignoreAllLogsCalls).toEqual([]);
  });

  it('개발 모드(__DEV__ = true) 인자 없는 실행은 App 을 등록하고 하네스 모듈을 평가하지 않는다', () => {
    const run = runEntry(true, {});
    expect(run.root).toBe(run.mockApp);
    expect(run.loadedModules).toEqual([]);
    expect(run.ignoreAllLogsCalls).toEqual([]);
  });

  it('개발 모드 -momoMeasure YES / STATES / LIGHT-ROW 는 각 계측 하네스를 연다', () => {
    const measureRun = runEntry(true, {momoMeasure: 'YES'});
    expect(measureRun.root).toBe(measureRun.mockMeasureHarness);
    expect(measureRun.loadedModules).toEqual(['measure/harness']);

    const statesRun = runEntry(true, {momoMeasure: 'STATES'});
    expect(statesRun.root).toBe(statesRun.mockStatesHarness);
    expect(statesRun.loadedModules).toEqual(['measure/states']);

    const surfaceRun = runEntry(true, {momoMeasure: 'LIGHT-ROW'});
    expect(surfaceRun.loadedModules).toEqual(['measure/surfaces']);
    const rendered = (surfaceRun.root as () => React.ReactElement)();
    expect(rendered.type).toBe(surfaceRun.mockSurfacesHarness);
    expect(rendered.props).toEqual({name: 'row', scheme: 'light'});
  });

  it('개발 모드 -momoSessionGate + -momoGateControl 은 세션 게이트 하네스를 연다', () => {
    const gateRun = runEntry(true, {
      momoSessionGate: 'login',
      momoGateControl: 'http://127.0.0.1:52344',
    });
    expect(gateRun.root).toBe(gateRun.mockGateHarness);
    expect(gateRun.loadedModules).toEqual(['gate/harness']);
  });
});

describe('metro.config.js — 출시 번들(dev: false)은 하네스 경로 해석을 거부한다', () => {
  const metroConfig = require('../metro.config.js');
  const Resolver = require('metro-resolver') as typeof import('metro-resolver');

  // 실제 Metro(`DependencyGraph`)는 `metro-file-map`의 `TreeFS.lookup`을 쓰므로
  // macOS(대소문자 무시 APFS)에서도 세그먼트 대소문자를 엄격히 구분한다.
  // `sourceExts`에서 `json`이 `ts`/`tsx`보다 앞이므로, 단순 `fs.realpathSync`만 쓰면
  // `./App`이 `app.json`에 맞아떨어져 실제 Metro 및 리눅스 CI와 달라진다.
  const dirEntriesCache = new Map<string, Set<string>>();
  const hasExactSegment = (dir: string, segment: string): boolean => {
    let entries = dirEntriesCache.get(dir);
    if (!entries) {
      try {
        entries = new Set(fs.readdirSync(dir));
      } catch {
        entries = new Set();
      }
      dirEntriesCache.set(dir, entries);
    }
    return entries.has(segment);
  };
  const hasExactCasePath = (targetPath: string): boolean => {
    const resolved = path.resolve(targetPath);
    for (const base of [APP_ROOT, REAL_APP_ROOT, REPO_ROOT, REAL_REPO_ROOT]) {
      const rel = path.relative(base, resolved);
      if (rel === '') {
        return true;
      }
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        let current = base;
        for (const segment of rel.split(path.sep)) {
          if (!hasExactSegment(current, segment)) {
            return false;
          }
          current = path.join(current, segment);
        }
        return true;
      }
    }
    return hasExactSegment(path.dirname(resolved), path.basename(resolved));
  };

  function resolveFrom(originModulePath: string, specifier: string, dev: boolean): string {
    const {resolver} = metroConfig;
    const lookup = (candidate: string) => {
      if (!hasExactCasePath(candidate)) {
        return {exists: false};
      }
      try {
        const realPath = fs.realpathSync.native(candidate);
        return {
          exists: true,
          realPath,
          type: fs.statSync(realPath).isDirectory() ? 'd' : 'f',
        };
      } catch {
        return {exists: false};
      }
    };
    const closestPackage = (absolutePath: string) => {
      for (let dir = path.dirname(absolutePath); ; dir = path.dirname(dir)) {
        const file = path.join(dir, 'package.json');
        if (fs.existsSync(file)) {
          return {
            packageJson: readJson(file),
            rootPath: dir,
            packageRelativePath: path.relative(dir, absolutePath),
          };
        }
        if (dir === path.dirname(dir)) return null;
      }
    };
    const context = {
      allowHaste: false,
      assetExts: new Set(resolver.assetExts),
      customResolverOptions: {},
      dev,
      disableHierarchicalLookup: resolver.disableHierarchicalLookup,
      doesFileExist: (file: string) => lookup(file).type === 'f',
      extraNodeModules: resolver.extraNodeModules,
      fileSystemLookup: lookup,
      getPackage: (file: string) => {
        try {
          return readJson(file);
        } catch {
          return null;
        }
      },
      getPackageForModule: closestPackage,
      isESMImport: true,
      mainFields: resolver.resolverMainFields,
      nodeModulesPaths: resolver.nodeModulesPaths,
      originModulePath,
      preferNativePlatform: true,
      redirectModulePath: (modulePath: string) => modulePath,
      resolveAsset: () => null,
      resolveHasteModule: () => null,
      resolveHastePackage: () => null,
      resolveRequest: resolver.resolveRequest,
      sourceExts: resolver.sourceExts,
      unstable_conditionNames: resolver.unstable_conditionNames,
      unstable_conditionsByPlatform: resolver.unstable_conditionsByPlatform,
      unstable_enablePackageExports: resolver.unstable_enablePackageExports,
      unstable_logWarning: () => {},
    };
    const result = Resolver.resolve(context as never, specifier, 'ios');
    if (result.type !== 'sourceFile') {
      throw new Error(`${specifier}: expected a source file, got ${result.type}`);
    }
    return result.filePath;
  }

  const DEV_ONLY_SPECIFIERS: Array<[string, string]> = [
    ['./devRoot', 'devRoot.ts'],
    ['./measure/root', 'measure/root.ts'],
    ['./measure/automation', 'measure/automation.ts'],
    ['./measure/harness', 'measure/harness.tsx'],
    ['./measure/states', 'measure/states.tsx'],
    ['./measure/surfaces', 'measure/surfaces.tsx'],
    ['./gate/root', 'gate/root.ts'],
    ['./gate/harness', 'gate/harness.tsx'],
  ];

  it.each(DEV_ONLY_SPECIFIERS)(
    'dev: false 일 때 %s 해석이 차단된다',
    specifier => {
      expect(() => resolveFrom(INDEX_FILE, specifier, false)).toThrow(
        /Dev-only harness module/,
      );
    },
  );

  it.each(DEV_ONLY_SPECIFIERS)(
    'dev: true 일 때 %s 해석은 기존처럼 동작한다',
    (specifier, expectedRelative) => {
      expect(resolveFrom(INDEX_FILE, specifier, true)).toBe(
        path.join(REAL_APP_ROOT, expectedRelative),
      );
    },
  );

  it.each([
    ['./Measure/root', path.join(APP_ROOT, 'Measure', 'root.ts')],
    ['./GATE/harness', path.join(APP_ROOT, 'GATE', 'harness.tsx')],
    ['./DevRoot', path.join(APP_ROOT, 'DevRoot.ts')],
    [
      './src/../measure/root',
      path.join(APP_ROOT, 'src', '..', 'measure', 'root.ts'),
    ],
  ])(
    'dev: false 일 때 대소문자·비정규 경로(%s)로도 하네스 차단을 우회할 수 없다',
    (specifier, resolvedPath) => {
      const stubContext = {
        dev: false,
        originModulePath: INDEX_FILE,
        resolveRequest: () => ({type: 'sourceFile', filePath: resolvedPath}),
      };
      expect(() =>
        metroConfig.resolver.resolveRequest(stubContext, specifier, 'ios'),
      ).toThrow(/Dev-only harness module/);
    },
  );

  it('dev: false 일 때 앱 시작 경로 모듈은 그대로 해석된다', () => {
    expect(resolveFrom(INDEX_FILE, './App', false)).toBe(
      path.join(REAL_APP_ROOT, 'App.tsx'),
    );
    expect(resolveFrom(INDEX_FILE, './app.json', false)).toBe(
      path.join(REAL_APP_ROOT, 'app.json'),
    );
    expect(resolveFrom(INDEX_FILE, './src/boot/polyfills', false)).toBe(
      path.join(REAL_APP_ROOT, 'src/boot/polyfills.ts'),
    );
    expect(resolveFrom(INDEX_FILE, './src/boot/coreHost', false)).toBe(
      path.join(REAL_APP_ROOT, 'src/boot/coreHost.ts'),
    );
    expect(
      resolveFrom(INDEX_FILE, './src/push/foregroundPresentation', false),
    ).toBe(path.join(REAL_APP_ROOT, 'src/push/foregroundPresentation.ts'));
  });
});
