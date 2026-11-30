import BackgroundTasks
import SwiftUI
import TravelPlannerKit
import UserNotifications

/// Notifications about what others did in one's trips: a new offer, a vote, a comment, the decision.
/// iOS wakes the app now and then in the background (when is up to iOS: often after a quarter of an hour,
/// sometimes only after some hours); the app then reads each trip's history since the last look and tells what is new.
/// Nothing is sent from the server for this, so it works without any setup there.
@MainActor
enum Notifier {
    static let refreshID = "com.von-bleichert.travelplanner.neuigkeiten"
    static let enabledKey = "notify.enabled"

    static func key(_ category: ActivityCategory) -> String { "notify.\(category.rawValue)" }

    /// The kinds switched on. New and changed offers, votes, comments and the decision are on unless switched off;
    /// the rest only when switched on.
    static var categories: Set<ActivityCategory> {
        Set(ActivityCategory.allCases.filter { kind in
            UserDefaults.standard.object(forKey: key(kind)) as? Bool ?? [.offers, .votes, .comments, .decision].contains(kind)
        })
    }

    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    /// Asks once for permission to show notifications. False when the person declined, now or before.
    static func requestPermission() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    /// Asks iOS to wake the app again later. Called whenever the app goes to the background.
    static func schedule() {
        guard enabled else { return }
        let request = BGAppRefreshTaskRequest(identifier: refreshID)
        request.earliestBeginDate = .now.addingTimeInterval(15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// While the app is open, everything is in view: what happened up to now needs no notification later.
    static func caughtUp() {
        UserDefaults.standard.set(Date.now.timeIntervalSince1970, forKey: "notify.lastOpen")
    }

    /// Reads every trip's history and shows what others did since the last look. At most three notifications per
    /// trip; more news become one notification that counts them.
    static func check(_ model: AppModel) async {
        guard enabled, let backend = model.backend, !model.isDemo else { return }
        let me = try? await backend.me()
        let lastOpen = Date(timeIntervalSince1970: UserDefaults.standard.double(forKey: "notify.lastOpen"))
        let kinds = categories
        for trip in ((try? await backend.trips()) ?? []) where trip.status != .archived && !trip.isWatchlist {
            let seenKey = "notify.seen.\(trip.id)"
            guard let events = try? await backend.activity(tripId: trip.id) else { continue }
            let newest = events.compactMap(\.createdAt).max() ?? .now
            // A trip seen for the first time starts from now, so nobody gets its whole past at once.
            guard let seenAt = UserDefaults.standard.object(forKey: seenKey) as? Double else {
                UserDefaults.standard.set(newest.timeIntervalSince1970, forKey: seenKey)
                continue
            }
            let since = max(Date(timeIntervalSince1970: seenAt), lastOpen)
            let news = ActivityNews.fresh(events, after: since, userId: me?.id, userName: me?.name, categories: kinds)
            UserDefaults.standard.set(max(newest, since).timeIntervalSince1970, forKey: seenKey)
            guard !news.isEmpty else { continue }
            let offers = news.contains { $0.candidateId != nil } ? ((try? await backend.candidates(tripId: trip.id)) ?? []) : []
            func text(_ event: ActivityEvent) -> String {
                let title = event.candidateId.flatMap { id in offers.first { $0.id == id }?.listing.title }
                return "\(event.userName ?? "Jemand") \(event.sentence(offer: title))"
            }
            if news.count <= 3 {
                for event in news { await post(id: "\(trip.id)-\(event.id)", title: trip.title, body: text(event), tripID: trip.id) }
            } else {
                let last = news.suffix(2).map(text).joined(separator: "\n")
                await post(id: "\(trip.id)-\(news.last?.id ?? "news")", title: trip.title,
                           body: "\(news.count) Neuigkeiten, zuletzt:\n\(last)", tripID: trip.id)
            }
        }
    }

    private static func post(id: String, title: String, body: String, tripID: String) async {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = tripID
        content.userInfo = ["tripId": tripID]
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }
}
