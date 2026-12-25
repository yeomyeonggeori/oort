import UIKit

// The three names `MomoPasteInputView.swift` takes from ExpoModulesCore, just enough to compile it verbatim.

public final class AppContext {}

open class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable) public required init?(coder: NSCoder) { fatalError("unavailable") }
}

public final class EventDispatcher {
  public var handler: (([String: Any]) -> Void)?
  public init() {}
  public func callAsFunction(_ payload: [String: Any] = [:]) { handler?(payload) }
}
