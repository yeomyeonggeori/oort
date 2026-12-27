// `internal import`, not a bare `import`: expo-modules-autolinking generates
// Pods/Target Support Files/Pods-MomoMobile/ExpoModulesProvider.swift into THIS
// target with `internal import Expo` (line 10). Two files in one module may not
// import the same module at different access levels, and a bare `import` is
// "ambiguous implicit" rather than internal — it fails the build outright.
internal import Expo
// `internal` for the same reason: ExpoModulesProvider.swift imports every module that
// declares a Module — the three below included — as `internal import`.
internal import MomoAnswerStoreNative
internal import MomoAppRunsNative
internal import MomoPushActionNative
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider
import UIKit

// =============================================================================
// Why this subclasses ExpoAppDelegate (goal RN-N1, ADR-0137 이행 순서 5)
//
// expo-notifications does not swizzle UIApplicationDelegate. It receives the
// APNs device token through Expo's app-delegate subscriber mechanism:
// `NotificationsAppDelegateSubscriber` / `PushTokenAppDelegateSubscriber`
// implement `ExpoAppDelegateSubscriber`, and only `ExpoAppDelegate` forwards
// `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)` on to them
// (node_modules/expo/ios/AppDelegates/ExpoAppDelegate.swift:136).
//
// A plain `UIResponder, UIApplicationDelegate` — what the bare RN template
// generates, and what this file used to be — never forwards that callback, so
// `getDevicePushTokenAsync()` would hang forever without an error. Silent, which
// is exactly the failure class this batch exists to avoid.
//
// The UNUserNotificationCenter delegate is deliberately NOT set here.
// expo-notifications' `NotificationCenterManager` claims it, and it refuses to
// claim it if something else got there first, logging and giving up
// (NotificationCenterManager.swift:51-60) — after which expo's JS listeners are
// dead. Our notification handling attaches through its public multi-delegate
// seam instead, and it is NOT set here either: JS-side handling (답장, body taps)
// rides expo's own emitter (src/push/notifications.ts), and the lock screen's
// 승인/거절 is answered by one more delegate on that seam, attached below
// (#3931, ADR-0204 D6).
// =============================================================================

// Scene life cycle (#6015). An app built with the iOS 27 SDK that does not adopt
// UIScene is stopped by UIKit the moment its first scene is created. Info.plist's
// UIApplicationSceneManifest names `SceneDelegate` (SceneDelegate.swift), Expo's
// `ExpoAppSceneDelegate`, which creates the window and starts React Native into
// it from `scene(_:willConnectTo:options:)`. So this class only builds the factory
// and hands it over through `ExpoReactNativeFactoryProvider`; it no longer makes a
// window. The scene delegate also writes its window back into `window` below.
@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  var window: UIWindow?

  var reactNativeDelegate: ReactNativeDelegate?
  // `RCTReactNativeFactory?`, the exact type ExpoReactNativeFactoryProvider asks
  // for; the value is still the ExpoReactNativeFactory built below.
  var reactNativeFactory: RCTReactNativeFactory?

  // The module name index.js registers. The provider's default is "main", which
  // would start a surface nothing is registered under.
  var reactNativeFactoryModuleName: String { "MomoMobile" }

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // FIRST, before anything can ask a server: every session made from the default configuration keeps
    // answers in `URLCache.shared`, and this puts the app's own store there (#4253,
    // modules/momo-answer-store-native).
    MomoAnswerStore.install()
    // Nothing that was passing through the temporary folder outlives a launch.
    MomoPassingFiles.remove(in: FileManager.default.temporaryDirectory)

    // Before React Native exists. A phone that is locked and has not run oort
    // for hours is launched in the background for a lock-screen 승인/거절 and the
    // response arrives right after this method returns; expo's own JS-facing
    // delegate only appears once the bridge is up, and by then expo has parked the
    // response and told iOS it is finished. This one holds a background task from
    // inside `didReceive` (modules/momo-push-action-native). It also makes sure
    // expo's NotificationCenterManager has claimed UNUserNotificationCenter.delegate,
    // which iOS requires before this method returns.
    MomoPushActionInstaller.install()

    // Before React Native too: an app that dies on its way to the first screen is counted at the next
    // launch (#8174, ADR-0238 D2, modules/momo-app-runs-native). A development build does not count.
#if DEBUG
    MomoAppRuns.install(counts: false)
#else
    MomoAppRuns.install(counts: true)
#endif

    let delegate = ReactNativeDelegate()
    // ExpoReactNativeFactory, not RCTReactNativeFactory: it routes root-view
    // creation through ExpoReactDelegate, which is how Expo modules take part in
    // startup. It hard-requires an ExpoReactNativeFactoryDelegate —
    // ExpoReactNativeFactory.swift:33 fatalErrors on anything else.
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = MomoDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

    // No window and no startReactNative here: the scene delegate does both once
    // UIKit connects the scene, after this method has returned. The lock-screen
    // 승인/거절 does not wait for that: its handler, installed above, is native.

    // Load-bearing: this is what hands the launch event to every registered Expo
    // subscriber. Returning `true` instead would leave expo-notifications
    // uninitialised and the token callback unhooked.
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  // Warm `oort://` / `momo://` (OS camera, Safari, another app) must reach JS
  // `Linking` 'url'. ExpoAppDelegate only forwards this to Expo subscribers;
  // RCTLinkingManager is not one. Under the scene life cycle UIKit calls the scene
  // delegate, not this method; Expo's SceneEventForwarder calls this method from
  // there and skips its own RCTLinkingManager call when this one already made it,
  // so the 'url' event fires once. A cold launch's URL arrives in the scene's
  // connection options, and ExpoAppSceneDelegate rebuilds the launch options
  // `Linking.getInitialURL()` reads from it.
  override func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    if RCTLinkingManager.application(app, open: url, options: options) {
      return true
    }
    return super.application(app, open: url, options: options)
  }
}

/// React Native's codegen builds `imageURLLoaderClassNames` from the libraries the community CLI
/// autolinks. Expo modules are not in that list, so `expo-media-library`'s own
/// `codegenConfig.ios.modulesConformingToProtocol` (`RCTImageURLLoader: MediaLibraryImageLoader`) is
/// never read: the generated list is empty and, under Bridgeless, `<Image source={{uri: 'ph://…'}} />`
/// dies with the RedBox "No suitable image URL loader found for ph://…" (#4181 — seen on the
/// simulator with the photo card's thumbnails). Registering the class here is the whole fix; the
/// class itself ships in the ExpoMediaLibrary pod. `projectShape.test.ts` holds this line.
final class MomoDependencyProvider: RCTAppDependencyProvider {
  override func imageURLLoaderClassNames() -> [String] {
    super.imageURLLoaderClassNames() + ["MediaLibraryImageLoader"]
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  // The React root view is what a cold start shows between the launch screen
  // and JS's first frame (the boot screen, `Booting` in App.tsx). React Native
  // paints it `systemBackgroundColor` — pure white or pure black
  // (RCTRootViewFactory.mm) — between two surfaces painted the token `bg`, and
  // that gap is a blink on every launch. LaunchBackground is the colour asset
  // LaunchScreen.storyboard paints; projectShape.test.ts holds it equal to the
  // LIGHT `bg` (#2668).
  //
  // It is ONE colour with no dark variant, on purpose (#4526, ADR-0189 amendment
  // 5, owner 2026-10-26): the phone's default scheme is light, and while this
  // asset had a dark variant a dark device that never chose opened on a dark
  // launch screen and then flipped to the light app. So neither the launch
  // screen nor this root view follows the device's appearance any more. The
  // cost is the mirror image and it is accepted: a phone that chose dark (or
  // follows a dark system) sees this light surface until JS paints its first
  // frame in dark. Reading the stored choice natively to shorten that step is a
  // follow-up, not done here. Do not hand the asset a dark variant back, and do
  // not pin the whole app's interface style (UIUserInterfaceStyle in Info.plist,
  // overrideUserInterfaceStyle or traitOverrides here, Appearance.setColorScheme
  // in JS) to get the same effect: that would freeze React Native's `Appearance`
  // at light and make the 「시스템」 choice a lie. projectShape.test.ts holds these.
  //
  // The launch screen now carries one picture, Cometto standing by the star it is
  // about to roll (#8097, owner 2026-12-25), and JS takes that picture over in the
  // same place. React Native mounts its first views before their images are
  // decoded, so between the launch screen and JS's first picture there are frames
  // with no Cometto at all. The same storyboard view therefore lies BEHIND the
  // React content: same file, same constraints, so it stands where the launch
  // screen's did to the pixel. JS keeps its tree transparent until its own picture
  // is up (src/boot/launch, at most half a second), then paints over this one.
  // It is taken away once React content has been up for a while: nothing may ever
  // see it through a gap in the app.
  //
  // `super` first: Expo hands this call on to its subscribers.
  override func customize(_ rootView: UIView) {
    super.customize(rootView)
    rootView.backgroundColor = UIColor(named: "LaunchBackground") ?? rootView.backgroundColor
    layLaunchScene(behind: rootView)
  }

  private func layLaunchScene(behind rootView: UIView) {
    guard let scene = UIStoryboard(name: "LaunchScreen", bundle: nil).instantiateInitialViewController()?.view else {
      return
    }
    scene.frame = rootView.bounds
    scene.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    scene.isUserInteractionEnabled = false
    scene.accessibilityElementsHidden = true
    rootView.insertSubview(scene, at: 0)
    var token: NSObjectProtocol?
    token = NotificationCenter.default.addObserver(
      forName: Notification.Name("RCTContentDidAppearNotification"), object: nil, queue: .main
    ) { [weak scene] _ in
      token.map(NotificationCenter.default.removeObserver)
      token = nil
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { scene?.removeFromSuperview() }
    }
  }

  override func sourceURL(for bridge: RCTBridge) -> URL? {
    self.bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
