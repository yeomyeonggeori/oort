import CoreGraphics
import Foundation

// 시안을 돌려 뽑은 값(`launchCases.json`)과 Swift의 셈이 같은지, 갈라진 틈의 둘레에 구멍이 없는지 잰다. `run.sh` 가 짓고 돌린다.

struct Case: Decodable {
  struct Hole: Decodable { let n: Int, first, last: [Double] }
  struct At: Decodable {
    let u: Double, head, ink: [Double], tail: [Double?]?, holes: Hole?, clear: Bool, press, dip, flow: Double
  }
  let road: String, size: [Double], seat: [Double]?, departs: Double, cut: [Double]?, at: [At]
}
struct Cases: Decodable { let chosen: String, cases: [Case] }

let table = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
var failed = 0, checked = 0
func same(_ what: String, _ have: Double, _ want: Double, within: Double) {
  checked += 1
  if abs(have - want) > within { failed += 1; print("FAIL \(what): \(have) != \(want)") }
}

for each in table.cases {
  let size = CGSize(width: each.size[0], height: each.size[1]), road = each.road == "ga" ? LaunchRoad.ga : .na
  var wait = LaunchWait(size: size)
  if let cut = each.cut { wait.flow.rest(true, at: cut[0]); wait.flow.rest(false, at: cut[1]) }
  let flight = LaunchFlight(size: size, seat: each.seat.map { CGPoint(x: $0[0], y: $0[1]) }, side: 36, departs: each.departs, wait: wait, road: road)
  for at in each.at {
    let e = at.u - each.departs, name = "\(each.road) \(Int(size.width)) \(each.departs) u\(at.u)"
    let comet = e > 0 ? flight.comet(e) : wait.comet(at.u), waits = each.departs > LaunchValue.waitsAfter
    if e > 0 || (waits && at.u > LaunchValue.shows) {
      if comet.core > 0 {
        for (i, value) in [comet.head.x, comet.head.y, comet.head.r].enumerated() { same(name + " 머리\(i)", value, at.head[i], within: 0.02) }
      }
      for (i, value) in [comet.core, comet.halo, comet.tail, comet.ring].enumerated() { same(name + " 짙음\(i)", value, at.ink[i], within: 0.003) }
      if let tail = at.tail {
        let line = comet.outline(), n = comet.trail.count
        // 끝 · 가운데 · 반대쪽 가운데
        for (k, i) in [0, 22, 66].enumerated() where i < line.count && n == 45 {
          if let x = tail[2 * k], let y = tail[2 * k + 1] { same(name + " 꼬리\(k)x", line[i].x, x, within: 0.12); same(name + " 꼬리\(k)y", line[i].y, y, within: 0.12) }
        }
      }
    }
    guard e > 0 else { continue }
    let holes = flight.holes(e), clear = flight.clear(e, holes)
    same(name + " 걷힘", clear ? 1 : 0, at.clear ? 1 : 0, within: 0)
    if let want = at.holes, !clear {
      same(name + " 원의 수", Double(holes.count), Double(want.n), within: 0)
      for (have, hole) in [(holes[0], want.first), (holes[holes.count - 1], want.last)] {
        for (i, value) in [have.x, have.y, have.r].enumerated() { same(name + " 원\(i)", value, hole[i], within: 0.16) }
      }
    }
    let press = flight.press(e)
    same(name + " 눌림", press.scale, at.press, within: 0.0002)
    same(name + " 내려감", press.dip, at.dip, within: 0.02)
    same(name + " 흐름", max(0, wait.flow(at.u) - 0.3), at.flow, within: 0.0002)
  }
  // 틈: 어느 원의 안이든 비어 있고, 어느 모양에서도 먼 곳은 하늘이다.
  for step in 1..<60 {
    let e = Double(step) / 60 * flight.lands, holes = flight.holes(e)
    if holes.isEmpty || flight.clear(e, holes) { continue }
    let gap = launchGap(holes), sky = CGMutablePath()
    sky.addRect(CGRect(origin: .zero, size: size).insetBy(dx: -40, dy: -40))
    sky.addPath(gap)
    for x in stride(from: 3.0, to: size.width, by: 9) {
      for y in stride(from: 3.0, to: size.height, by: 9) {
        let near = holes.map { hypot(x - $0.x, y - $0.y) - $0.r }.min()!, covered = sky.contains(CGPoint(x: x, y: y), using: .evenOdd)
        checked += 1
        // 접선으로 이은 네모의 안(원 밖 조금)은 둘 다일 수 있어 원의 안과, 원에서 먼 곳만 본다.
        if near < -0.6 && covered { failed += 1; print("FAIL 틈의 구멍 \(each.road) e\(e) \(x),\(y)") }
        if near > 30 && !covered { failed += 1; print("FAIL 하늘의 구멍 \(each.road) e\(e) \(x),\(y)") }
      }
    }
  }
}
same("고른 길의 도는 시간", LaunchRoad.chosen.run, table.chosen == "ga" ? LaunchRoad.ga.run : LaunchRoad.na.run, within: 0)

// 한 장을 셈하는 데 드는 시간. 견주는 값은 없고 보기만 한다.
let flight = LaunchFlight(size: CGSize(width: 440, height: 956), seat: CGPoint(x: 220, y: 899), side: 36, departs: 0.32, wait: LaunchWait(size: CGSize(width: 440, height: 956)))
var slow = (0.0, 0.0), sum = 0.0
for step in 1..<48 {
  let e = Double(step) / 120, from = DispatchTime.now().uptimeNanoseconds
  _ = launchGap(flight.holes(e))
  _ = flight.comet(e).outline()
  let ms = Double(DispatchTime.now().uptimeNanoseconds - from) / 1e6
  sum += ms
  if ms > slow.0 { slow = (ms, e) }
}
print(String(format: "한 장의 셈: 평균 %.2fms · 가장 긴 장 %.2fms(e %.2f)", sum / 47, slow.0, slow.1))
print("\(checked)곳 가운데 \(failed)곳 어긋남")
exit(failed == 0 ? 0 : 1)
