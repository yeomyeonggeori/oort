import AppKit
import ObjectiveC
import WebKit

let probeName = NSPasteboard.Name("momo.paste-engine-test")
let textMarker = "PASTE-TEXT"

struct Scenario {
  let name: String
  let fill: (NSPasteboard, String) -> Void
}

func imageBytes() -> (png: Data, tiff: Data) {
  let image = NSImage(size: NSSize(width: 40, height: 30))
  image.lockFocus()
  NSColor.systemTeal.setFill()
  NSRect(x: 0, y: 0, width: 40, height: 30).fill()
  image.unlockFocus()
  let tiff = image.tiffRepresentation!
  let png = NSBitmapImageRep(data: tiff)!.representation(using: .png, properties: [:])!
  return (png, tiff)
}

func scenarios() -> [Scenario] {
  let bytes = imageBytes()
  return [
    Scenario(name: "text-only") { board, _ in
      board.setString(textMarker, forType: .string)
    },
    Scenario(name: "system-screenshot-shape") { board, _ in
      board.setData(bytes.png, forType: .png)
    },
    Scenario(name: "png-and-tiff") { board, _ in
      board.declareTypes([.png, .tiff], owner: nil)
      board.setData(bytes.png, forType: .png)
      board.setData(bytes.tiff, forType: .tiff)
    },
    Scenario(name: "png-only") { board, _ in
      board.setData(bytes.png, forType: .png)
    },
    Scenario(name: "tiff-only") { board, _ in
      board.setData(bytes.tiff, forType: .tiff)
    },
    Scenario(name: "capture-app-image-and-file-url") { board, directory in
      let path = directory + "/capture.png"
      try! bytes.png.write(to: URL(fileURLWithPath: path))
      board.declareTypes([.png, .fileURL], owner: nil)
      board.setData(bytes.png, forType: .png)
      board.setString(URL(fileURLWithPath: path).absoluteString, forType: .fileURL)
    },
    Scenario(name: "image-and-html") { board, _ in
      board.declareTypes([.png, .html], owner: nil)
      board.setData(bytes.png, forType: .png)
      board.setString("<img src=\"https://example.invalid/image.png\">", forType: .html)
    },
    Scenario(name: "image-html-and-url") { board, _ in
      board.declareTypes([.tiff, .html, .URL], owner: nil)
      board.setData(bytes.tiff, forType: .tiff)
      board.setString("<img src=\"https://example.invalid/image.png\">", forType: .html)
      board.setString("https://example.invalid/image.png", forType: .URL)
    },
    Scenario(name: "finder-file-copy") { board, directory in
      let path = directory + "/finder.png"
      try! bytes.png.write(to: URL(fileURLWithPath: path))
      board.writeObjects([URL(fileURLWithPath: path) as NSURL])
      let item = board.pasteboardItems!.first!
      item.setString("finder.png", forType: .string)
      item.setData(NSWorkspace.shared.icon(forFile: path).tiffRepresentation!, forType: .tiff)
    },
    Scenario(name: "spreadsheet-text-html-and-image") { board, _ in
      board.declareTypes([.string, .html, .png], owner: nil)
      board.setString(textMarker + "\tname\n1\tdone", forType: .string)
      board.setString("<table><tr><td>name</td></tr></table>", forType: .html)
      board.setData(bytes.png, forType: .png)
    },
    Scenario(name: "document-text-and-image") { board, _ in
      board.declareTypes([.string, .png], owner: nil)
      board.setString(textMarker, forType: .string)
      board.setData(bytes.png, forType: .png)
    },
    Scenario(name: "two-files") { board, directory in
      let first = directory + "/first.png"
      let second = directory + "/second.png"
      try! bytes.png.write(to: URL(fileURLWithPath: first))
      try! bytes.png.write(to: URL(fileURLWithPath: second))
      board.writeObjects([
        URL(fileURLWithPath: first) as NSURL,
        URL(fileURLWithPath: second) as NSURL,
      ])
    },
  ]
}

func json(_ value: Any) -> String {
  let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed])
  return String(data: data, encoding: .utf8)!
}

let command = CommandLine.arguments[1]
let directory = CommandLine.arguments[2]
let fixtures = scenarios()

if command == "count" {
  print(NSPasteboard.general.changeCount)
  exit(0)
}

if command == "list" {
  print(json(fixtures.map(\.name)))
  exit(0)
}

if command == "set" {
  let index = Int(CommandLine.arguments[3])!
  let board = NSPasteboard(name: probeName)
  board.clearContents()
  fixtures[index].fill(board, directory)
  print(fixtures[index].name)
  exit(0)
}

extension NSPasteboard {
  @objc class func probeGeneral() -> NSPasteboard {
    NSPasteboard.probeNamed(probeName)
  }

  @objc class func probeNamed(_ name: NSPasteboard.Name) -> NSPasteboard {
    if name == .general || name.rawValue == "Apple CFPasteboard general" {
      return NSPasteboard.probeNamed(probeName)
    }
    return NSPasteboard.probeNamed(name)
  }
}

func redirectGeneralPasteboard() {
  let meta: AnyClass = object_getClass(NSPasteboard.self)!
  method_exchangeImplementations(
    class_getInstanceMethod(meta, #selector(getter: NSPasteboard.general))!,
    class_getInstanceMethod(meta, #selector(NSPasteboard.probeGeneral))!
  )
  method_exchangeImplementations(
    class_getInstanceMethod(meta, NSSelectorFromString("pasteboardWithName:"))!,
    class_getInstanceMethod(meta, #selector(NSPasteboard.probeNamed(_:)))!
  )
}

final class Handler: NSObject, WKScriptMessageHandler, WKURLSchemeHandler {
  var receive: (([String: Any]) -> Void)?

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    receive?(message.body as? [String: Any] ?? [:])
  }

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    let data = try! Data(contentsOf: URL(fileURLWithPath: directory + "/index.html"))
    task.didReceive(URLResponse(
      url: task.request.url!,
      mimeType: "text/html",
      expectedContentLength: data.count,
      textEncodingName: "utf-8"
    ))
    task.didReceive(data)
    task.didFinish()
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

let realGeneral = NSPasteboard.general
let generalBefore = realGeneral.changeCount
let probeBoard = NSPasteboard(name: probeName)
redirectGeneralPasteboard()

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let handler = Handler()
let configuration = WKWebViewConfiguration()
configuration.userContentController.add(handler, name: "probe")
configuration.setURLSchemeHandler(handler, forURLScheme: "tauri")
let window = NSWindow(
  contentRect: NSRect(x: 40, y: 40, width: 600, height: 300),
  styleMask: [.titled],
  backing: .buffered,
  defer: false
)
let webView = WKWebView(frame: window.contentView!.bounds, configuration: configuration)
window.contentView!.addSubview(webView)
window.orderFrontRegardless()

var runs = fixtures.enumerated().map { (index: $0.offset, enabled: true) }
runs.append((index: 6, enabled: false))
var current = 0
var results: [[String: Any]] = []
var timeout: Timer?

func finish() {
  let output: [String: Any] = [
    "generalBefore": generalBefore,
    "generalAfter": realGeneral.changeCount,
    "results": results,
  ]
  print(json(output))
  exit(0)
}

func runNext() {
  guard current < runs.count else {
    finish()
    return
  }
  let run = runs[current]
  current += 1
  let fixture = fixtures[run.index]
  probeBoard.clearContents()
  fixture.fill(probeBoard, directory)
  let preparedName = run.enabled ? fixture.name : fixture.name + "-offline"
  let nameJSON = json(preparedName)
  webView.evaluateJavaScript(
    "window.__pasteHarness.prepare(\(nameJSON), \(run.enabled ? "true" : "false"))"
  ) { value, error in
    guard error == nil, value as? Bool == true else {
      results.append(["scenario": preparedName, "error": "focus"])
      runNext()
      return
    }
    window.makeFirstResponder(webView)
    let sent = NSApp.sendAction(#selector(NSText.paste(_:)), to: webView, from: nil)
    timeout = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { _ in
      results.append(["scenario": preparedName, "error": "timeout", "sent": sent])
      runNext()
    }
    handler.receive = { result in
      guard result["scenario"] as? String == preparedName else { return }
      timeout?.invalidate()
      results.append(result)
      handler.receive = nil
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { runNext() }
    }
  }
}

final class Navigation: NSObject, WKNavigationDelegate {
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { runNext() }
  }
}

let navigation = Navigation()
webView.navigationDelegate = navigation
webView.load(URLRequest(url: URL(string: "tauri://localhost/index.html")!))
DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
  results.append(["scenario": "all", "error": "global-timeout"])
  finish()
}
app.run()
