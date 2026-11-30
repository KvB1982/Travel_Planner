import Foundation

/// What the organiser may change about the frame of a trip. Region and budget can be cleared, so they are always sent.
public struct TripChanges: Encodable, Hashable, Sendable {
    public var title: String
    public var region: String?
    public var adults: Int
    public var children: Int
    public var pets: Int
    public var budgetTotalCents: Int?
    /// nil switches the flexible window off. Only sent when `sendsFlex` is set, so older callers leave it alone.
    public var flex: FlexWindow?
    public var sendsFlex = false
    /// How many households travel; nil clears it. Only sent when `sendsHouseholds` is set.
    public var households: Int?
    public var sendsHouseholds = false

    public init(title: String, region: String?, adults: Int, children: Int, pets: Int, budgetTotalCents: Int?) {
        self.title = title; self.region = region; self.adults = adults; self.children = children; self.pets = pets
        self.budgetTotalCents = budgetTotalCents
    }

    public init(_ trip: Trip) {
        self.init(title: trip.title, region: trip.region, adults: trip.adults, children: trip.children, pets: trip.pets, budgetTotalCents: trip.budgetTotalCents)
        flex = trip.flexWindow
    }

    enum CodingKeys: String, CodingKey { case title, region, adults, children, pets, budgetTotalCents, flexStart, flexEnd, nightsMin, nightsMax, nightsPreferred, households }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(title, forKey: .title); try c.encode(region, forKey: .region); try c.encode(adults, forKey: .adults)
        try c.encode(children, forKey: .children); try c.encode(pets, forKey: .pets); try c.encode(budgetTotalCents, forKey: .budgetTotalCents)
        if sendsFlex {
            // Both days go together; both null switches the window off.
            try c.encode(flex?.start, forKey: .flexStart); try c.encode(flex?.end, forKey: .flexEnd)
            try c.encode(flex?.nightsMin, forKey: .nightsMin); try c.encode(flex?.nightsMax, forKey: .nightsMax)
            // Always along with the two bounds, so a wish outside new bounds never stays behind on the server.
            try c.encode(flex?.nightsPreferred, forKey: .nightsPreferred)
        }
        if sendsHouseholds { try c.encode(households, forKey: .households) }
    }
}

/// One line of the chronicle of a trip.
public struct ActivityEvent: Decodable, Identifiable, Hashable, Sendable {
    public var id: String
    public var type: String
    public var createdAt: Date?
    public var userName: String?
    /// Who did it. Missing on servers that only name the person.
    public var userId: String?
    /// The numbers and words the server noted with the event; everything else is left out.
    public var numbers: [String: Double]
    public var words: [String: String]

    public init(id: String, type: String, createdAt: Date? = nil, userName: String? = nil, numbers: [String: Double] = [:], words: [String: String] = [:]) {
        self.id = id; self.type = type; self.createdAt = createdAt; self.userName = userName; self.numbers = numbers; self.words = words
    }

    enum CodingKeys: String, CodingKey { case id, type, createdAt, userName, userId, payload }
    private struct AnyKey: CodingKey {
        var stringValue: String; var intValue: Int? { nil }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let text = try? c.decode(String.self, forKey: .id) { id = text }
        else if let number = try? c.decode(Int.self, forKey: .id) { id = String(number) }
        else { id = UUID().uuidString }
        type = try c.decodeIfPresent(String.self, forKey: .type) ?? ""
        createdAt = (try? c.decodeIfPresent(Date.self, forKey: .createdAt)) ?? nil
        userName = try? c.decodeIfPresent(String.self, forKey: .userName)
        userId = try? c.decodeIfPresent(String.self, forKey: .userId)
        var numbers: [String: Double] = [:], words: [String: String] = [:]
        if let payload = try? c.nestedContainer(keyedBy: AnyKey.self, forKey: .payload) {
            for key in payload.allKeys {
                if let number = try? payload.decode(Double.self, forKey: key) { numbers[key.stringValue] = number }
                else if let word = try? payload.decode(String.self, forKey: key) { words[key.stringValue] = word }
            }
        }
        self.numbers = numbers; self.words = words
    }

    /// The offer the event is about, when it is about one.
    public var candidateId: String? { words["candidateId"] }

    /// The event as a sentence, without the name of who did it. With the offer's title where the event is about
    /// one offer, so "hat abgestimmt" becomes "hat für „Casa Olivia“ mit Ja gestimmt".
    public func sentence(offer title: String?) -> String {
        guard let title, !title.isEmpty else { return sentence }
        let offer = "„\(title)“"
        switch type {
        case "candidate_added": return "hat \(offer) hinzugefügt" + (words["platform"].map { " (\(Format.platformName($0)))" } ?? "")
        case "candidate_removed": return "hat \(offer) gelöscht"
        case "candidate_moved_away": return "hat \(offer) in eine andere Reise verschoben"
        case "candidate_moved_in": return "hat \(offer) hierher verschoben"
        case "candidate_status":
            return "hat \(offer) als „\(words["status"].flatMap(CandidateStatus.init(rawValue:))?.label ?? "geändert")“ markiert"
        case "source_added": return "hat bei \(offer) eine weitere Quelle ergänzt" + (words["platform"].map { " (\(Format.platformName($0)))" } ?? "")
        case "vote":
            if numbers["veto"] == 1 { return "hat gegen \(offer) ein Veto eingelegt" }
            switch words["verdict"] {
            case "yes": return "hat für \(offer) mit Ja gestimmt"
            case "maybe": return "hat für \(offer) mit Vielleicht gestimmt"
            case "no": return "hat für \(offer) mit Nein gestimmt"
            default: return "hat die Stimme für \(offer) zurückgenommen"
            }
        case "comment": return "hat \(offer) kommentiert"
        case "decision_made": return "hat sich für \(offer) entschieden"
        default: return sentence
        }
    }

    /// What kind of news the event is, for the history's filter and for notifications one can switch off.
    public var category: ActivityCategory {
        switch type {
        case "candidate_added", "candidate_removed", "candidate_moved_away", "candidate_moved_in", "source_added", "candidate_status": .offers
        case "vote", "ranking_set": .votes
        case "comment": .comments
        case "pitch_opened", "decision_made", "decision_withdrawn": .decision
        case "expense_added", "expense_removed", "payment_noted", "parties_changed", "booking_added", "booking_changed", "booking_removed",
             "document_added", "document_removed": .money
        default: .frame
        }
    }

    /// A symbol for the line in the history.
    public var symbol: String {
        switch type {
        case "candidate_added", "candidate_moved_in": "plus.circle"
        case "candidate_removed": "trash"
        case "candidate_moved_away": "arrow.right.circle"
        case "candidate_status": "star"
        case "source_added": "link"
        case "vote": numbers["veto"] == 1 ? "hand.raised" : words["verdict"] == "no" ? "hand.thumbsdown" : words["verdict"] == "maybe" ? "questionmark.circle" : "hand.thumbsup"
        case "ranking_set": "list.number"
        case "comment": "text.bubble"
        case "pitch_opened": "trophy"
        case "decision_made": "checkmark.seal"
        case "decision_withdrawn": "arrow.uturn.backward"
        case "expense_added", "expense_removed", "payment_noted", "parties_changed": "eurosign.circle"
        case "booking_added", "booking_changed", "booking_removed": "doc.text"
        case "document_added", "document_removed": "paperclip"
        case "availability_checked": "arrow.triangle.2.circlepath"
        case "dates_added", "dates_removed": "calendar"
        case "todo_changed", "todo_removed": "checklist"
        case "trip_created", "trip_updated": "suitcase"
        default: "clock"
        }
    }

    /// Whether the person with this id and name did it. Compares the id where the server sends one.
    public func isBy(userId id: String?, name: String?) -> Bool {
        if let userId, let id { return userId == id }
        guard let userName, let name else { return false }
        return userName == name
    }

    /// The event as a sentence, without the name of who did it.
    public var sentence: String {
        func count(_ key: String, _ one: String, _ many: String) -> String {
            guard let value = numbers[key].map({ Int($0) }) else { return many }
            return value == 1 ? "1 \(one)" : "\(value) \(many)"
        }
        let amount = numbers["amountCents"].map { " über \(Format.euroExact(cents: Int($0)))" } ?? ""
        switch type {
        case "trip_created": return "hat die Reise angelegt"
        case "candidate_added": return "hat ein Angebot hinzugefügt" + (words["platform"].map { " (\(Format.platformName($0)))" } ?? "")
        case "candidate_removed": return "hat ein Angebot gelöscht"
        case "candidate_moved_away": return "hat ein Angebot in eine andere Reise verschoben"
        case "candidate_moved_in": return "hat ein Angebot hierher verschoben"
        case "candidate_status":
            return "hat ein Angebot als „\(words["status"].flatMap(CandidateStatus.init(rawValue:))?.label ?? "geändert")“ markiert"
        case "source_added": return "hat eine weitere Quelle ergänzt" + (words["platform"].map { " (\(Format.platformName($0)))" } ?? "")
        case "vote": return numbers["veto"] == 1 ? "hat ein Veto eingelegt" : "hat abgestimmt"
        case "comment": return "hat kommentiert"
        case "criteria_changed": return "hat die Kriterien geändert (\(count("count", "Kriterium", "Kriterien")))"
        case "availability_checked": return "hat Verfügbarkeit und Preise geprüft (\(count("candidates", "Angebot", "Angebote")))"
        case "pitch_opened": return "hat die Entscheidungsrunde eröffnet (\(count("finalists", "Finalist", "Finalisten")))"
        case "ranking_set": return "hat eine Rangfolge abgegeben"
        case "decision_made": return "hat die Entscheidung festgehalten"
        case "decision_withdrawn": return "hat die Entscheidung zurückgenommen"
        case "parties_changed": return "hat die Haushalte der Kasse geändert"
        case "expense_added": return "hat eine Ausgabe\(amount) eingetragen"
        case "expense_removed": return "hat eine Ausgabe\(amount) gelöscht"
        case "payment_noted": return "hat eine Ausgleichszahlung\(amount) abgehakt"
        case "booking_added": return "hat eine Buchung eingetragen" + (words["kind"].flatMap(BookingKind.init(rawValue:)).map { " (\($0.label))" } ?? "")
        case "booking_removed": return "hat eine Buchung gelöscht"
        case "document_added": return "hat ein Dokument hochgeladen"
        case "document_removed": return "hat ein Dokument gelöscht"
        case "booking_changed": return "hat eine Buchung geändert"
        case "trip_updated": return "hat den Rahmen der Reise geändert"
        case "dates_added": return "hat einen Zeitraum hinzugefügt"
        case "dates_removed": return "hat einen Zeitraum entfernt"
        case "todo_changed": return "hat eine Liste geändert"
        case "todo_removed": return "hat einen Eintrag einer Liste gelöscht"
        case "activity_response": return "hat bei einer Unternehmung zu- oder abgesagt"
        default: return "hat etwas geändert"
        }
    }
}

/// Kinds of news in a trip, each with its own switch for notifications.
public enum ActivityCategory: String, CaseIterable, Identifiable, Sendable {
    case offers, votes, comments, decision, money, frame

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .offers: "Neue und geänderte Angebote"
        case .votes: "Abstimmungen"
        case .comments: "Kommentare"
        case .decision: "Entscheidung"
        case .money: "Kasse, Buchungen und Dokumente"
        case .frame: "Rahmen, Zeiträume und Listen"
        }
    }

    /// The filter's short name in the history.
    public var shortLabel: String {
        switch self {
        case .offers: "Angebote"
        case .votes: "Stimmen"
        case .comments: "Kommentare"
        case .decision: "Entscheidung"
        case .money: "Kasse und Buchungen"
        case .frame: "Rahmen"
        }
    }
}

/// Picks from a trip's history what is worth a notification: newer than what was seen, done by someone else,
/// and of a kind that is switched on. Oldest first, as they happened.
public enum ActivityNews {
    public static func fresh(_ events: [ActivityEvent], after seen: Date, userId: String?, userName: String?,
                             categories: Set<ActivityCategory>) -> [ActivityEvent] {
        events.filter { event in
            guard let at = event.createdAt, at > seen else { return false }
            return !event.isBy(userId: userId, name: userName) && categories.contains(event.category)
        }
        .sorted { ($0.createdAt ?? .distantPast) < ($1.createdAt ?? .distantPast) }
    }
}
