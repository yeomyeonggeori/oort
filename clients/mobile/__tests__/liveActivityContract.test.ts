import {execFileSync} from 'child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {join, resolve} from 'path';
import {
  areLiveActivitiesEnabled,
  decodeLiveActivityContentState,
  isLiveActivitySupported,
  LIVE_ACTIVITY_FALLBACK_ASSET_NAME,
  resolveLiveActivityLogoAsset,
  validateLiveActivityPayloadBudget,
} from '../src/liveActivity/native';

const APP_ROOT = resolve(__dirname, '..');
const IOS_ROOT = join(APP_ROOT, 'ios');
const LIVE_ACTIVITY_DIR = join(IOS_ROOT, 'LiveActivity');
const MODULE_IOS_DIR = join(
  APP_ROOT,
  'modules/momo-live-activity-native/ios',
);
const SIM_CHECK = join(
  APP_ROOT,
  'modules/momo-live-activity-native/sim-check/LiveActivityContractCheck.swift',
);
const PBXPROJ = join(IOS_ROOT, 'MomoMobile.xcodeproj/project.pbxproj');

const REQUIRED_LOCALES = [
  'en',
  'ko',
  'ja',
  'zh-Hans',
  'zh-Hant',
  'es-419',
  'fr',
] as const;

const REQUIRED_STRING_KEYS = [
  'live_activity.status.queued',
  'live_activity.status.running',
  'live_activity.status.paused',
  'live_activity.status.awaiting_approval',
  'live_activity.status.delayed',
  'live_activity.status.succeeded',
  'live_activity.status.failed',
  'live_activity.status.timed_out',
  'live_activity.status.cancelled',
  'live_activity.status.ended',
  'live_activity.note.queued',
  'live_activity.note.running',
  'live_activity.note.paused',
  'live_activity.note.awaiting_approval',
  'live_activity.note.delayed',
  'live_activity.note.succeeded',
  'live_activity.note.failed',
  'live_activity.note.timed_out',
  'live_activity.note.cancelled',
  'live_activity.action.open',
  'live_activity.action.check_in_app',
  'live_activity.a11y.approval_mark',
  'live_activity.a11y.paused_mark',
] as const;

const REQUIRED_TAP_I18N_LOCALES = [
  'en-US',
  'ko-KR',
  'ja-JP',
  'zh-Hans',
  'zh-Hant',
  'es-419',
  'fr-FR',
] as const;

const REQUIRED_TAP_I18N_KEYS = [
  'notifications.liveActivity.unavailable',
  'notifications.liveActivity.wrongAccount',
  'notifications.liveActivity.noAccess',
  'notifications.liveActivity.alreadyDecided',
  'notifications.liveActivity.noApprovalPermission',
  'notifications.liveActivity.sessionRequired',
] as const;

const CORE_I18N_CATALOGS = resolve(
  APP_ROOT,
  '../../packages/momo-core/src/i18n/catalogs',
);

function parseStringsFile(path: string): Record<string, string> {
  const raw = readFileSync(path, 'utf8');
  const map: Record<string, string> = {};
  for (const match of raw.matchAll(/^"([^"]+)"\s*=\s*"([^"]+)";\s*$/gm)) {
    map[match[1]] = match[2];
  }
  return map;
}

describe('LA-P1 Live Activity packaging, signing, and shared model (#7523)', () => {
  it('enables NSSupportsLiveActivities in the app Info.plist and keeps Push Notifications on the app only', () => {
    const appPlist = readFileSync(
      join(IOS_ROOT, 'MomoMobile/Info.plist'),
      'utf8',
    );
    expect(appPlist).toMatch(
      /<key>NSSupportsLiveActivities<\/key>\s*<true\/>/,
    );

    const appEntitlements = readFileSync(
      join(IOS_ROOT, 'MomoMobile/MomoMobile.entitlements'),
      'utf8',
    );
    expect(appEntitlements).toContain('<key>aps-environment</key>');

    const extEntitlements = readFileSync(
      join(LIVE_ACTIVITY_DIR, 'MomoMobileLiveActivity.entitlements'),
      'utf8',
    ).replace(/<!--[\s\S]*?-->/g, '');
    expect(extEntitlements).not.toContain('aps-environment');
    expect(extEntitlements).not.toContain('keychain-access-groups');
    expect(extEntitlements).not.toContain(
      'com.apple.developer.usernotifications.communication',
    );
  });

  it('registers MomoMobileLiveActivity as an embedded Widget Extension sharing Swift model files with the local Expo module', () => {
    const pbxproj = readFileSync(PBXPROJ, 'utf8');
    expect(
      pbxproj.match(/PRODUCT_BUNDLE_IDENTIFIER = app\.momo\.ios\.LiveActivity;/g)
        ?.length,
    ).toBe(2);
    expect(pbxproj).toContain(
      'MomoMobileLiveActivity.appex in Embed Foundation Extensions',
    );
    expect(pbxproj).toContain(
      'path = "../modules/momo-live-activity-native/ios/MomoLiveActivityAttributes.swift";',
    );
    expect(pbxproj).toContain(
      'path = "../modules/momo-live-activity-native/ios/MomoLiveActivityPresentation.swift";',
    );

    const extPlist = readFileSync(join(LIVE_ACTIVITY_DIR, 'Info.plist'), 'utf8');
    expect(extPlist).toContain(
      '<string>com.apple.widgetkit-extension</string>',
    );

    const buildSim = readFileSync(
      join(APP_ROOT, 'scripts/build-sim.sh'),
      'utf8',
    );
    expect(buildSim).toContain('MomoMobileLiveActivity.appex');
    expect(buildSim).toContain('NSSupportsLiveActivities');

    const ciPost = readFileSync(
      join(IOS_ROOT, 'ci_scripts/ci_post_xcodebuild.sh'),
      'utf8',
    );
    expect(ciPost).toContain('MomoMobileLiveActivity.appex');
    expect(ciPost).toContain('NSSupportsLiveActivities');
  });

  it('bundles kometto-badge fallback assets and makes zero outbound network requests in the extension', () => {
    const imagesetDir = join(
      LIVE_ACTIVITY_DIR,
      'Assets.xcassets/kometto-badge.imageset',
    );
    for (const file of [
      'Contents.json',
      'kometto-badge.png',
      'kometto-badge@2x.png',
      'kometto-badge@3x.png',
    ]) {
      expect(existsSync(join(imagesetDir, file))).toBe(true);
    }

    const extensionSwiftFiles = [
      join(LIVE_ACTIVITY_DIR, 'MomoLiveActivityWidget.swift'),
      join(MODULE_IOS_DIR, 'MomoLiveActivityAttributes.swift'),
      join(MODULE_IOS_DIR, 'MomoLiveActivityPresentation.swift'),
    ];
    const forbiddenNetworkOrPrivacy =
      /\b(URLSession|URLRequest|AsyncImage|NWConnection|CFNetwork|UserDefaults|NSUserDefaults)\b|https?:\/\//;
    for (const file of extensionSwiftFiles) {
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(forbiddenNetworkOrPrivacy);
    }
  });

  it('keeps names, stage slots, and direct approval buttons at zero in attributes and widget UI', () => {
    const attributesSwift = readFileSync(
      join(MODULE_IOS_DIR, 'MomoLiveActivityAttributes.swift'),
      'utf8',
    )
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(attributesSwift).not.toMatch(
      /\b(agentName|channelName|workspaceName|runTitle|stage|approvalId|approval_id|logoUrl|logo_url)\b/,
    );

    const widgetSwift = readFileSync(
      join(LIVE_ACTIVITY_DIR, 'MomoLiveActivityWidget.swift'),
      'utf8',
    )
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(widgetSwift).not.toMatch(/\b(AppIntent|LiveActivityIntent|Button\s*\()/);
    expect(widgetSwift).toContain('compactLeading:');
    expect(widgetSwift).toContain('compactTrailing:');
    expect(widgetSwift).toContain('minimal:');
    expect(widgetSwift).toContain('DynamicIslandExpandedRegion(.bottom)');
    expect(widgetSwift).toContain('.widgetURL(Self.tapURL(for: context, presentation: presentation))');
    expect(attributesSwift).toContain('public let linkKey: String');
    expect(attributesSwift).toContain('enum MomoLiveActivityDeepLink');
  });

  it('observes pushTokenUpdates and activityStateUpdates in Swift lifecycle with zero pushToStartToken', () => {
    const lifecycleSwift = readFileSync(
      join(MODULE_IOS_DIR, 'MomoLiveActivityLifecycle.swift'),
      'utf8',
    )
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(lifecycleSwift).toContain('activity.pushTokenUpdates');
    expect(lifecycleSwift).toContain('activity.activityStateUpdates');
    expect(lifecycleSwift).toContain('pushType: .token');
    expect(lifecycleSwift).not.toMatch(/pushToStartToken|pushToStartTokenUpdates/);
    expect(lifecycleSwift).not.toMatch(/\b(print|NSLog|os_log)\s*\(/);
  });

  it('provides all Live Activity tap notice keys across all seven core i18n locales', () => {
    for (const locale of REQUIRED_TAP_I18N_LOCALES) {
      const jsonPath = join(CORE_I18N_CATALOGS, locale, 'notifications.json');
      expect(existsSync(jsonPath)).toBe(true);
      const catalog = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<
        string,
        string
      >;
      for (const key of REQUIRED_TAP_I18N_KEYS) {
        expect(catalog[key]?.trim()).toBeTruthy();
      }
    }
  });

  it('provides all Live Activity copy keys across all seven locales', () => {
    for (const locale of REQUIRED_LOCALES) {
      const path = join(
        LIVE_ACTIVITY_DIR,
        `${locale}.lproj/Localizable.strings`,
      );
      expect(existsSync(path)).toBe(true);
      const entries = parseStringsFile(path);
      for (const key of REQUIRED_STRING_KEYS) {
        expect(entries[key]?.trim()).toBeTruthy();
      }
    }

    const ko = parseStringsFile(
      join(LIVE_ACTIVITY_DIR, 'ko.lproj/Localizable.strings'),
    );
    expect(ko['live_activity.status.running']).toBe('작업 중');
    expect(ko['live_activity.status.awaiting_approval']).toBe('승인 필요');
    expect(ko['live_activity.status.paused']).toBe('일시정지');
    expect(ko['live_activity.status.queued']).toBe('대기 중');
    expect(ko['live_activity.status.delayed']).toBe('업데이트 확인 필요');
    expect(ko['live_activity.status.succeeded']).toBe('완료');
    expect(ko['live_activity.status.failed']).toBe('실패');
    expect(ko['live_activity.status.timed_out']).toBe('시간 초과');
    expect(ko['live_activity.status.cancelled']).toBe('취소됨');
    expect(ko['live_activity.action.open']).toBe('열기');
    expect(ko['live_activity.action.check_in_app']).toBe('앱에서 확인');
  });

  it('falls back safely in the JS native bridge when the native module is absent under Jest', () => {
    expect(isLiveActivitySupported()).toBe(false);
    expect(areLiveActivitiesEnabled()).toBe(false);
    expect(resolveLiveActivityLogoAsset('claude')).toBe(
      LIVE_ACTIVITY_FALLBACK_ASSET_NAME,
    );
    expect(decodeLiveActivityContentState('{"status":"running"}')).toBeNull();
    expect(
      validateLiveActivityPayloadBudget({
        workspaceId: '019b2c10-4b2a-7c10-8a11-000000000001',
        channelId: '019b2c10-4b2a-7c10-8a11-000000000002',
        runId: '019b2c10-4b2a-7c10-8a11-000000000003',
      }),
    ).toBeNull();
  });

  it('compiles and passes the shared Swift wire, state, timing, dismissal, and layout contract check', () => {
    if (process.platform !== 'darwin') {
      return;
    }
    const workDir = mkdtempSync(join(tmpdir(), 'momo-la-swift-'));
    try {
      const binPath = join(workDir, 'live-activity-check');
      const cachePath = join(workDir, 'module-cache');
      execFileSync(
        'swiftc',
        [
          '-module-cache-path',
          cachePath,
          join(MODULE_IOS_DIR, 'MomoLiveActivityAttributes.swift'),
          join(MODULE_IOS_DIR, 'MomoLiveActivityPresentation.swift'),
          join(MODULE_IOS_DIR, 'MomoLiveActivityLifecycle.swift'),
          SIM_CHECK,
          '-o',
          binPath,
        ],
        {stdio: 'pipe'},
      );
      const out = execFileSync(binPath, [], {encoding: 'utf8'});
      expect(out).toContain('OK: LA-P1 Swift contract check passed');

      execFileSync(
        'xcrun',
        [
          '--sdk',
          'iphonesimulator',
          'swiftc',
          '-target',
          'arm64-apple-ios16.4-simulator',
          '-module-cache-path',
          cachePath,
          '-typecheck',
          join(MODULE_IOS_DIR, 'MomoLiveActivityAttributes.swift'),
          join(MODULE_IOS_DIR, 'MomoLiveActivityPresentation.swift'),
          join(MODULE_IOS_DIR, 'MomoLiveActivityLifecycle.swift'),
          join(LIVE_ACTIVITY_DIR, 'MomoLiveActivityWidget.swift'),
        ],
        {stdio: 'pipe'},
      );
    } finally {
      rmSync(workDir, {recursive: true, force: true});
    }
  });
});
