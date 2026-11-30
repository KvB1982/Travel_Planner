import SwiftUI
import TravelPlannerKit

/// Who did what and when in one trip, newest first, by day. Lines about an offer name it and lead to it.
struct ActivityView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let tripID: String
    let title: String
    /// The trip's offers, to name the offer a line is about.
    let candidates: [CandidateSummary]
    /// Opens an offer of the trip.
    var open: (String) -> Void = { _ in }

    @State private var events: [ActivityEvent] = []
    @State private var filter: ActivityCategory?
    @State private var loaded = false
    @State private var error: String?

    private static let german = Locale(identifier: "de_DE")

    private var shown: [ActivityEvent] {
        guard let filter else { return events }
        return events.filter { $0.category == filter }
    }

    /// The events by day, newest day first.
    private var days: [(day: Date, events: [ActivityEvent])] {
        let calendar = Calendar.current
        let grouped = Dictionary(grouping: shown) { calendar.startOfDay(for: $0.createdAt ?? .distantPast) }
        return grouped.keys.sorted(by: >).map { ($0, grouped[$0] ?? []) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            chip("Alles", nil)
                            ForEach(ActivityCategory.allCases.filter { kind in events.contains { $0.category == kind } }) { chip($0.shortLabel, $0) }
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                    .listRowBackground(Color.clear)
                }
                if let error {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
                }
                ForEach(days, id: \.day) { day in
                    Section {
                        ForEach(day.events) { line($0) }
                    } header: {
                        Text(heading(day.day))
                    }
                }
            }
            .overlay {
                if loaded && shown.isEmpty && error == nil {
                    ContentUnavailableView(filter == nil ? "Noch nichts passiert" : "Nichts in „\(filter?.shortLabel ?? "")“",
                                           systemImage: "clock.arrow.circlepath")
                } else if !loaded {
                    ProgressView()
                }
            }
            .navigationTitle("Verlauf")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Fertig") { dismiss() } } }
            .refreshable { await load() }
            .task(id: model.revision) { await load() }
        }
    }

    private func chip(_ text: String, _ kind: ActivityCategory?) -> some View {
        let active = filter == kind
        return Button { withAnimation { filter = kind } } label: {
            Text(text).font(.subheadline.weight(active ? .semibold : .regular))
                .padding(.horizontal, 11).padding(.vertical, 6)
                .foregroundStyle(active ? Color.accentColor : Color.primary)
                .background(active ? Color.accentColor.opacity(0.16) : Color(.secondarySystemFill), in: Capsule())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private func line(_ event: ActivityEvent) -> some View {
        let offer = event.candidateId.flatMap { id in candidates.first { $0.id == id } }
        let mine = event.isBy(userId: model.user?.id, name: model.user?.name)
        let row = HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: event.symbol).foregroundStyle(.tint).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                let sentence = event.sentence(offer: offer?.listing.title)
                // Every sentence starts with "hat"; for oneself it reads "Du hast".
                Text(mine ? "Du " + (sentence.hasPrefix("hat ") ? "hast " + sentence.dropFirst(4) : sentence) : "\(event.userName ?? "Jemand") \(sentence)")
                    .foregroundStyle(.primary)
                if let at = event.createdAt {
                    Text(at.formatted(.dateTime.hour().minute().locale(Self.german))).font(.footnote).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            if offer != nil { Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary) }
        }
        if let offer {
            Button {
                dismiss()
                open(offer.id)
            } label: { row.contentShape(Rectangle()) }
            .buttonStyle(.plain)
        } else {
            row
        }
    }

    private func heading(_ day: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(day) { return "Heute" }
        if calendar.isDateInYesterday(day) { return "Gestern" }
        return day.formatted(.dateTime.weekday(.wide).day().month(.wide).locale(Self.german))
    }

    private func load() async {
        guard let backend = model.backend else { return }
        do {
            events = try await backend.activity(tripId: tripID)
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = model.message(for: error)
        }
        loaded = true
    }
}
