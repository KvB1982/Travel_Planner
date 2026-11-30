import UIKit

/// Asks iOS for time to finish a reading when the person switches to another app.
/// iOS grants about half a minute: the page being read is finished and sent, then the app is paused.
/// Whatever is left continues when the app comes back to the front.
@MainActor
final class BackgroundTime {
    private var task: UIBackgroundTaskIdentifier = .invalid

    func begin(_ name: String) {
        guard task == .invalid else { return }
        task = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            Task { @MainActor in self?.end() }
        }
    }

    func end() {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}
