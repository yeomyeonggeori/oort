import Foundation

// Pure-Swift check for MomoFilePreviewLogic.swift (#6675).
// Verifies local file:// URI allowlist, missing-file rejection, title fallback,
// and single-flight presentation gate idempotency.

private var failures = 0
private var checks = 0

private func expect(_ condition: Bool, _ message: String) {
  checks += 1
  if !condition {
    fputs("FAIL: \(message)\n", stderr)
    failures += 1
  }
}

// 1. Non-file schemes are rejected (negative security control).
for bad in [
  "",
  "   ",
  "https://example.com/report.pdf",
  "http://127.0.0.1/file.pdf",
  "javascript:alert(1)",
  "tel:01012345678",
  "oort://join?code=abc",
  "/tmp/no-scheme.pdf",
] {
  expect(
    resolveLocalFileURL(bad, fileExists: { _ in true }) == .invalidScheme,
    "must reject non-file URI: \(bad)"
  )
}

// 2. Missing local file is reported distinctly from invalid scheme.
expect(
  resolveLocalFileURL("file:///tmp/missing.pdf", fileExists: { _ in false }) == .missingFile,
  "missing file must return .missingFile"
)

// 3. Valid local file URI (including percent-encoded Korean filename) resolves.
let encoded = "file:///var/cache/oort-attachments/att-1-%EB%B0%B0%ED%8F%AC-%EA%B2%B0%EA%B3%BC.pdf"
var seenPath: String?
let resolved = resolveLocalFileURL(encoded, fileExists: { path in
  seenPath = path
  return true
})
switch resolved {
case .valid(let url):
  expect(url.isFileURL, "resolved URL must be fileURL")
  expect(seenPath == "/var/cache/oort-attachments/att-1-배포-결과.pdf", "decoded path mismatch: \(seenPath ?? "nil")")
default:
  expect(false, "expected .valid for percent-encoded Korean file URI")
}

// 4. Title normalization falls back to filename only when title is blank.
let fallbackURL = URL(fileURLWithPath: "/tmp/att-1-report.pdf")
expect(normalizedPreviewTitle("배포-결과.pdf", fallbackURL: fallbackURL) == "배포-결과.pdf", "keeps human title")
expect(normalizedPreviewTitle("   ", fallbackURL: fallbackURL) == "att-1-report.pdf", "falls back on blank title")
expect(normalizedPreviewTitle(nil, fallbackURL: fallbackURL) == "att-1-report.pdf", "falls back on nil title")

// 5. Single-flight gate prevents overlapping presentations and resolves once.
let gate = MomoFilePreviewGate()
expect(!gate.isBusy, "gate starts idle")
let token1 = gate.acquire()
expect(token1 != nil, "first acquire succeeds")
expect(gate.isBusy, "gate busy after acquire")
expect(gate.acquire() == nil, "second overlapping acquire is rejected")
expect(gate.release(9999) == false, "wrong token cannot release gate")
expect(gate.isBusy, "gate remains busy after wrong token")
expect(gate.release(token1!) == true, "first release returns true")
expect(gate.release(token1!) == false, "second duplicate release returns false")
expect(!gate.isBusy, "gate returns idle")
let token2 = gate.acquire()
expect(token2 != nil && token2 != token1, "can re-acquire with fresh token")
expect(gate.release(token2!) == true, "second token releases cleanly")

if failures > 0 {
  fputs("momo-file-preview-native check failed (\(failures)/\(checks))\n", stderr)
  exit(1)
}
print("momo-file-preview-native check passed (\(checks) checks)")
