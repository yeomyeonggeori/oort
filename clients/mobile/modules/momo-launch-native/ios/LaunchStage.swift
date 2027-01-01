import UIKit

// =============================================================================
// 하늘이 갈라지는 동안 앱이 자리를 잡는 움직임 (#8097): 틀 · 목록의 줄 · 코메토의 얼굴 · 단추와 아래 줄의 눌림.
//
// React Native의 뷰를 `nativeID` 로 찾아 그 층에 애니메이션만 얹는다. 혜성과 시계가 같아 어긋나지 않고, 자바스크립트가 바빠도 늦지 않는다. 뷰의 값은 그대로라
// 못 찾거나 도중에 뷰가 바뀌어도 늘 제자리에 보인다. 이름은 `src/boot/launchSky.ts` 의 `LAUNCH_VIEW` 와 같다.
// =============================================================================

enum LaunchStage {
  static func face(in window: UIWindow) -> UIView? { find("launch-face", in: window).first }

  static func play(in window: UIWindow, under sky: UIView, from start: CFTimeInterval, lands: Double, face: UIView?) {
    let V = LaunchValue.self
    for page in window.subviews where page !== sky { rise(page.layer, V.frame, V.frameRise, at: start + V.frameAt) }

    let shown = window.bounds
    let rows = find("launch-rows", in: window).flatMap(cells)
      .map { ($0, $0.convert($0.bounds, to: window)) }
      .filter { $1.height > 0 && $1.intersects(shown) }
      .sorted { $0.1.minY < $1.1.minY }
    for (i, (row, _)) in rows.enumerated() {
      let at = start + V.rowAt + Double(i) * V.rowStep
      rise(row.layer, V.row, V.rowRise, at: at)
      add(ink(from: 0, V.rowInk), to: row.layer, at: at)
    }

    guard let face else { return }
    let land = start + lands
    // 얼굴은 그림 속 방울의 자리에서 피어난다. 그때까지 칸은 비어 있다.
    let x = (V.knob[0] - 0.5) * face.bounds.width, y = (V.knob[1] - 0.5) * face.bounds.height, small = 0.24
    let bloom = CABasicAnimation(keyPath: "transform")
    bloom.fromValue = CATransform3DTranslate(CATransform3DScale(CATransform3DMakeTranslation(x, y, 0), small, small, 1), -x, -y, 0)
    bloom.duration = V.bloom
    bloom.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
    add(bloom, to: face.layer, at: land)
    add(ink(from: 0, 0.018), to: face.layer, at: land)

    // 눌렸다 돌아오는 것은 혜성과 같은 셈이다: 머리가 단추와 함께 움직인다.
    if let button = find("launch-button", in: window).first {
      knock(button.layer, "transform.scale", additive: false, at: land) { LaunchFlight.scale($0) }
    }
    if let bar = find("launch-bar", in: window).first {
      knock(bar.layer, "position.y", additive: true, at: land) { V.dipDeep * V.dip.knock($0) }
    }
  }

  private static func rise(_ layer: CALayer, _ spring: LaunchSpring, _ from: Double, at: CFTimeInterval) {
    let move = CASpringAnimation(keyPath: "position.y")
    (move.mass, move.stiffness, move.damping) = (1, spring.stiffness, spring.damping)
    (move.fromValue, move.toValue, move.isAdditive) = (-from, 0, true)
    move.duration = move.settlingDuration
    add(move, to: layer, at: at)
  }

  private static func ink(from: Double, _ duration: Double) -> CABasicAnimation {
    let ink = CABasicAnimation(keyPath: "opacity")
    (ink.fromValue, ink.duration) = (from, duration)
    return ink
  }

  private static func knock(_ layer: CALayer, _ key: String, additive: Bool, at: CFTimeInterval, _ value: (Double) -> Double) {
    let long = 0.6, steps = 72, press = CAKeyframeAnimation(keyPath: key)
    press.values = (0...steps).map { value(Double($0) / Double(steps) * long) }
    (press.duration, press.isAdditive) = (long, additive)
    add(press, to: layer, at: at)
  }

  /// 시작하기 전에는 첫 모습으로 있고, 끝나면 사라진다.
  private static func add(_ move: CAAnimation, to layer: CALayer, at: CFTimeInterval) {
    move.beginTime = layer.convertTime(at, from: nil)
    move.fillMode = .backwards
    if #available(iOS 15.0, *) { move.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120) }
    layer.add(move, forKey: nil)
  }

  /// 굴러가는 목록이 담은 것들.
  private static func cells(_ list: UIView) -> [UIView] {
    var next = [list]
    while let view = next.popLast() {
      if let scroll = view as? UIScrollView { return scroll.subviews.max { $0.subviews.count < $1.subviews.count }?.subviews ?? [] }
      next += view.subviews
    }
    return []
  }

  private static let name = NSSelectorFromString("nativeId")
  private static func find(_ id: String, in root: UIView) -> [UIView] {
    var found: [UIView] = [], next = [root]
    while let view = next.popLast() {
      if view.responds(to: name), view.value(forKey: "nativeId") as? String == id { found.append(view) } else { next += view.subviews }
    }
    return found
  }
}
