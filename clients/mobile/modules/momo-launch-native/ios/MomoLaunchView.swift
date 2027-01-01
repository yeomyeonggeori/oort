import UIKit

// =============================================================================
// 켤 때 창의 맨 위에 서는 밤하늘과 혜성 (#8097). 앱은 그 밑에 그대로 서 있고, 하늘의 가리개에 틈을 내어 앱을 보인다.
//
//   하늘   켜는 화면(`LaunchScreen.storyboard`)을 그대로 꺼내 쓴다. 그래서 켜는 화면에서 첫 장으로 넘어갈 때 색도 별도 움직이지 않는다
//   틈     가리개(`CAShapeLayer`) 하나의 path를 장마다 바꾼다. 하늘이 앱의 위라서 「화면 - 갈라진 곳」이다: 원들을 먼저 하나로 합치고
//          (`launchGap`) 화면과 even-odd로 묶는다. 앱 쪽에 가리개를 씌우면 아래 줄의 유리가 그동안 유리가 아니게 된다
//   혜성   하늘보다 위. 앉은 뒤에는 단추와 함께 눌린다
//   앱     틀 · 줄 · 단추는 React Native의 뷰다. 그 층에 애니메이션만 얹고(`LaunchStage`) 값은 바꾸지 않는다: 하다가 멈춰도 숨은 채 남는 것이 없다
//
// 끝나면 스스로 걷힌다. 디스플레이 링크도 그때 끊는다.
// =============================================================================

final class MomoLaunchView: UIView {
  struct Words {
    let title: String
    let detail: String?
    let action: String?
    let fill, ink: UIColor
  }

  /// 층이 처음 보이는 때를 시안의 「화면이 참」으로 친다. 프로세스가 시작한 때는 쓰지 않는다: 기기가 앱을 미리 데워 두면 사람이 누르기 한참 전이다.
  private static let full = 0.25

  private let sky: UIView
  private let stars: [(view: UIView, depth: Double)]
  private let gap = CAShapeLayer()
  private let rim = CAGradientLayer(), rimLine = CAShapeLayer()
  private let comet = CALayer(), ring = CAShapeLayer(), halo = CAGradientLayer(), tail = CAGradientLayer(), tailShape = CAShapeLayer(), core = CAGradientLayer()
  private let words = LaunchWordsView()

  private var link: CADisplayLink?
  /// u = 0 인 때(`CACurrentMediaTime` 의 시계).
  private var zero: CFTimeInterval?
  private var wait: LaunchWait
  private var asked: (seat: CGPoint?, ticks: Int)?
  private var flight: LaunchFlight?
  private var fades: Double?
  private var holes: [LaunchBall] = []
  private var opened = false
  private var inked = false, landed = false
  private let calm = UIAccessibility.isReduceMotionEnabled
  private let tap = UIImpactFeedbackGenerator(style: .light)

  /// 앱에게 알린다: ink · end · retry.
  var tell: (String) -> Void = { _ in }
  /// 하늘이 걷힌 뒤 상태 막대의 글자색과, 앉을 때 울려도 되나. 자바스크립트는 바로 이때 가장 바빠서(목록이 막 섰다) 소식을 듣고 하면 0.2초 늦는다.
  var after: (clock: UIStatusBarStyle, taps: Bool)?

  init?(frame: CGRect, bundle: Bundle = .main) {
    guard let sky = UIStoryboard(name: "LaunchScreen", bundle: bundle).instantiateInitialViewController()?.view else { return nil }
    self.sky = sky
    stars = sky.subviews.filter { $0.tag > 0 }.map { ($0, Double($0.tag) / 100) }
    wait = LaunchWait(size: frame.size)
    super.init(frame: frame)
    autoresizingMask = [.flexibleWidth, .flexibleHeight]
    sky.frame = bounds
    sky.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    sky.accessibilityElementsHidden = true
    addSubview(sky)
    dress()
    layer.addSublayer(comet)
    words.press = { [weak self] in self?.tell("retry") }
    addSubview(words)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("코드로만 만든다") }

  func start() {
    let link = CADisplayLink(target: self, selector: #selector(tick))
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    link.add(to: .main, forMode: .common)
    self.link = link
  }

  /// 준비됐다. 그 화면이 다 붙은 뒤에 떠난다: 이 말은 화면이 붙기 조금 전에 온다.
  func open(seat: CGPoint?) {
    if asked == nil { asked = (seat, 0) }
  }

  func rest(_ on: Bool) {
    wait.flow.rest(on, at: zero.map { CACurrentMediaTime() - $0 } ?? Self.full)
  }

  func say(_ next: Words?) {
    guard flight == nil, fades == nil else { return }
    words.show(next)
  }

  func finish() {
    guard link != nil || superview != nil else { return }
    link?.invalidate()
    link = nil
    removeFromSuperview()
    tell("end")
    // 화면을 읽어 주는 기능은 앱의 첫 화면부터 읽는다.
    UIAccessibility.post(notification: .screenChanged, argument: nil)
  }

  /// 하늘이 덮은 곳은 여기서 멈추고, 갈라진 곳은 앱이 받는다. 한 번 누른 것이 두 곳에 닿지 않는다.
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    if opened { return false }
    return !holes.contains { hypot(point.x - $0.x, point.y - $0.y) < $0.r }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if flight == nil, wait.size != bounds.size {
      let flow = wait.flow
      wait = LaunchWait(size: bounds.size, flow: flow)
      layRing()
    }
    words.frame = CGRect(x: 0, y: bounds.height * 0.657, width: bounds.width, height: bounds.height * 0.343)
  }

  // ── 한 장 ──────────────────────────────────────────────────────────────

  @objc private func tick(_ link: CADisplayLink) {
    let now = link.targetTimestamp, zero = self.zero ?? now - Self.full
    self.zero = zero
    let u = now - zero
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    if flight == nil, fades == nil, let asked, ready(asked) { leave(asked.seat, u, zero) }
    if let fades { fade(u - fades); return }
    if calm { return }
    let e = flight.map { u - $0.departs } ?? 0
    drift(u, e)
    if let flight, e > 0 { fly(flight, e) } else { draw(wait.comet(u)) }
  }

  /// 앉을 자리가 있으면 그 단추가 붙을 때까지, 없으면 두 장을 기다린다.
  private func ready(_ ask: (seat: CGPoint?, ticks: Int)) -> Bool {
    asked = (ask.seat, ask.ticks + 1)
    if ask.seat != nil, ask.ticks < 8, let window, LaunchStage.face(in: window) == nil { return false }
    return ask.ticks >= 2
  }

  private func leave(_ seat: CGPoint?, _ u: Double, _ zero: CFTimeInterval) {
    words.show(nil)
    guard !calm else {
      fades = max(LaunchValue.calmAt, u)
      return
    }
    // 코메토의 얼굴이 그 자리에 없으면(일하는 에이전트가 고개를 내밀고 있을 때) 앉지 않고 지나간다.
    let face = seat == nil ? nil : window.flatMap(LaunchStage.face)
    let flight = LaunchFlight(size: bounds.size, seat: face == nil ? nil : seat, side: face.map { Double($0.bounds.width) } ?? 0, departs: max(LaunchValue.beat, u), wait: wait)
    self.flight = flight
    if flight.seat != nil, after?.taps == true { tap.prepare() }
    if let window { LaunchStage.play(in: window, under: self, from: zero + flight.departs, lands: flight.lands, face: face) }
  }

  private func fly(_ flight: LaunchFlight, _ e: Double) {
    if !opened {
      holes = flight.holes(e)
      opened = flight.clear(e, holes)
      if opened {
        sky.isHidden = true
        sky.layer.mask = nil
        holes = []
      } else {
        split(at: flight.comet(e).head.point)
      }
    }
    draw(flight.comet(e))
    let press = flight.press(e)
    if let seat = flight.seat {
      comet.setAffineTransform(CGAffineTransform(a: press.scale, b: 0, c: 0, d: press.scale, tx: seat.x * (1 - press.scale), ty: seat.y * (1 - press.scale) + press.dip))
    }
    if e > (flight.waited ? LaunchValue.inkWaited : LaunchValue.ink) - LaunchValue.inkLead { ink() }
    if e >= flight.lands, flight.seat != nil, !landed {
      landed = true
      if after?.taps == true, UIApplication.shared.applicationState == .active { tap.impactOccurred() }
    }
    if e >= flight.ends { finish() }
  }

  /// 동작 줄이기: 혜성 없이 하늘이 옅어지고 끝난다.
  private func fade(_ e: Double) {
    let p = seg(e, 0, LaunchValue.calmFade)
    alpha = 1 - p
    if p > 0 { holes = [LaunchBall(x: bounds.midX, y: bounds.midY, r: bounds.height)] }
    if p > 0 { ink() }
    if p >= 1 { finish() }
  }

  /// 상태 막대가 앱의 것이 된다. 앱도 곧 같은 값을 적는다.
  private func ink() {
    guard !inked else { return }
    inked = true
    if let after { UIApplication.shared.setStatusBarStyle(after.clock, animated: false) }
    tell("ink")
  }

  private func drift(_ u: Double, _ e: Double) {
    guard !sky.isHidden else { return }
    let flow = wait.flow(u) - Self.full, blow = launchBlow(e)
    for star in stars {
      let far = launchDrift(depth: star.depth, d: u - Self.full, flow: flow, blow: blow)
      star.view.transform = CGAffineTransform(translationX: (star.view.center.x - bounds.midX) * far, y: (star.view.center.y - bounds.midY) * far)
    }
  }

  private func split(at head: CGPoint) {
    let cut = launchGap(holes), path = CGMutablePath()
    path.addRect(bounds.insetBy(dx: -40, dy: -40))
    path.addPath(cut)
    if sky.layer.mask == nil { sky.layer.mask = gap }
    gap.path = path
    // 테는 둘레를 두 배로 긋고, 안쪽 절반은 가리개가 자른다.
    let box = CGRect(x: head.x - 250, y: head.y - 250, width: 500, height: 500)
    rim.frame = box
    rimLine.position = CGPoint(x: -box.minX, y: -box.minY)
    rimLine.path = cut
    rim.isHidden = holes.isEmpty
  }

  private func draw(_ now: LaunchComet) {
    for (ball, ink) in [(core, now.core), (halo, now.halo)] {
      ball.opacity = Float(ink)
      ball.position = now.head.point
      ball.setAffineTransform(CGAffineTransform(scaleX: now.head.r / 8, y: now.head.r / 8))
    }
    ring.opacity = Float(now.ring)
    let line = now.tail > 0 ? now.outline() : []
    tail.opacity = Float(line.isEmpty ? 0 : now.tail)
    guard !line.isEmpty else { return }
    let path = CGMutablePath()
    path.addLines(between: line)
    path.closeSubpath()
    // 정사각형이어야 색의 띠가 길에 곧게 선다.
    let around = path.boundingBoxOfPath, side = max(around.width, around.height, 1)
    let box = CGRect(x: around.midX - side / 2, y: around.midY - side / 2, width: side, height: side)
    let from = now.trail[0]
    tail.frame = box
    tail.startPoint = CGPoint(x: (from.x - box.minX) / side, y: (from.y - box.minY) / side)
    tail.endPoint = CGPoint(x: (now.head.x - box.minX) / side, y: (now.head.y - box.minY + 0.01) / side)
    tailShape.position = CGPoint(x: -box.minX, y: -box.minY)
    tailShape.path = path
  }

  // ── 처음 한 번 ─────────────────────────────────────────────────────────

  private func dress() {
    gap.fillRule = .evenOdd
    rim.type = .radial
    rim.startPoint = CGPoint(x: 0.5, y: 0.5)
    rim.endPoint = CGPoint(x: 1, y: 1)
    rim.paint([(0xFFC987, 1, 0), (0xFF9A62, 0.75, 0.45), (0xFB8F8F, 0, 1)])
    rimLine.fillColor = nil
    rimLine.strokeColor = UIColor.black.cgColor
    rimLine.lineWidth = 4.8
    rim.mask = rimLine
    rim.isHidden = true
    sky.layer.addSublayer(rim)

    comet.anchorPoint = .zero
    ring.fillColor = nil
    ring.strokeColor = UIColor.white.cgColor
    ring.lineWidth = 1
    layRing()
    halo.type = .radial
    halo.bounds = CGRect(x: 0, y: 0, width: 49.6, height: 49.6)
    halo.startPoint = CGPoint(x: 0.5, y: 0.5)
    halo.endPoint = CGPoint(x: 1, y: 1)
    halo.paint([(0xFFB163, 0.5, 0.2), (0xFF9A62, 0.16, 0.55), (0xFF8F6A, 0, 1)])
    tail.paint([(0xFB8D98, 0, 0), (0xFB9490, 0.55, 0.3), (0xFF9F74, 0.92, 0.62), (0xFFB04F, 1, 0.9), (0xFFAB45, 1, 1)])
    tail.mask = tailShape
    core.type = .radial
    core.bounds = CGRect(x: 0, y: 0, width: 16, height: 16)
    core.cornerRadius = 8
    core.masksToBounds = true
    core.startPoint = CGPoint(x: 0.36, y: 0.3)
    core.endPoint = CGPoint(x: 1.14, y: 1.08)
    core.paint([(0xFFD08A, 1, 0), (0xFFAB45, 1, 0.42), (0xF08A2C, 1, 1)])
    for each in [ring, halo, tail, core] {
      each.opacity = 0
      comet.addSublayer(each)
    }
  }

  private func layRing() {
    let V = LaunchValue.orbit, turn = CGAffineTransform(translationX: bounds.midX, y: bounds.midY).rotated(by: V[2] * .pi / 180)
    ring.path = UIBezierPath(ovalIn: CGRect(x: -V[0], y: -V[1], width: 2 * V[0], height: 2 * V[1])).cgPath.copy(using: [turn])
  }
}

private extension CAGradientLayer {
  func paint(_ stops: [(color: Int, ink: CGFloat, at: Double)]) {
    colors = stops.map { UIColor(launch: $0.color, $0.ink).cgColor }
    locations = stops.map { NSNumber(value: $0.at) }
  }
}

extension UIColor {
  convenience init(launch color: Int, _ alpha: CGFloat = 1) {
    self.init(red: CGFloat(color >> 16 & 255) / 255, green: CGFloat(color >> 8 & 255) / 255, blue: CGFloat(color & 255) / 255, alpha: alpha)
  }
}

/// 하늘 아래쪽의 말 한 줄과, 서버가 답하지 않을 때의 단추.
private final class LaunchWordsView: UIView {
  var press: () -> Void = {}
  private var stack: UIStackView?

  func show(_ words: MomoLaunchView.Words?) {
    let old = stack
    stack = nil
    guard let words else {
      old?.removeFromSuperview()
      return
    }
    old?.removeFromSuperview()
    let next = UIStackView(arrangedSubviews: [label(words.title, .systemFont(ofSize: 16, weight: .semibold), 23, 1)])
    next.axis = .vertical
    next.alignment = .center
    if let detail = words.detail {
      next.addArrangedSubview(label(detail, .systemFont(ofSize: 13), 18, 0.72))
      next.setCustomSpacing(4, after: next.arrangedSubviews[0])
    }
    if let action = words.action {
      next.setCustomSpacing(16, after: next.arrangedSubviews[next.arrangedSubviews.count - 1])
      next.addArrangedSubview(button(action, words))
    }
    next.translatesAutoresizingMaskIntoConstraints = false
    addSubview(next)
    NSLayoutConstraint.activate([
      next.topAnchor.constraint(equalTo: topAnchor), next.centerXAnchor.constraint(equalTo: centerXAnchor), next.widthAnchor.constraint(lessThanOrEqualToConstant: 270),
    ])
    stack = next
    // 말이 바뀔 때는 바로 바뀌고, 처음 설 때만 옅게 나타난다.
    guard old == nil else { return }
    next.alpha = 0
    UIView.animate(withDuration: 0.25, delay: 0, options: [.curveLinear, .allowUserInteraction]) { next.alpha = 1 }
  }

  private func label(_ text: String, _ font: UIFont, _ line: CGFloat, _ ink: CGFloat) -> UILabel {
    let label = UILabel(), style = NSMutableParagraphStyle(), metrics = UIFontMetrics.default
    (style.minimumLineHeight, style.alignment, style.lineBreakStrategy) = (metrics.scaledValue(for: line), .center, .hangulWordPriority)
    label.numberOfLines = 0
    label.attributedText = NSAttributedString(string: text, attributes: [
      .font: metrics.scaledFont(for: font), .foregroundColor: UIColor(launch: 0xF4F1EC, ink), .paragraphStyle: style,
    ])
    return label
  }

  private func button(_ text: String, _ words: MomoLaunchView.Words) -> UIButton {
    var look = UIButton.Configuration.filled()
    look.attributedTitle = AttributedString(text, attributes: AttributeContainer([.font: UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: 16, weight: .semibold), maximumPointSize: 22)]))
    look.baseBackgroundColor = words.fill
    look.baseForegroundColor = words.ink
    look.cornerStyle = .capsule
    look.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 20, bottom: 10, trailing: 20)
    let button = UIButton(configuration: look, primaryAction: UIAction { [weak self] _ in self?.press() })
    button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    button.accessibilityIdentifier = "restore-retry"
    return button
  }
}
