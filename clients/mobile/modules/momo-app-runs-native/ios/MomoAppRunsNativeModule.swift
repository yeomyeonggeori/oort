import ExpoModulesCore

// =============================================================================
// MomoAppRuns: what JS can ask of the ledger (#8174, ADR-0238 D3 · D5). Lines cross
// as JSON. A server is named by a short key JS made up (src/features/appRuns); its
// address never comes here.
// =============================================================================

private struct Unsent: Encodable {
  let lines: [MomoAppRunLine]
  let pending: MomoAppRunPending?
}

public class MomoAppRunsNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MomoAppRuns")

    // False in a development build. Read when the module is created, which is after `install` has run.
    Constant("counts") { MomoAppRuns.ledger != nil }

    Function("isOn") { MomoAppRuns.ledger?.isOn ?? false }
    Function("setOn") { (on: Bool) in MomoAppRuns.ledger?.setOn(on) }

    Function("openServer") { (slot: String) in MomoAppRuns.ledger?.openServer(slot) }
    Function("closeServer") { MomoAppRuns.ledger?.closeServer() }
    // false: not written, so the server's share is still in the file.
    Function("forgetServer") { (slot: String) -> Bool in MomoAppRuns.ledger?.forgetServer(slot) ?? true }
    Function("dropUnsent") { (slot: String) in MomoAppRuns.ledger?.dropUnsent(slot) }

    // nil: it cannot be read now, or counting is off. Not the same as nothing to send.
    Function("unsent") { (slot: String) -> String? in
      guard let found = MomoAppRuns.ledger?.unsent(slot),
        let data = try? JSONEncoder().encode(Unsent(lines: found.lines, pending: found.pending))
      else { return nil }
      return String(data: data, encoding: .utf8)
    }
    Function("seal") { (slot: String, batch: String, lines: String) -> Bool in
      guard let lines = Self.lines(lines) else { return false }
      return MomoAppRuns.ledger?.seal(slot, batch: batch, lines: lines) ?? false
    }
    Function("keepPending") { (batch: String, lines: String, notBefore: Double?) in
      guard let lines = Self.lines(lines) else { return }
      MomoAppRuns.ledger?.keepPending(batch, lines: lines, notBefore: notBefore)
    }
  }

  private static func lines(_ json: String) -> [MomoAppRunLine]? {
    try? JSONDecoder().decode([MomoAppRunLine].self, from: Data(json.utf8))
  }
}
