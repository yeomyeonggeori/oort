import ExpoModulesCore
import UIKit

// =============================================================================
// 위아래 끝이 옅어지는 그릇 (#8126 「시키기」 층).
//
// 흐린 홈 위에서 굴러가는 말풍선과 카드의 잘리는 끝을 배경색으로 덮으면 띠의 바깥 가장자리가 그대로 보인다: 뒤는 단색이 아니라 흐려진 홈이거나
// 고른 사진이다. 여기서는 덮지 않고 내용 자체를 옅게 한다(`CAGradientLayer` 를 mask 로). React Native 에는 그라데이션 mask 가 없다.
//
// 길이가 0이면 mask 를 떼어 상자 밖으로 나가는 움직임(입력칸에서 올라오는 내 말)도 자르지 않는다.
// =============================================================================

public final class MomoEdgeFadeView: ExpoView {
  var topFade: CGFloat = 0 {
    didSet { if topFade != oldValue { refresh() } }
  }
  var bottomFade: CGFloat = 0 {
    didSet { if bottomFade != oldValue { refresh() } }
  }
  /// 원 모양 자리만큼 안쪽을 투명하게 파낸다(그룹 대화의 겹친 뒤 얼굴, #8126). 반지름이 0 보다 클 때만 건다.
  var holeX: CGFloat = 0 {
    didSet { if holeX != oldValue { refresh() } }
  }
  var holeY: CGFloat = 0 {
    didSet { if holeY != oldValue { refresh() } }
  }
  var holeRadius: CGFloat = 0 {
    didSet { if holeRadius != oldValue { refresh() } }
  }

  /// 이 뷰 자신의 layer 가 아니라 안쪽 그릇을 옅게 한다. React Native 는 모서리나 그림자를 다시 그릴 때마다 자기 layer 의 mask 를 지운다
  /// (`RCTViewComponentView` `invalidateLayer`).
  private let content = PassingView()
  private let fade = CAGradientLayer()
  private let hole = CAShapeLayer()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    let clear = UIColor.clear.cgColor
    let solid = UIColor.black.cgColor
    fade.colors = [clear, solid, solid, clear]
    hole.fillColor = solid
    hole.fillRule = .evenOdd
    addSubview(content)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    content.frame = bounds
    refresh()
  }

  public override func mountChildComponentView(_ childComponentView: UIView, index: Int) {
    content.insertSubview(childComponentView, at: index)
  }

  public override func unmountChildComponentView(_ childComponentView: UIView, index: Int) {
    childComponentView.removeFromSuperview()
  }

  private func refresh() {
    guard bounds.width > 0, bounds.height > 0 else {
      content.layer.mask = nil
      return
    }
    if holeRadius > 0 {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      hole.frame = content.bounds
      let path = UIBezierPath(rect: content.bounds)
      let cut = CGRect(x: holeX - holeRadius, y: holeY - holeRadius, width: holeRadius * 2, height: holeRadius * 2)
      path.append(UIBezierPath(ovalIn: cut))
      hole.path = path.cgPath
      if content.layer.mask !== hole { content.layer.mask = hole }
      CATransaction.commit()
      return
    }
    let height = bounds.height
    guard topFade > 0 || bottomFade > 0 else {
      content.layer.mask = nil
      return
    }
    // 굴리는 손가락을 따라 길이가 바뀐다. 암묵 애니메이션이 끼면 끝이 뒤늦게 따라온다.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    fade.frame = content.bounds
    fade.locations = [
      0,
      NSNumber(value: Double(min(topFade / height, 0.5))),
      NSNumber(value: Double(max(1 - bottomFade / height, 0.5))),
      1,
    ]
    // 한쪽만 옅어질 때 다른 끝은 그대로 짙다.
    fade.colors = [
      (topFade > 0 ? UIColor.clear : UIColor.black).cgColor,
      UIColor.black.cgColor,
      UIColor.black.cgColor,
      (bottomFade > 0 ? UIColor.clear : UIColor.black).cgColor,
    ]
    if content.layer.mask !== fade { content.layer.mask = fade }
    CATransaction.commit()
  }
}

/// 자기 자신은 눌리지 않는다. 아이가 받지 않은 누름은 뒤로 간다.
private final class PassingView: UIView {
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    let hit = super.hitTest(point, with: event)
    return hit === self ? nil : hit
  }
}
