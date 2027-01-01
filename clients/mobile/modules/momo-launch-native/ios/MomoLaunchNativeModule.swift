import ExpoModulesCore

struct LaunchSeat: Record {
  @Field var x: Double = 0
  @Field var y: Double = 0
}

struct LaunchWords: Record {
  @Field var title: String = ""
  @Field var detail: String?
  @Field var action: String?
  @Field var fill: UIColor = .white
  @Field var ink: UIColor = .black
}

public class MomoLaunchNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MomoLaunchNative")
    Events("turn")

    OnStartObserving { [weak self] in
      MomoLaunch.tell = { what in self?.sendEvent("turn", ["what": what]) }
    }
    OnStopObserving {
      MomoLaunch.tell = nil
    }

    // 켤 때의 하늘이 지금 덮고 있나. 앱의 묶음만 새로 읽은 때에는 이미 걷혀 있다.
    Function("standing") { MomoLaunch.standing }
    // 준비됐다. 앉을 자리(창 좌표)가 없으면 그냥 지나간다.
    Function("open") { (seat: LaunchSeat?) in
      MomoLaunch.with { $0.open(seat: seat.map { CGPoint(x: $0.x, y: $0.y) }) }
    }
    // 하늘이 걷힌 뒤의 상태 막대 글자가 어두운가, 앉을 때 울려도 되나.
    Function("prepare") { (dark: Bool, taps: Bool) in MomoLaunch.with { $0.after = (dark ? .darkContent : .lightContent, taps) } }
    // 연결이 끊겨 멈춰 있나.
    Function("rest") { (on: Bool) in MomoLaunch.with { $0.rest(on) } }
    Function("say") { (words: LaunchWords?) in
      let next = words.map { MomoLaunchView.Words(title: $0.title, detail: $0.detail, action: $0.action, fill: $0.fill, ink: $0.ink) }
      MomoLaunch.with { $0.say(next) }
    }
    // 켤 때의 장면이 없는 시험용 화면이 곧바로 걷는다.
    Function("dismiss") { MomoLaunch.with { $0.finish() } }
  }
}
