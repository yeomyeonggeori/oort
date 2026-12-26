/**
 * Test doubles for the native modules this client exercises under Jest.
 *
 * They are in-memory implementations rather than `jest.fn()` stubs on purpose:
 * the things worth asserting are about WHERE a value went — the refresh token
 * into the keychain and never into MMKV — and a stub that records calls without
 * storing anything cannot answer that question.
 */

// ---- react-native-mmkv -------------------------------------------------------
// Native defaults behind RN's real Settings.watchKeys/settingsUpdated adapter.
// Language tests exercise the JS observer; no iOS runtime is claimed here.
jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  getConstants: () => ({settings: {AppleLanguages: ['ko-KR'], AppleLocale: 'ko_KR'}}),
  setValues: jest.fn(),
  deleteValues: jest.fn(),
}));

// The non-secret store. `__store` is exposed so a test can look inside and prove
// what is (and is not) in there.
jest.mock('react-native-mmkv', () => {
  const store = new Map();
  // v4 exports a FACTORY (`createMMKV`); `MMKV` is a type only. Mirroring that
  // here means a file written against the v3 constructor fails in tests too,
  // rather than passing against a mock that is kinder than the real module.
  return {
    __store: store,
    createMMKV: () => ({
      getString: key => (store.has(key) ? store.get(key) : undefined),
      set: (key, value) => store.set(key, String(value)),
      remove: key => store.delete(key),
      clearAll: () => store.clear(),
    }),
  };
});

// Node already provides `crypto.getRandomValues`, so the shim has nothing to do
// here. On a device it is the only source of secure randomness there is.
jest.mock('react-native-get-random-values', () => ({}));

// ---- react-native-keychain ---------------------------------------------------
// Keyed by service, matching the real API's shape closely enough that a wrong
// service name in the app fails here too.
jest.mock('react-native-keychain', () => {
  const items = new Map();
  return {
    __items: items,
    ACCESSIBLE: {
      WHEN_UNLOCKED: 'AccessibleWhenUnlocked',
      AFTER_FIRST_UNLOCK: 'AccessibleAfterFirstUnlock',
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'AccessibleWhenUnlockedThisDeviceOnly',
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY:
        'AccessibleAfterFirstUnlockThisDeviceOnly',
    },
    setGenericPassword: jest.fn(async (username, password, options = {}) => {
      const service = options.service ?? 'default';
      items.set(service, {username, password, service, options});
      return {service, storage: 'keychain'};
    }),
    getGenericPassword: jest.fn(async (options = {}) => {
      const service = options.service ?? 'default';
      return items.has(service) ? items.get(service) : false;
    }),
    resetGenericPassword: jest.fn(async (options = {}) => {
      return items.delete(options.service ?? 'default');
    }),
  };
});

// ---- expo-modules-core / expo-notifications ----------------------------------
// Mocked rather than transformed. Both packages ship ESM (`expo-notifications`'s
// entry point opens with `import { isRunningInExpoGo } from 'expo'`) and the
// `transformIgnorePatterns` above deliberately excludes node_modules, so any
// suite that transitively imports them would die on `Cannot use import statement
// outside a module`. Widening the transform to cover the whole Expo dependency
// tree would slow every run to buy nothing: there is no native side under Jest,
// so the real modules could not do anything anyway.
//
// `requireOptionalNativeModule` returns null on purpose — that is precisely what
// it does in a build where the native module is absent, and it is the branch
// `src/push/native.ts` must handle without throwing.
//
// `requireNativeViewManager` answers with a plain `View`, and that is a narrow
// claim on purpose. What is worth holding under Jest is the SHAPE of the tree
// the keyboard pane sits in — that the padding is a constant, that no
// `transform` style is set from JS, that the list and the composer are both
// inside the moving pane. The lift itself is native
// (`modules/momo-keyboard-native`) and no double of it here could say anything
// true about its timing; that number is measured natively, on a simulator, by
// `measure/`, and nowhere else.
jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: jest.fn(() => null),
  requireNativeModule: jest.fn(() => {
    throw new Error('native module unavailable under Jest');
  }),
  requireNativeViewManager: jest.fn(() => require('react-native').View),
}));

// #2702 — the profile sheet's version line. ESM like the rest of Expo, so it is
// mocked for the same reason. The values are deliberately not this app's real
// version: a test that asserts them proves the line reads the native answer
// rather than a string someone typed into the component.
jest.mock('expo-application', () => ({
  nativeApplicationVersion: '9.8.7',
  nativeBuildVersion: '65',
}));

jest.mock('expo-notifications', () => ({
  // The real value, copied from
  // node_modules/expo-notifications/src/NotificationsEmitter.ts:16. A test that
  // invented its own string would pass while the app compared against a
  // different one.
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  setNotificationCategoryAsync: jest.fn(async (identifier, actions) => ({
    identifier,
    actions,
  })),
  getPermissionsAsync: jest.fn(async () => ({
    granted: true,
    canAskAgain: true,
    status: 'granted',
  })),
  requestPermissionsAsync: jest.fn(async () => ({
    granted: true,
    canAskAgain: true,
    status: 'granted',
  })),
  getDevicePushTokenAsync: jest.fn(async () => ({type: 'ios', data: 'AABBCC'})),
  addNotificationResponseReceivedListener: jest.fn(() => ({
    remove: jest.fn(),
  })),
  // #2569 — the cold-launch half of a notification tap. `null` is what the
  // native module answers when the app was NOT launched by a tap, which is every
  // existing suite; `__tests__/pushTap.test.tsx` overrides it per test.
  getLastNotificationResponse: jest.fn(() => null),
  clearLastNotificationResponse: jest.fn(),
  // #4310 — the foreground presentation handler. `index.js` installs it once, at
  // module evaluation; a no-op by default. `__tests__/foregroundPresentation.test.tsx`
  // reads the handler it was given (and evaluates `index.js` to see when it is installed).
  setNotificationHandler: jest.fn(),
  // #2670 — the app icon badge. `true` is what the native side answers when the
  // person allowed badges; `__tests__/appIconBadge.test.tsx` reads the calls.
  setBadgeCountAsync: jest.fn(async () => true),
  getBadgeCountAsync: jest.fn(async () => 0),
  // #3926 — the notification centre, read and cleared. The default is "nothing
  // delivered", which is what every suite that decides an approval without
  // caring about the lock screen wants; `approvalNotifications.test.ts` and
  // `pushActions.test.ts` fill it per test.
  getPresentedNotificationsAsync: jest.fn(async () => []),
  dismissNotificationAsync: jest.fn(async () => {}),
  // #3931 — sign-out empties the notification centre.
  dismissAllNotificationsAsync: jest.fn(async () => undefined),
  // Present so that importing it is an error a test can see, rather than
  // `undefined is not a function` at the call site. Nothing in this client may
  // call it: it mints an Expo-service token and routes our notifications through
  // EPNS (ADR-0137 D7 정오 5항).
  getExpoPushTokenAsync: jest.fn(async () => {
    throw new Error(
      'getExpoPushTokenAsync must never be called by this client — use getDevicePushTokenAsync',
    );
  }),
}));

// ---- expo-file-system -------------------------------------------------------
// Expo already links this module for the bare app; timeline attachments now use
// its native downloader so a 100MB file never takes a second trip through the
// JS heap. Jest keeps the same File/Directory shape and an in-memory disk. Tests
// can set `__state.failure` or `__state.progress` to drive the three UI states.
jest.mock('expo-file-system', () => {
  const files = new Set();
  const directories = new Set(['file:///cache']);
  const state = {
    downloads: [],
    uploads: [],
    failure: null,
    uploadFailure: null,
    uploadStatus: 200,
    progress: [{bytesWritten: 1, totalBytes: 2}, {bytesWritten: 2, totalBytes: 2}],
    uploadProgress: [{bytesSent: 1, totalBytes: 2}, {bytesSent: 2, totalBytes: 2}],
    sizes: new Map(),
    contents: new Map(),
    // 다운로드가 디스크에 쓰는 바이트 수(아바타 캐시 총량 시험용). 기본 0.
    downloadBytes: 0,
    // 호출 순서대로 하나씩 꺼내 던지는 실패(없으면 `failure` 규칙).
    failures: [],
    // `Directory.pickDirectoryAsync` 의 답과 부른 횟수(#5209).
    pick: {directory: 'file:///picked', cancel: false, failure: null},
    pickCalls: 0,
  };
  const uriOf = value =>
    typeof value === 'string' ? value : value && typeof value.uri === 'string' ? value.uri : '';
  const join = values =>
    values
      .map(uriOf)
      .filter(Boolean)
      .join('/')
      .replace(/([^:]\/)\/+?/g, '$1');

  class Directory {
    constructor(...parts) {
      this.uri = join(parts);
    }
    // 폴더 선택 창(#5209). 진짜는 시스템 창을 열고 고른 폴더를 준다 — 목은 `state.pick` 이 정한 답을 준다:
    // `directory`(고른 폴더 주소), `cancel`(고르지 않고 닫음 → 진짜와 같은 코드의 예외), `failure`(그 밖의 실패).
    static async pickDirectoryAsync() {
      state.pickCalls += 1;
      if (state.pick.failure) throw state.pick.failure;
      if (state.pick.cancel) {
        throw Object.assign(new Error('File picking was cancelled by the user'), {
          code: 'ERR_FILE_PICKING_CANCELLED',
        });
      }
      directories.add(state.pick.directory);
      return new Directory(state.pick.directory);
    }
    get exists() {
      return directories.has(this.uri);
    }
    create() {
      directories.add(this.uri);
    }
    delete() {
      directories.delete(this.uri);
      for (const uri of [...files]) {
        if (uri.startsWith(`${this.uri}/`)) files.delete(uri);
      }
    }
    list() {
      return [...files]
        .filter(uri => uri.startsWith(`${this.uri}/`))
        .map(uri => new File(uri));
    }
  }

  class File {
    constructor(...parts) {
      this.uri = join(parts);
    }
    get exists() {
      return files.has(this.uri);
    }
    get size() {
      return state.sizes.get(this.uri) ?? 0;
    }
    delete() {
      files.delete(this.uri);
      state.contents.delete(this.uri);
      state.sizes.delete(this.uri);
    }
    async bytes() {
      const stored = state.contents.get(this.uri);
      if (stored !== undefined) return new Uint8Array(stored);
      throw new Error(`file not readable: ${this.uri}`);
    }
    textSync() {
      const stored = state.contents.get(this.uri);
      if (stored !== undefined) return Buffer.from(stored).toString('utf8');
      throw new Error(`file not readable: ${this.uri}`);
    }
    write(bytes) {
      files.add(this.uri);
      if (bytes instanceof Uint8Array) {
        const copy = new Uint8Array(bytes);
        state.contents.set(this.uri, copy);
        state.sizes.set(this.uri, copy.length);
      } else {
        // Node 전역 Buffer(Jest는 Node에서 돈다) — ESLint 환경에는 없어 선언해요.
        /* global Buffer */
        const encoded = Buffer.from(String(bytes), 'utf8');
        state.contents.set(this.uri, new Uint8Array(encoded));
        state.sizes.set(this.uri, encoded.length);
      }
    }
    copy(destination) {
      if (!files.has(this.uri)) throw new Error('source missing');
      if (files.has(destination.uri)) throw new Error('destination exists');
      files.add(destination.uri);
      state.sizes.set(destination.uri, state.sizes.get(this.uri) ?? 0);
      const stored = state.contents.get(this.uri);
      if (stored !== undefined) state.contents.set(destination.uri, new Uint8Array(stored));
    }
    move(destination) {
      files.delete(this.uri);
      files.add(destination.uri);
      state.sizes.set(destination.uri, state.sizes.get(this.uri) ?? 0);
      const stored = state.contents.get(this.uri);
      if (stored !== undefined) {
        state.contents.set(destination.uri, stored);
        state.contents.delete(this.uri);
      }
      this.uri = destination.uri;
    }
    static async downloadFileAsync(url, destination, options = {}) {
      state.downloads.push({url, destination, options});
      for (const progress of state.progress) options.onProgress?.(progress);
      if (state.failures.length > 0) throw state.failures.shift();
      if (state.failure) throw state.failure;
      files.add(destination.uri);
      state.sizes.set(destination.uri, state.downloadBytes);
      return destination;
    }
    createUploadTask(url, options = {}) {
      let cancelled = false;
      state.uploads.push({url, file: this, options});
      return {
        uploadAsync: async () => {
          for (const progress of state.uploadProgress) {
            options.onProgress?.(progress);
          }
          if (cancelled) throw new Error('upload cancelled');
          if (state.uploadFailure) throw state.uploadFailure;
          return {body: '', headers: {}, status: state.uploadStatus};
        },
        cancel: () => {
          cancelled = true;
        },
        release: () => {},
      };
    }
  }

  const cache = new Directory('file:///cache');
  const documentDirectory = new Directory('file:///document');
  directories.add('file:///document');
  return {
    Directory,
    File,
    UploadType: {BINARY_CONTENT: 0, MULTIPART: 1},
    Paths: {cache, document: documentDirectory},
    __files: files,
    __state: state,
    __reset: () => {
      files.clear();
      directories.clear();
      directories.add('file:///cache');
      directories.add('file:///document');
      state.downloads.length = 0;
      state.uploads.length = 0;
      state.failure = null;
      state.uploadFailure = null;
      state.uploadStatus = 200;
      state.progress = [
        {bytesWritten: 1, totalBytes: 2},
        {bytesWritten: 2, totalBytes: 2},
      ];
      state.uploadProgress = [
        {bytesSent: 1, totalBytes: 2},
        {bytesSent: 2, totalBytes: 2},
      ];
      state.sizes.clear();
      state.contents.clear();
      state.downloadBytes = 0;
      state.failures = [];
      state.pick = {directory: 'file:///picked', cancel: false, failure: null};
      state.pickCalls = 0;
    },
  };
});

// ---- expo image/document pickers -------------------------------------------
// The bare app links both Expo modules through CocoaPods. Under Jest their ESM
// entries cannot run, so these doubles expose the native outcomes the Composer
// needs to distinguish: picked, cancelled, permission denied and provider error.
jest.mock('expo-image-picker', () => {
  const state = {
    result: {canceled: true, assets: null},
    failure: null,
    permission: {status: 'granted', accessPrivileges: 'all'},
    // 카메라 (#4180). 사진 보관함과 달리 권한을 **먼저 받아야** 촬영이 열린다 —
    // `launchCameraAsync` 는 묻지 않고 거절한다. 그래서 권한·결과·실패가 따로 선다.
    cameraPermission: {status: 'granted', granted: true, canAskAgain: true},
    cameraResult: {canceled: true, assets: null},
    cameraFailure: null,
  };
  return {
    __state: state,
    __reset: () => {
      state.result = {canceled: true, assets: null};
      state.failure = null;
      state.permission = {status: 'granted', accessPrivileges: 'all'};
      state.cameraPermission = {status: 'granted', granted: true, canAskAgain: true};
      state.cameraResult = {canceled: true, assets: null};
      state.cameraFailure = null;
    },
    launchImageLibraryAsync: jest.fn(async () => {
      if (state.failure) throw state.failure;
      return state.result;
    }),
    getMediaLibraryPermissionsAsync: jest.fn(async () => state.permission),
    requestCameraPermissionsAsync: jest.fn(async () => state.cameraPermission),
    getCameraPermissionsAsync: jest.fn(async () => state.cameraPermission),
    launchCameraAsync: jest.fn(async () => {
      if (state.cameraFailure) throw state.cameraFailure;
      return state.cameraResult;
    }),
  };
});

// ---- expo-media-library (ADR-0168 증보 1, #4181) ----------------------------
// 앱은 **`expo-media-library/legacy`** 만 읽는다 — SDK 57 에서 패키지 루트의 옛 함수 이름은
// 런타임에 던진다(`photosNative.ts` 머리 주석). 이 경로의 실제 모듈은 ESM TS 소스라
// 목 없이는 node 에서 못 돈다. 시험은 보통 `PhotoLibraryPorts` 를 바꿔 끼우고, 이 목은
// 네이티브 포트 파일(`photosNative.ts`)의 변환과 호출 횟수를 재는 시험이 쓴다.
//
// `__state.assets` 는 최신순 자산 배열이고 `getAssetsAsync` 는 `after` 커서로 이어서 자른다
// (진짜 커서처럼 모르는 id 면 던진다). `info` 는 자산 id → `getAssetInfoAsync` 의 답이다.
jest.mock('expo-media-library/legacy', () => {
  const state = {
    permission: {
      status: 'undetermined',
      accessPrivileges: 'none',
      granted: false,
      canAskAgain: true,
    },
    // `requestPermissionsAsync` 가 사람의 답으로 바꿔 놓는 값.
    answer: {
      status: 'granted',
      accessPrivileges: 'all',
      granted: true,
      canAskAgain: true,
    },
    // 추가 전용 권한(`writeOnly = true`, #5209) — 읽기 권한과 **따로** 산다. `answer` 와 같은 뜻의 `addAnswer` 가 사람의 답이다.
    addPermission: {
      status: 'undetermined',
      accessPrivileges: 'none',
      granted: false,
      canAskAgain: true,
    },
    addAnswer: {
      status: 'granted',
      accessPrivileges: 'all',
      granted: true,
      canAskAgain: true,
    },
    // `saveToLibraryAsync` 에 넘어온 주소들(성공한 것만)과 그것이 던질 실패.
    saved: [],
    saveFailure: null,
    assets: [],
    info: new Map(),
    failure: null,
    listeners: new Set(),
  };
  const fresh = () => ({
    status: 'undetermined',
    accessPrivileges: 'none',
    granted: false,
    canAskAgain: true,
  });
  return {
    __state: state,
    __reset: () => {
      state.permission = fresh();
      state.answer = {
        status: 'granted',
        accessPrivileges: 'all',
        granted: true,
        canAskAgain: true,
      };
      state.addPermission = fresh();
      state.addAnswer = {
        status: 'granted',
        accessPrivileges: 'all',
        granted: true,
        canAskAgain: true,
      };
      state.saved = [];
      state.saveFailure = null;
      state.assets = [];
      state.info = new Map();
      state.failure = null;
      state.listeners = new Set();
    },
    // 진짜 모듈처럼 `writeOnly` 인자로 두 권한 중 하나를 읽고 묻는다(기본은 읽기·쓰기).
    getPermissionsAsync: jest.fn(async (writeOnly = false) =>
      writeOnly ? state.addPermission : state.permission,
    ),
    requestPermissionsAsync: jest.fn(async (writeOnly = false) => {
      if (writeOnly) {
        state.addPermission = state.addAnswer;
        return state.addPermission;
      }
      state.permission = state.answer;
      return state.permission;
    }),
    // 진짜 `saveToLibraryAsync` 는 확장자가 없으면 던지고, 추가 권한(또는 읽기·쓰기 권한)이 없으면 저장하지 못한다.
    saveToLibraryAsync: jest.fn(async uri => {
      if (state.saveFailure) throw state.saveFailure;
      if (!/\.[A-Za-z0-9]+$/.test(uri)) throw new Error('EmptyFileExtensionException');
      if (state.addPermission.status !== 'granted' && state.permission.status !== 'granted') {
        throw new Error('PermissionDenied');
      }
      state.saved.push(uri);
    }),
    presentPermissionsPickerAsync: jest.fn(async () => undefined),
    getAssetsAsync: jest.fn(async options => {
      if (state.failure) throw state.failure;
      const first = options.first ?? 20;
      let start = 0;
      if (options.after != null) {
        const at = state.assets.findIndex(asset => asset.id === options.after);
        if (at < 0) throw new Error('CursorException: invalid cursor');
        start = at + 1;
      }
      const page = state.assets.slice(start, start + first);
      const end = start + page.length;
      return {
        assets: page,
        endCursor: page.length > 0 ? page[page.length - 1].id : (options.after ?? ''),
        hasNextPage: end < state.assets.length,
        totalCount: state.assets.length,
      };
    }),
    getAssetInfoAsync: jest.fn(async (id, options = {shouldDownloadFromNetwork: true}) => {
      const known = state.info.get(id);
      if (known === undefined) return {id};
      if (typeof known === 'function') return known(options);
      return {id, ...known};
    }),
    addListener: jest.fn(listener => {
      state.listeners.add(listener);
      return {remove: () => state.listeners.delete(listener)};
    }),
  };
});

// 내 사진 배경(ADR-0189 증보 2)의 줄이기. 시험은 `PhotoPorts` 를 바꿔 끼우므로 이 목은
// 모듈이 import 만 되게 하는 용도다.
jest.mock('expo-image-manipulator', () => ({
  SaveFormat: {JPEG: 'jpeg', PNG: 'png', WEBP: 'webp'},
  ImageManipulator: {
    manipulate: jest.fn(() => {
      const context = {
        resize: () => context,
        release: () => {},
        renderAsync: async () => ({
          width: 1,
          height: 1,
          release: () => {},
          saveAsync: async () => ({uri: 'file:///cache/shrunk.jpg', width: 1, height: 1}),
        }),
      };
      return context;
    }),
  },
}));

jest.mock('expo-document-picker', () => {
  const state = {result: {canceled: true, assets: null}, failure: null};
  return {
    __state: state,
    __reset: () => {
      state.result = {canceled: true, assets: null};
      state.failure = null;
    },
    getDocumentAsync: jest.fn(async () => {
      if (state.failure) throw state.failure;
      return state.result;
    }),
  };
});

// ---- react-native-safe-area-context ------------------------------------------
// The real module reads insets from a native view, so under Jest every screen
// that calls `useSafeAreaInsets` throws "No safe area value available".
//
// Written here rather than pulled from the package's own `jest/mock` because
// that file is untranspiled TSX and this one states the values a test is
// asserting against. **Zeros on purpose**: a test that passes only because the
// harness invented a 44pt top inset is not testing this app's layout. The
// device build is where insets are real, and the simulator captures are where
// they are checked.
jest.mock('react-native-safe-area-context', () => {
  const React = require('react');
  const insets = {top: 0, right: 0, bottom: 0, left: 0};
  const frame = {x: 0, y: 0, width: 390, height: 844};
  return {
    SafeAreaProvider: ({children}) => React.createElement(React.Fragment, null, children),
    SafeAreaConsumer: ({children}) => children(insets),
    SafeAreaView: ({children}) => React.createElement(React.Fragment, null, children),
    SafeAreaInsetsContext: React.createContext(insets),
    useSafeAreaInsets: () => insets,
    useSafeAreaFrame: () => frame,
    initialWindowMetrics: {insets, frame},
  };
});

// ---- expo-clipboard ----------------------------------------------------------
// The clipboard, faked as an actual box rather than a spy. What is worth
// asserting about 복사 is WHAT LANDED — the markdown source a person can paste
// back, not the rendered text — and a `jest.fn()` that records a call without
// keeping the value cannot answer that.
jest.mock('expo-camera', () => {
  const React = require('react');
  const {View} = require('react-native');
  const state = {
    permission: {granted: true, canAskAgain: true, status: 'granted'},
    permissionAnswer: null,
    requestCalls: 0,
    getCalls: 0,
    cameraMounts: 0,
    cameraUnmounts: 0,
    cameraActive: 0,
    onBarcodeScanned: null,
    onMountError: null,
    onCameraReady: null,
  };
  return {
    __state: state,
    __reset: () => {
      state.permission = {granted: true, canAskAgain: true, status: 'granted'};
      state.permissionAnswer = null;
      state.requestCalls = 0;
      state.getCalls = 0;
      state.cameraMounts = 0;
      state.cameraUnmounts = 0;
      state.cameraActive = 0;
      state.onBarcodeScanned = null;
      state.onMountError = null;
      state.onCameraReady = null;
    },
    __scan: data => {
      state.onBarcodeScanned?.({data});
    },
    useCameraPermissions: (options = {}) => {
      const [status, setStatus] = React.useState(
        options.get === false ? null : state.permission,
      );
      const requestPermission = React.useCallback(async () => {
        state.requestCalls += 1;
        if (state.permissionAnswer !== null) {
          state.permission = state.permissionAnswer;
        }
        setStatus(state.permission);
        return state.permission;
      }, []);
      const getPermission = React.useCallback(async () => {
        state.getCalls += 1;
        setStatus(state.permission);
        return state.permission;
      }, []);
      React.useEffect(() => {
        if (options.request) {
          void requestPermission();
        } else if (options.get !== false) {
          void getPermission();
        }
      }, [options.get, options.request, requestPermission, getPermission]);
      return [status, requestPermission, getPermission];
    },
    CameraView: props => {
      state.onBarcodeScanned = props.onBarcodeScanned ?? null;
      state.onMountError = props.onMountError ?? null;
      state.onCameraReady = props.onCameraReady ?? null;
      React.useEffect(() => {
        state.cameraMounts += 1;
        state.cameraActive += 1;
        return () => {
          state.cameraUnmounts += 1;
          state.cameraActive -= 1;
        };
      }, []);
      return React.createElement(View, {testID: props.testID ?? 'qr-camera-view'});
    },
    __ready: () => {
      state.onCameraReady?.();
    },
    __error: (message = 'failed') => {
      state.onMountError?.({message});
    },
  };
});

jest.mock('expo-device', () => {
  // `isDevice` (#4180): 시뮬레이터는 false. 카메라 촬영은 실기기에서만 연다 — 기본은 실기기다.
  const state = {modelName: 'iPhone 17 Pro', isDevice: true};
  return {
    __state: state,
    get modelName() {
      return state.modelName;
    },
    get isDevice() {
      return state.isDevice;
    },
  };
});

jest.mock('expo-clipboard', () => {
  const React = require('react');
  const {View} = require('react-native');
  const box = {value: null};
  // 붙여넣기 단추(#6367): `hasImage` 는 「그림이 있는가」의 답, `asked` 는 물은 횟수, `pasteButtons` 는 그려진
  // 단추의 props(`onPress` 로 사람의 누름을 흉내 낸다). 진짜 단추는 네이티브 뷰다.
  const paste = {available: true, hasImage: false, asked: 0, pasteButtons: []};
  return {
    __box: box,
    __paste: paste,
    get isPasteButtonAvailable() {
      return paste.available;
    },
    setStringAsync: async text => {
      box.value = text;
      return true;
    },
    hasImageAsync: async () => {
      paste.asked += 1;
      return paste.hasImage;
    },
    ClipboardPasteButton: props => {
      paste.pasteButtons.push(props);
      return React.createElement(View, {
        testID: props.testID ?? 'clipboard-paste-button',
        onPress: props.onPress,
      });
    },
  };
});

// ---- centrifuge --------------------------------------------------------------
// The realtime client. Faked rather than stubbed for the same reason as the two
// stores above: what is worth asserting is BEHAVIOUR over the socket — that a
// resubscribe reporting `recovered: false` triggers a REST backfill and one
// reporting `recovered: true` does not, that publications fold in by seq, that
// the last unsubscribe is what actually tears a channel down. A `jest.fn()` that
// records `connect()` was called cannot answer any of those.
//
// The real module would also try to open a WebSocket, and there is no such
// global under Jest's node environment — so without this every test that mounts
// the signed-in shell would fail on a transport error rather than on anything
// it meant to check.
//
// `__clients` exposes the instances so a test can drive them: `__emit` on the
// client for connection state, `__emit` on a subscription for `subscribed` and
// `publication`.
jest.mock('centrifuge', () => {
  const clients = [];

  class FakeSubscription {
    constructor(channel, options) {
      this.channel = channel;
      this.options = options;
      this.state = 'unsubscribed';
      this.handlers = new Map();
      this.subscribeCount = 0;
      this.unsubscribeCount = 0;
    }
    on(event, fn) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event).add(fn);
      return this;
    }
    off(event, fn) {
      this.handlers.get(event)?.delete(fn);
      return this;
    }
    subscribe() {
      this.subscribeCount += 1;
      this.state = 'subscribed';
    }
    unsubscribe() {
      this.unsubscribeCount += 1;
      this.state = 'unsubscribed';
    }
    /** Drive an event as the server would. */
    __emit(event, ctx) {
      for (const fn of [...(this.handlers.get(event) ?? [])]) fn(ctx);
    }
    /** Everything a real `subscribed` does: the event, then the replay flush. */
    __subscribed({recovered = false, publications = []} = {}) {
      this.state = 'subscribed';
      this.__emit('subscribed', {
        recovered,
        hasRecoveredPublications: recovered && publications.length > 0,
      });
      // centrifuge-js flushes recovered publications SYNCHRONOUSLY right after
      // `subscribed`. The replay gate's whole correctness rests on that, so the
      // fake does it in the same order rather than on a later tick.
      for (const data of publications) this.__emit('publication', {data});
    }
  }

  class FakeCentrifuge {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.state = 'disconnected';
      this.subs = new Map();
      this.handlers = new Map();
      this.connectCount = 0;
      this.disconnectCount = 0;
      clients.push(this);
    }
    on(event, fn) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event).add(fn);
      return this;
    }
    off(event, fn) {
      this.handlers.get(event)?.delete(fn);
      return this;
    }
    __emit(event, ctx) {
      for (const fn of [...(this.handlers.get(event) ?? [])]) fn(ctx);
    }
    ready() {
      return this.state === 'connected'
        ? Promise.resolve()
        : Promise.reject(new Error('not connected'));
    }
    connect() {
      this.connectCount += 1;
      if (this.state === 'connected') return;
      // centrifuge-js ignores connect() while it is already connecting (in a
      // reconnect backoff). Mirrored so #2751's `resume` is tested against it.
      if (this.state === 'connecting') return;
      this.state = 'connected';
      this.__emit('connecting', {});
      this.__emit('connected', {});
    }
    disconnect() {
      this.disconnectCount += 1;
      this.state = 'disconnected';
      this.__emit('disconnected', {});
    }
    setToken(token) {
      this.token = token;
      this.setTokenCalls = [...(this.setTokenCalls ?? []), token];
    }
    newSubscription(channel, options) {
      const sub = new FakeSubscription(channel, options);
      this.subs.set(channel, sub);
      return sub;
    }
    getSubscription(channel) {
      return this.subs.get(channel) ?? null;
    }
    removeSubscription(sub) {
      this.subs.delete(sub.channel);
    }
  }

  return {
    __esModule: true,
    Centrifuge: FakeCentrifuge,
    __clients: clients,
    __reset: () => {
      clients.length = 0;
    },
  };
});

// ---- @react-native-community/netinfo ----------------------------------------
jest.mock('@react-native-community/netinfo', () => {
  const listeners = new Set();
  return {
    __esModule: true,
    default: {
      addEventListener: jest.fn(listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
      __emit: state => {
        for (const listener of listeners) {
          listener(state);
        }
      },
      __listeners: listeners,
    },
  };
});

// ---- 시스템 색 스킴 (U2) ------------------------------------------------------
// React Native 의 jest 프리셋은 `useColorScheme` 을 **`'light'` 로** 목킹한다. 이
// 스위트는 그 사실보다 먼저 쓰였고, 폰이 다크 한 벌이던 시절의 낱값을 60 개 파일이
// 단정한다(`expect(style.color).toBe(color.text)`). 스킴이 둘이 된 지금 그 단정들은
// **다크 스킴에 대한 단정**이고, 그 사실은 여기 한 곳에 적힌다.
//
// (#4526) 폰의 기본이 라이트가 되면서 이 목이 하는 일이 바뀌었다. 이제 다크로 둔다는 것은 「앱이
// 다크로 뜨는 기기」가 아니라 **「다크 기기」를 세우는 일**이다: 프로바이더 밖(`DETACHED`)과 아무것도
// 안 고른 폰은 기기가 다크여도 라이트로 그린다. 옛 다크 낱값 단정은 `__tests__/fixtures/darkWorld.tsx`
// 가 다크를 못 박아 받고(프로바이더 안은 다크를 **고른** 저장소로 세운다), 기본·시스템 추종을 재는
// 시험은 이 다크 기기 위에서 잰다 — 기기가 라이트이면 「기본 = 라이트」와 「기본 = 시스템」이 같은
// 화면이라 아무것도 가리지 못한다.
//
// 그래서 기본을 `'dark'` 로 뒤집는다. 라이트를 보고 싶은 테스트는 그렇다고 말해야
// 하고(`__setSystemColorScheme('light')`), 말한 것이 화면까지 닿게 실제 구독자를
// 깨운다 — 값만 바꾸고 알리지 않는 목은 「시스템이 바뀌면 화면이 따라간다」를
// 검사할 수 없다.
//
// **둘을 함께 목킹한다.** `design/theme.tsx` 는 두 경로로 시스템을 읽는다:
// 프로바이더는 `useColorScheme()` 으로 **구독**하고, 프로바이더 밖의 폴백은
// `Appearance.getColorScheme()` 으로 **묻기만** 한다(구독은 앱 전체에 하나여야
// 하므로). 하나만 목킹하면 그 둘이 테스트에서 서로 다른 답을 하게 된다.
const momoColorScheme = {
  current: 'dark',
  listeners: new Set(),
};
global.__momoColorScheme = momoColorScheme;

jest.mock('react-native/Libraries/Utilities/Appearance', () => {
  const store = global.__momoColorScheme;
  return {
    __esModule: true,
    getColorScheme: () => store.current,
    setColorScheme: next => {
      store.current = next ?? 'dark';
    },
    addChangeListener: listener => {
      store.listeners.add(listener);
      return {remove: () => store.listeners.delete(listener)};
    },
  };
});

jest.mock('react-native/Libraries/Utilities/useColorScheme', () => {
  const React = require('react');
  const store = global.__momoColorScheme;
  const subscribe = onChange => {
    store.listeners.add(onChange);
    return () => store.listeners.delete(onChange);
  };
  const read = () => store.current;
  const useColorScheme = () => React.useSyncExternalStore(subscribe, read, read);
  const announce = () => {
    for (const onChange of [...store.listeners]) onChange();
  };
  useColorScheme.__setSystemColorScheme = next => {
    store.current = next;
    announce();
  };
  useColorScheme.__reset = () => {
    store.current = 'dark';
    announce();
  };
  return {__esModule: true, default: useColorScheme};
});

// ---- expo-blur ----------------------------------------------------------------
// The glass under the floating tab bar (ADR-0189 D1). Jest has no native blur,
// and `blurSupported()` answers false here, so the shell normally takes the 94%
// fallback. A test that forces the blur branch (`resetBlurSupportForTests(true)`)
// gets a plain View that still carries its props, so the intensity and tint the
// shell asked for can be read off the render tree.
jest.mock('expo-blur', () => {
  const React = require('react');
  const {View} = require('react-native');
  const BlurView = props => React.createElement(View, {...props, testID: 'blur-view'});
  return {BlurView};
});

// ---- expo-haptics -------------------------------------------------------------
// #3580. 시뮬레이터에도 Jest 에도 햅틱 엔진은 없다. 이 대역은 **무엇을 몇 번 요청했는가**
// 만 기록한다 (plain 함수: `restoreAllMocks` 가 jest.fn 구현을 지운다) — 「탭을 바꿀 때 한 번, 재탭에는 0번」을 시험이 `__calls` 에서 읽는다.
// 실제 진동의 세기·타이밍은 실기기에서만 잰다(PR 본문 「미검증」).
jest.mock('expo-haptics', () => {
  const calls = [];
  return {
    __calls: calls,
    ImpactFeedbackStyle: {Light: 'light', Medium: 'medium', Heavy: 'heavy', Soft: 'soft', Rigid: 'rigid'},
    NotificationFeedbackType: {Success: 'success', Warning: 'warning', Error: 'error'},
    selectionAsync: () => {
      calls.push('selection');
      return Promise.resolve();
    },
    impactAsync: style => {
      calls.push(`impact:${style}`);
      return Promise.resolve();
    },
    notificationAsync: type => {
      calls.push(`notification:${type}`);
      return Promise.resolve();
    },
  };
});

// ---- expo-glass-effect ---------------------------------------------------------
// #3580. 리퀴드 글래스는 iOS 26 네이티브 뷰라 Jest 에 그릴 것이 없다. `liquidGlassSupported()`
// 는 `requireOptionalNativeModule`(위에서 null)로 묻고 Jest 에서는 false 이므로 이 모듈은
// 시험이 `resetLiquidGlassSupportForTests(true)` 로 그 갈래를 못 박을 때만 불린다. 그때도
// props 를 단 View 로 남아 `glassEffectStyle`·`colorScheme` 를 렌더 트리에서 읽는다.
jest.mock('expo-glass-effect', () => {
  const React = require('react');
  const {View} = require('react-native');
  const GlassView = props => React.createElement(View, props);
  return {GlassView};
});

// ---- expo-video ----------------------------------------------------------------
// #5208. 영상 재생은 네이티브 AVPlayer 라 Jest 에 재생할 것이 없다. 이 대역이 하는 일은 **어디로 무엇이 갔는가**를 기록하는 것이다:
// `replaceAsync` 에 간 소스(주소·헤더·`useCaching`), `play`/`pause`/`replay` 호출, 재생 위치(`currentTime` 쓰기), 해제 여부.
// 플레이어의 사건(`statusChange`·`timeUpdate`·`playToEnd` …)은 시험이 `__emit` 으로 직접 일으킨다 — 실제 AVPlayer 의 타이밍을 흉내
// 내지 않는다(그건 시뮬레이터 레인이 잰다). `useVideoPlayer` 는 진짜처럼 마운트마다 플레이어 하나를 만들고 언마운트에 해제한다.
jest.mock('expo-video', () => {
  const React = require('react');
  const {View} = require('react-native');
  const players = [];
  class FakeVideoPlayer {
    constructor(source) {
      this.sources = [source];
      this.calls = [];
      this.listeners = new Map();
      this.released = false;
      this.playing = false;
      this.muted = false;
      this.currentTime = 0;
      this.duration = 0;
      this.status = 'idle';
      this.seeks = [];
      players.push(this);
    }
    get source() {
      return this.sources[this.sources.length - 1];
    }
    addListener(name, listener) {
      const set = this.listeners.get(name) ?? new Set();
      set.add(listener);
      this.listeners.set(name, set);
      return {remove: () => set.delete(listener)};
    }
    __emit(name, payload) {
      for (const listener of [...(this.listeners.get(name) ?? [])]) listener(payload);
    }
    play() {
      this.calls.push('play');
      this.playing = true;
      this.__emit('playingChange', {isPlaying: true, oldIsPlaying: false});
    }
    pause() {
      this.calls.push('pause');
      this.playing = false;
      this.__emit('playingChange', {isPlaying: false, oldIsPlaying: true});
    }
    replay() {
      this.calls.push('replay');
      this.currentTime = 0;
      this.play();
    }
    async replaceAsync(source) {
      this.calls.push('replaceAsync');
      this.sources.push(source);
      this.status = 'readyToPlay';
    }
    seekBy(seconds) {
      this.currentTime += seconds;
    }
  }
  // `currentTime` 쓰기를 기록한다(위치 복원이 정말 일어났는지 시험이 본다).
  Object.defineProperty(FakeVideoPlayer.prototype, 'currentTime', {
    get() {
      return this._currentTime ?? 0;
    },
    set(value) {
      this._currentTime = value;
      if (this.seeks) this.seeks.push(value);
    },
  });
  const useVideoPlayer = (source, setup) => {
    const ref = React.useRef(null);
    if (ref.current === null) {
      ref.current = new FakeVideoPlayer(source);
      setup?.(ref.current);
    }
    React.useEffect(() => {
      const player = ref.current;
      return () => {
        player.released = true;
      };
    }, []);
    return ref.current;
  };
  const VideoView = props => React.createElement(View, props);
  return {
    useVideoPlayer,
    VideoView,
    createVideoPlayer: source => new FakeVideoPlayer(source),
    __players: players,
    __reset: () => {
      players.length = 0;
    },
  };
});

// ---- 새 버전 배너 (#3905) ----------------------------------------------------
// 홈·프로필을 마운트하는 모든 시험이 GitHub Pages 로 요청을 보내지 않게, 훅의 기본값은
// 「제안 없음」이다. 배너 자체를 보는 시험은 `jest.mock` 으로 이 값을 바꾸고, 피드를 읽는
// 시험(`appUpdateFeed.test.ts`)은 훅이 아니라 `feed.ts` 를 직접 쓴다.
jest.mock('./src/features/appUpdate/useAppUpdateOffer', () => ({
  useAppUpdateOffer: () => null,
}));
