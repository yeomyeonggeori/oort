import ExpoModulesCore

public class MomoEdgeFadeNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MomoEdgeFadeNative")

    View(MomoEdgeFadeView.self) {
      Prop("topFade") { (view: MomoEdgeFadeView, length: Double) in
        view.topFade = CGFloat(length)
      }
      Prop("bottomFade") { (view: MomoEdgeFadeView, length: Double) in
        view.bottomFade = CGFloat(length)
      }
      Prop("holeX") { (view: MomoEdgeFadeView, value: Double) in
        view.holeX = CGFloat(value)
      }
      Prop("holeY") { (view: MomoEdgeFadeView, value: Double) in
        view.holeY = CGFloat(value)
      }
      Prop("holeRadius") { (view: MomoEdgeFadeView, value: Double) in
        view.holeRadius = CGFloat(value)
      }
    }
  }
}
