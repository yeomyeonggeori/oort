import ExpoModulesCore

/// The one thing JS says to this module: the person is leaving this server (src/storage/answerStore.ts).
public class MomoAnswerStoreNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MomoAnswerStore")
    Function("forget") {
      MomoAnswerStore.installed?.forget()
      MomoPassingFiles.remove(in: FileManager.default.temporaryDirectory)
    }
  }
}
