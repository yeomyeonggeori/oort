import UIKit

/// 켤 때의 층 하나. 창이 선 직후에 얹고(`SceneDelegate`), 앱을 켜는 동안 한 번만 선다: 잠갔다 다시 열거나 창이 다시 붙는 것은 켜는 것이 아니다.
public enum MomoLaunch {
  private static let lock = NSLock()
  private static var up = false
  private static var begun = false
  private static weak var view: MomoLaunchView?
  /// 자바스크립트로 건네는 길.
  static var tell: ((String) -> Void)?

  /// 지금 하늘이 덮고 있나. 자바스크립트 스레드에서도 묻는다.
  static var standing: Bool { lock.withLock { up } }

  public static func begin(in window: UIWindow) {
    guard !begun else { return }
    begun = true
    guard let sky = MomoLaunchView(frame: window.bounds) else { return }
    sky.tell = { what in
      if what == "end" { lock.withLock { up = false } }
      tell?(what)
    }
    window.addSubview(sky)
    // 켜는 화면의 밝은 글자(Info.plist)는 앱의 장면으로 이어지지 않는다. 여기서 정하지 않으면 자바스크립트가 정할 때까지 밤하늘 위의 시계가 검다.
    UIApplication.shared.setStatusBarStyle(.lightContent, animated: false)
    view = sky
    lock.withLock { up = true }
    sky.start()
  }

  static func with(_ act: @escaping (MomoLaunchView) -> Void) {
    DispatchQueue.main.async { if let view { act(view) } }
  }
}
