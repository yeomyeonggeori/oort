import Speech

/** Why listening did not start. The raw value is the error code JS sees. */
enum MomoDictationRefusal: String, Error {
  /** This phone cannot recognize this language by itself. */
  case unsupported
  case denied
  /** The microphone cannot be had now: a call is on, or there is none. */
  case microphone
}

// =============================================================================
// Apple's recognizer (#8098, ADR-0232 D1: no sound leaves the phone).
//
// `requiresOnDeviceRecognition` is only honoured when `supportsOnDeviceRecognition` is true (SFSpeechRecognitionRequest.h).
// So the recognizer that will listen is asked first, and a no means that nothing is opened.
// __tests__/projectShape.test.ts holds both.
//
// Sound goes from the microphone's buffers straight to the recognizer. No file is written.
// =============================================================================

final class MomoDictationSpeechEar: MomoDictationEar {
  private let queue: DispatchQueue
  private let microphone = MomoDictationMicrophone()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?

  var level: Double { microphone.level }

  init(queue: DispatchQueue) {
    self.queue = queue
  }

  /** The recognizer for this language, if this phone can do it by itself. Asked anew every time: the person can add a language. */
  static func onDevice(_ locale: String) -> SFSpeechRecognizer? {
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: locale)),
      recognizer.supportsOnDeviceRecognition
    else { return nil }
    return recognizer
  }

  func open(locale: String, hear: @escaping (MomoDictationHearing) -> Void) throws {
    guard let recognizer = Self.onDevice(locale) else { throw MomoDictationRefusal.unsupported }
    let callbacks = OperationQueue()
    callbacks.underlyingQueue = queue
    recognizer.queue = callbacks

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    request.taskHint = .dictation

    do {
      try microphone.open { request.append($0) }
    } catch {
      microphone.close()
      throw MomoDictationRefusal.microphone
    }
    self.recognizer = recognizer
    self.request = request
    task = recognizer.recognitionTask(with: request) { result, error in
      if let result {
        // The metadata comes with the result that closes an utterance.
        hear(
          .text(
            result.bestTranscription.formattedString,
            closes: result.isFinal || result.speechRecognitionMetadata != nil, last: result.isFinal))
      }
      if error != nil { hear(.failed) }
    }
  }

  func close() {
    microphone.close()
    request?.endAudio()
  }

  func drop() {
    close()
    task?.cancel()
    task = nil
    request = nil
    recognizer = nil
  }
}
