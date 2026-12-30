import CoreGraphics
import Foundation

// =============================================================================
// 켤 때의 혜성이 어디에 있고 하늘이 얼마나 갈라졌나 (#8097, 확정 시안 「B 고침 · 가」).
//
// 모든 모습은 시각의 함수다: 같은 시각을 넣으면 늘 같은 그림이 나온다. 그리는 것(`MomoLaunchView`)은 여기의 답을 층에 옮길 뿐이다. UIKit을 쓰지 않아서
// `sim-check/run.sh` 가 시안의 값과 하나씩 견준다. 상수만은 `__tests__/launchMotion.test.ts` 가 언제나 견준다.
//
//   u   아이콘에서 손을 뗀 뒤의 초    e   혜성이 떠난 뒤의 초    t   길의 시각(0 ~ `run`)
// =============================================================================

func clamp(_ x: Double, _ a: Double = 0, _ b: Double = 1) -> Double { min(b, max(a, x)) }
func mix(_ a: Double, _ b: Double, _ p: Double) -> Double { a + (b - a) * p }
func seg(_ t: Double, _ a: Double, _ b: Double) -> Double { clamp((t - a) / (b - a)) }

/// CSS의 `cubic-bezier` 와 같은 곡선.
struct LaunchCurve {
  let x1, y1, x2, y2: Double

  init(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) {
    (self.x1, self.y1, self.x2, self.y2) = (x1, y1, x2, y2)
  }

  func callAsFunction(_ x: Double) -> Double {
    if x <= 0 { return 0 }
    if x >= 1 { return 1 }
    func along(_ a: Double, _ b: Double, _ t: Double) -> Double { (((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t + 3 * a) * t }
    func slope(_ a: Double, _ b: Double, _ t: Double) -> Double { (3 * (1 - 3 * b + 3 * a) * t + 2 * (3 * b - 6 * a)) * t + 3 * a }
    var t = x
    for _ in 0..<6 {
      let d = slope(x1, x2, t)
      if abs(d) < 1e-5 { break }
      t = clamp(t - (along(x1, x2, t) - x) / d)
    }
    return along(y1, y2, t)
  }

  static let sine = LaunchCurve(0.37, 0, 0.63, 1)
  static let inOut = LaunchCurve(0.65, 0, 0.35, 1)
  static let soft = LaunchCurve(0.23, 1, 0.32, 1)
}

/// 질량 1인 스프링.
struct LaunchSpring {
  let stiffness, damping: Double

  /// 맞은 뒤 눌렸다 돌아온다. 가장 깊을 때가 1이다.
  func knock(_ t: Double) -> Double {
    if t <= 0 { return 0 }
    let w = stiffness.squareRoot(), z = damping / (2 * w), d = w * (1 - z * z).squareRoot()
    func swing(_ x: Double) -> Double { exp(-z * w * x) * sin(d * x) }
    return swing(t) / swing(atan2(d, z * w) / d)
  }
}

/// 길의 점 하나. 화면의 너비와 높이에 견준 비율이거나, 앉는 점에서 떨어진 만큼(역시 너비 · 높이의 비율)이다.
enum LaunchStop {
  case at(Double, Double)
  case seat(Double, Double)
}

struct LaunchRoad {
  let from: LaunchStop
  /// 토막마다 [손잡이, 손잡이, 끝].
  let legs: [[LaunchStop]]
  /// 도는 시간과 꼬리의 길이(초).
  let run, tail: Double

  /// 한 번 휘어 내려앉는다.
  static let ga = LaunchRoad(
    from: .at(-0.1, 0.16),
    legs: [
      [.at(0.36, 0.045), .at(0.99, 0.06), .at(0.93, 0.37)],
      [.at(0.9, 0.53), .seat(0.2, -0.22), .seat(0, 0)],
    ],
    run: 0.5, tail: 0.13)
  /// 크게 한 바퀴 돌아 앉는다.
  static let na = LaunchRoad(
    from: .at(1.1, 0.03),
    legs: [
      [.at(0.55, 0), .at(0.03, 0.1), .at(0.07, 0.36)],
      [.at(0.1, 0.53), .at(0.4, 0.66), .at(0.66, 0.58)],
      [.at(0.93, 0.5), .at(0.97, 0.28), .at(0.68, 0.28)],
      [.at(0.4, 0.28), .seat(-0.1, -0.3), .seat(0, 0)],
    ],
    run: 0.52, tail: 0.1)

  /// owner 2026-12-30: 「가」. 길을 바꾸려면 이 줄만 바꾼다.
  static let chosen = ga
}

enum LaunchValue {
  /// 고요한 박자가 끝나는 때. 준비가 더 늦으면 준비된 때에 떠난다.
  static let beat = 0.32
  /// 이보다 늦게 떠나면 기다리던 혜성이 돌던 자리에서 떠난다.
  static let waitsAfter = 0.6
  static let pace = LaunchCurve(0.3, 0.2, 0.7, 0.88)
  /// 틈: 벌어지는 시간 · 끝의 반지름(너비 402일 때) · 굽음 · 머리보다 늦는 만큼.
  static let split = 0.38, wide = 1000.0, bow = 2.3, lag = 0.016
  static let samples = 64
  /// 꼬리가 머리로 빨려 드는 시간 · 머리의 반지름(처음 · 가장 가까울 때 · 앉을 때).
  static let suck = 0.09, ball = [8.0, 13.0, 5.5]
  /// 기다리던 혜성은 이만큼 날아오른 뒤부터 하늘을 가르고, 이만큼에 걸쳐 길로 옮겨 탄다.
  static let leave = 0.09, board = 0.22
  static let bloom = 0.1
  /// 얼굴 그림 속의 방울: 자리와 반지름(그림 한 변의 비율).
  static let knob = [0.822, 0.204, 0.058]
  /// 단추의 눌림: 앉고 이만큼 뒤에, 가장 깊을 때 이만큼 작아진다. 아래 줄은 앉자마자 이만큼(pt) 내려간다.
  static let hit = LaunchSpring(stiffness: 620, damping: 26), hitAt = 0.045, hitDeep = 0.13
  static let dip = LaunchSpring(stiffness: 520, damping: 27), dipDeep = 3.0
  /// 앱의 틀과 목록의 줄이 제자리로 온다.
  static let frame = LaunchSpring(stiffness: 420, damping: 30), frameAt = 0.06, frameRise = 8.0
  static let row = LaunchSpring(stiffness: 520, damping: 34), rowAt = 0.1, rowStep = 0.02, rowRise = 6.0, rowInk = 0.09
  /// 기다림: 도는 길의 가로 · 세로(pt) · 기울기(도) · 한 바퀴(초) · 시작하는 각 · 꼬리(초) · 머리의 반지름.
  static let orbit = [84.0, 27.0, -24.0, 3.6, 2.2], orbitTail = 0.8, orbitBall = [3.2, 6.0]
  /// 기다리는 혜성이 나타나는 때.
  static let shows = 0.5, shown = 0.95
  /// 상태 막대의 글자색이 바뀌는 때(떠난 뒤 · 기다리다 떠난 뒤). 그리는 것은 앱이 아니라 기기라 시킨 뒤에야 바뀐다. 그만큼 먼저 시킨다.
  static let ink = 0.19, inkWaited = 0.27, inkLead = 0.14
  /// 동작 줄이기: 이때부터 이만큼에 걸쳐 하늘이 옅어진다.
  static let calmAt = 0.45, calmFade = 0.24
}

/// 별과 도는 혜성이 흐른 시간. 끊기면 스르르 멎고, 붙으면 스르르 다시 간다.
struct LaunchFlow {
  private struct Turn {
    let at, flow, pace, goal, ease: Double

    func pace(_ u: Double) -> Double { goal + (pace - goal) * exp(-(u - at) / ease) }
    func flow(_ u: Double) -> Double { flow + goal * (u - at) + (pace - goal) * ease * (1 - exp(-(u - at) / ease)) }
  }
  private var turns: [Turn] = []
  private(set) var stopped = false

  mutating func rest(_ on: Bool, at u: Double) {
    guard on != stopped else { return }
    let now = turns.last.map { ($0.flow(u), $0.pace(u)) } ?? (u, 1)
    turns.append(Turn(at: u, flow: now.0, pace: now.1, goal: on ? 0 : 1, ease: on ? 0.16 : 0.2))
    stopped = on
  }

  func callAsFunction(_ u: Double) -> Double { turns.last { $0.at <= u }?.flow(u) ?? u }
}

struct LaunchBall {
  var x, y, r: Double
  var point: CGPoint { CGPoint(x: x, y: y) }
}

/// 길을 화면의 점으로 옮기고 길이를 재어 둔다.
struct LaunchWay {
  private let points: [(x: Double, y: Double, far: Double)]
  let run, tail: Double

  /// `end` 는 앉는 점이다. 앉을 자리가 없으면 화면 아래 밖이다.
  init(_ road: LaunchRoad, size: CGSize, end: CGPoint) {
    let w = Double(size.width), h = Double(size.height)
    func place(_ stop: LaunchStop) -> (Double, Double) {
      switch stop {
      case let .at(x, y): return (x * w, y * h)
      case let .seat(x, y): return (Double(end.x) + x * w, Double(end.y) + y * h)
      }
    }
    var points: [(x: Double, y: Double, far: Double)] = [], a = place(road.from), far = 0.0
    for (j, leg) in road.legs.enumerated() {
      let (b, c, d) = (place(leg[0]), place(leg[1]), place(leg[2]))
      for i in (j == 0 ? 0 : 1)...200 {
        let t = Double(i) / 200, m = 1 - t
        let (p, q, r, s) = (m * m * m, 3 * m * m * t, 3 * m * t * t, t * t * t)
        let x = p * a.0 + q * b.0 + r * c.0 + s * d.0, y = p * a.1 + q * b.1 + r * c.1 + s * d.1
        if let last = points.last { far += hypot(x - last.x, y - last.y) }
        points.append((x, y, far))
      }
      a = d
    }
    (self.points, run, tail) = (points, road.run, road.tail)
  }

  /// 지나온 길이의 비율 `s` 에서의 자리.
  func spot(_ s: Double) -> (x: Double, y: Double) {
    let far = clamp(s) * points[points.count - 1].far
    var low = 0, high = points.count - 1
    while high - low > 1 {
      let middle = (low + high) / 2
      if points[middle].far < far { low = middle } else { high = middle }
    }
    let (a, b) = (points[low], points[high]), p = seg(far, a.far, b.far)
    return (mix(a.x, b.x, p), mix(a.y, b.y, p))
  }
}

/// 한 장의 혜성.
struct LaunchComet {
  var head: LaunchBall
  /// 지나온 자리. 꼬리의 끝에서 머리까지다. 비었으면 꼬리가 없다.
  var trail: [LaunchBall] = []
  /// 꼬리가 굵은 만큼. 앉은 머리가 줄어도 꼬리는 그대로 가늘어진다.
  var girth = 0.0
  var core = 0.0, halo = 0.0, tail = 0.0, ring = 0.0

  /// 꼬리의 둘레. 끝은 뾰족하고 머리에서 방울을 감싼다.
  func outline() -> [CGPoint] {
    let n = trail.count - 1
    guard n > 0 else { return [] }
    var up: [CGPoint] = [], down: [CGPoint] = []
    for (i, m) in trail.enumerated() {
      let a = trail[max(0, i - 1)], b = trail[min(n, i + 1)], long = hypot(b.x - a.x, b.y - a.y), g = Double(i) / Double(n)
      let wide = girth * 1.3 * pow(g, 0.7) * (1 - 0.3 * pow(g, 5)), over = long == 0 ? 1 : long
      let x = -(b.y - a.y) / over * wide, y = (b.x - a.x) / over * wide
      up.append(CGPoint(x: m.x + x, y: m.y + y))
      down.append(CGPoint(x: m.x - x, y: m.y - y))
    }
    return up + down.reversed()
  }
}

/// 기다리는 동안. 먼 혜성 하나가 기운 길을 천천히 돈다. 앞을 지날 때 크다.
struct LaunchWait {
  let size: CGSize
  var flow = LaunchFlow()

  func place(_ u: Double) -> LaunchBall {
    let V = LaunchValue.orbit, g = 2 * Double.pi * (flow(u) / V[3]) + V[4], tilt = V[2] * Double.pi / 180
    let x = V[0] * cos(g), y = V[1] * sin(g)
    return LaunchBall(
      x: size.width / 2 + x * cos(tilt) - y * sin(tilt), y: size.height / 2 + x * sin(tilt) + y * cos(tilt),
      r: mix(LaunchValue.orbitBall[0], LaunchValue.orbitBall[1], 0.5 + 0.5 * sin(g)))
  }

  static func seen(_ u: Double) -> Double { LaunchCurve.sine(seg(u, LaunchValue.shows, LaunchValue.shown)) }

  func comet(_ u: Double) -> LaunchComet {
    var comet = LaunchComet(head: place(u))
    guard u > LaunchValue.shows else { return comet }
    let n = 44, seen = Self.seen(u)
    comet.girth = comet.head.r
    comet.trail = (0...n).map { place(u - LaunchValue.orbitTail * (1 - Double($0) / Double(n))) }
    (comet.core, comet.halo, comet.tail, comet.ring) = (seen, seen, seen, 0.15 * seen)
    return comet
  }
}

/// 떠난 뒤.
struct LaunchFlight {
  let size: CGSize
  /// 코메토 단추의 가운데와 얼굴의 한 변. 없으면 화면 아래로 지나간다.
  let seat: CGPoint?
  let side: Double
  let departs: Double
  let waited: Bool
  private let wait: LaunchWait
  private let way: LaunchWay
  /// 하늘을 가르는 자리들.
  private let cuts: [(t: Double, ball: LaunchBall)]

  init(size: CGSize, seat: CGPoint?, side: Double, departs: Double, wait: LaunchWait, road: LaunchRoad = .chosen) {
    let knob = LaunchValue.knob, waited = departs > LaunchValue.waitsAfter
    let end = seat.map { CGPoint(x: $0.x + (knob[0] - 0.5) * side, y: $0.y + (knob[1] - 0.5) * side) } ?? CGPoint(x: size.width / 2, y: size.height + 90)
    let way = LaunchWay(road, size: size, end: end), from = waited ? LaunchValue.leave : 0, n = LaunchValue.samples
    (self.size, self.seat, self.side, self.departs, self.waited, self.wait, self.way) = (size, seat, side, departs, waited, wait, way)
    cuts = (0..<n).map {
      let t = mix(from, way.run, Double($0) / Double(n - 1))
      return (t, Self.place(t, way: way, wait: wait, departs: departs, waited: waited, sits: seat != nil))
    }
  }

  /// 앉는 때(떠난 뒤의 초). 앉을 자리가 없으면 화면 밖에 닿는 때다.
  var lands: Double { way.run }
  /// 혜성이 다 사라지는 때.
  var ends: Double { way.run + (seat == nil ? LaunchValue.suck : LaunchValue.bloom + 0.05) + 0.02 }

  private static func place(_ t: Double, way: LaunchWay, wait: LaunchWait, departs: Double, waited: Bool, sits: Bool) -> LaunchBall {
    let ball = LaunchValue.ball
    if t <= 0 {
      if waited { return wait.place(departs + t) }
      let start = way.spot(0)
      return LaunchBall(x: start.x, y: start.y, r: ball[0])
    }
    let p = t / way.run, spot = way.spot(LaunchValue.pace(p))
    let near = p < 0.45 ? mix(ball[0], ball[1], LaunchCurve.sine(seg(p, 0, 0.45))) : sits ? mix(ball[1], ball[2], pow(seg(p, 0.5, 1), 2)) : ball[1]
    guard waited, t < LaunchValue.board else { return LaunchBall(x: spot.x, y: spot.y, r: near) }
    let old = wait.place(departs + t), q = LaunchCurve.inOut(t / LaunchValue.board)
    return LaunchBall(x: mix(old.x, spot.x, q), y: mix(old.y, spot.y, q), r: mix(old.r, near, q))
  }

  func comet(_ e: Double) -> LaunchComet {
    let place = { Self.place($0, way: way, wait: wait, departs: departs, waited: waited, sits: seat != nil) }
    let at = place(min(e, way.run)), land = e - way.run, seen = waited ? LaunchWait.seen(departs + e) : 1
    var comet = LaunchComet(head: at)
    if land < LaunchValue.suck {
      let hold = way.tail * (1 - LaunchCurve.sine(seg(land, 0, LaunchValue.suck)))
      // 떠난 직후에는 기다리던 긴 꼬리가 길의 꼬리만큼 줄어든다.
      let long = waited && land <= 0 ? mix(LaunchValue.orbitTail, way.tail, LaunchCurve.soft(seg(e, 0, LaunchValue.leave))) : hold
      let n = 44, from = min(e, way.run)
      comet.girth = at.r
      comet.trail = (0...n).map { place(from - long * (1 - Double($0) / Double(n))) }
      comet.tail = long > 0.004 ? seen : 0
    }
    let ink = 1 - seg(land, LaunchValue.bloom, LaunchValue.bloom + 0.05)
    (comet.core, comet.halo) = (ink * seen, ink * seen * (1 - seg(land, 0, 0.06)))
    comet.ring = waited ? 0.15 * seen * (1 - seg(e, 0, 0.12)) : 0
    // 앉은 뒤에는 얼굴 그림 속의 방울과 같은 크기로 줄어 겹친다.
    if land > 0, seat != nil { comet.head.r = mix(LaunchValue.ball[2], LaunchValue.knob[2] * side, LaunchCurve.soft(seg(land, 0, LaunchValue.bloom))) }
    return comet
  }

  /// 갈라진 자리의 원들. 앞의 원에 잠긴 것은 뺀다.
  func holes(_ e: Double) -> [LaunchBall] {
    let big = LaunchValue.wide * max(size.width / 402, size.height / 874)
    var holes: [LaunchBall] = []
    for cut in cuts {
      let x = seg(e - LaunchValue.lag - cut.t, 0, LaunchValue.split), r = big * (0.18 * x + 0.82 * pow(x, LaunchValue.bow))
      if r <= 0 { break }
      if let last = holes.last, hypot(cut.ball.x - last.x, cut.ball.y - last.y) + r <= last.r + 0.05 { continue }
      holes.append(LaunchBall(x: cut.ball.x, y: cut.ball.y, r: r))
    }
    return holes
  }

  /// 하늘이 다 걷혔나: 원 하나가 화면을 다 덮는다.
  func clear(_ e: Double, _ holes: [LaunchBall]) -> Bool {
    e > way.run || holes.contains { hole in
      [(0, 0), (size.width, 0), (0, size.height), (size.width, size.height)].allSatisfy { hypot(Double($0.0) - hole.x, Double($0.1) - hole.y) < hole.r }
    }
  }

  /// 단추의 크기와 아래 줄이 내려간 만큼(pt). 앉은 뒤에는 혜성도 함께 움직인다.
  func press(_ e: Double) -> (scale: Double, dip: Double) {
    seat == nil ? (1, 0) : (Self.scale(e - lands), LaunchValue.dipDeep * LaunchValue.dip.knock(e - lands))
  }
  static func scale(_ land: Double) -> Double { 1 - LaunchValue.hitDeep * LaunchValue.hit.knock(land - LaunchValue.hitAt) }
}

/// 별 하나가 가운데에서 밀려난 배수. `depth` 는 1이 가장 가깝다. `d` 는 첫 장 뒤의 초다.
func launchDrift(depth: Double, d: Double, flow: Double, blow: Double) -> Double {
  depth * (0.05 * (1 - exp(-max(0, d) / 0.35)) + 0.004 * max(0, flow) + 0.34 * blow)
}
/// 떠난 혜성이 별을 밀어내는 만큼.
func launchBlow(_ e: Double) -> Double { 0.35 * seg(e, 0, 0.35) }

/// 원들과, 이웃한 두 원을 접선으로 이은 네모를 하나로 합친 둘레. 안쪽의 선이 남지 않는다.
func launchGap(_ holes: [LaunchBall]) -> CGPath {
  let path = CGMutablePath()
  for (i, hole) in holes.enumerated() {
    path.addEllipse(in: CGRect(x: hole.x - hole.r, y: hole.y - hole.r, width: 2 * hole.r, height: 2 * hole.r))
    guard i + 1 < holes.count else { continue }
    let next = holes[i + 1], x = next.x - hole.x, y = next.y - hole.y, long = hypot(x, y), k = (hole.r - next.r) / long
    if long < 0.5 || abs(k) >= 1 { continue }
    let a = atan2(y, x), w = acos(k)
    // 원과 같은 방향으로 감는다. 거꾸로 감으면 겹친 곳에 구멍이 난다.
    path.addLines(between: [(hole, a - w), (next, a - w), (next, a + w), (hole, a + w)].map { CGPoint(x: $0.x + $0.r * cos($1), y: $0.y + $0.r * sin($1)) })
    path.closeSubpath()
  }
  return holes.count > 1 ? path.normalized(using: .winding) : path
}
