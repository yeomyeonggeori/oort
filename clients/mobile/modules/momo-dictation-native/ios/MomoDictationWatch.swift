import AVFAudio
import UIKit

/**
 * What ends a go without the person asking (#8098, ADR-0232 D2): the app goes to the back or the phone is locked, a call or
 * another app takes the sound, a headset is pulled or plugged in.
 *
 * The app being inactive is not one of them: the permission question itself makes it inactive.
 */
final class MomoDictationWatch {
  private var observers: [NSObjectProtocol] = []
  private let queue: DispatchQueue

  /** `halt` is called on `queue`, the session's: what is looked at there is not in the middle of being opened. */
  init(queue: DispatchQueue, halt: @escaping (MomoDictationEnd) -> Void) {
    self.queue = queue
    on(UIApplication.didEnterBackgroundNotification) { _ in halt(.left) }
    on(AVAudioSession.interruptionNotification) { note in
      let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      if type == AVAudioSession.InterruptionType.began.rawValue { halt(.interrupted) }
    }
    on(AVAudioSession.routeChangeNotification) { note in
      // Opening the microphone changes the route too, with another reason.
      let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
      if reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue { halt(.interrupted) }
    }
    on(AVAudioSession.mediaServicesWereResetNotification) { _ in halt(.interrupted) }
    on(.AVAudioEngineConfigurationChange) { note in
      // The input became another one (a headset was plugged in) and the engine stopped by itself: nothing is heard any more.
      if (note.object as? AVAudioEngine)?.isRunning == false { halt(.interrupted) }
    }
  }

  deinit {
    observers.forEach(NotificationCenter.default.removeObserver)
  }

  private func on(_ name: Notification.Name, _ act: @escaping (Notification) -> Void) {
    observers.append(
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [queue] note in
        queue.async { act(note) }
      })
  }
}
