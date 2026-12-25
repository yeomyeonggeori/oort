import UIKit

/**
 * Where the ledger meets the app's life (#8174, ADR-0238 D2). `install` runs in
 * `application(_:didFinishLaunchingWithOptions:)` before React Native exists.
 *
 * A run starts when the app comes to the front and ends when it goes to the back. Being inactive (the notification list
 * half way down, the app switcher) is neither. An app swiped away in the switcher has already gone to the back.
 */
public enum MomoAppRuns {
  static private(set) var ledger: MomoAppRunLedger?
  private static var arrived = false

  /** `counts` is false in a development build; the launch argument `-momoAppRuns YES` turns counting on in one. */
  public static func install(counts: Bool) {
    let info = Bundle.main.infoDictionary
    guard ledger == nil, counts || ProcessInfo.processInfo.arguments.contains("-momoAppRuns"),
      let appVersion = info?["CFBundleShortVersionString"] as? String,
      let build = info?["CFBundleVersion"] as? String,
      let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
    else { return }
    let ledger = MomoAppRunLedger(
      folder: support.appendingPathComponent("app-runs", isDirectory: true),
      defaults: .standard, appVersion: appVersion, build: build)
    self.ledger = ledger

    let center = NotificationCenter.default
    center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { _ in
      arrived = true
      ledger.begin()
    }
    for leaving in [UIApplication.didEnterBackgroundNotification, UIApplication.willTerminateNotification] {
      center.addObserver(forName: leaving, object: nil, queue: nil) { _ in ledger.end() }
    }

    // React Native starts while the scene connects, and `willEnterForeground` only comes after that. An app that dies in
    // between was in front of a person all the same, so the mark goes down now.
    guard isLaunchedToFront() else { return }
    ledger.begin()
    // If it never arrives in front, it was not a use. A main thread that is stuck cannot run this, and that one counts.
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
      if !arrived { ledger.cancel() }
    }
  }

  /**
   * Did a person open this process? A silent push and a lock-screen button start one too, and UIKit says "background" and
   * connects the scene in all three cases. What differs is the role iOS gives the task (measured on iOS 27.2: 1 when a
   * person opens it, 2 for a push, 6 for a notification button).
   */
  private static func isLaunchedToFront() -> Bool {
    var policy = task_category_policy_data_t()
    var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: policy) / MemoryLayout<integer_t>.size)
    var isDefault: boolean_t = 0
    let read = withUnsafeMutablePointer(to: &policy) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_policy_get(mach_task_self_, task_policy_flavor_t(TASK_CATEGORY_POLICY), $0, &count, &isDefault)
      }
    }
    return read == KERN_SUCCESS && policy.role == TASK_FOREGROUND_APPLICATION
  }
}
