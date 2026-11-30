import SwiftUI
import TravelPlannerKit

/// Names of the settings kept on the device.
enum Settings {
    /// Shows every advert while offers are checked, instead of reading them out of sight.
    static let showCheckRun = "showCheckRun"
    /// Opens the hints of an offer by default.
    static let showWarnings = "showWarnings"
}

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage(Settings.showCheckRun) private var showCheckRun = false
    @AppStorage(Settings.showWarnings) private var showWarnings = false
    @State private var confirmSignOut = false
    @State private var appleError: String?
    @State private var renaming = false
    @State private var newName = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("Prüflauf anzeigen", isOn: $showCheckRun)
                } header: {
                    Text("Verfügbarkeit und Preise")
                } footer: {
                    Text(showCheckRun
                         ? "Beim Prüfen öffnet die App jedes Inserat sichtbar und liest es vor deinen Augen. Gut, um nachzuvollziehen, was passiert."
                         : "Beim Prüfen liest die App die Inserate unsichtbar im Hintergrund, du kannst währenddessen weiterarbeiten. Nur wenn eine Seite eine Sicherheitsabfrage zeigt, blendet sie sich ein. Der Lauf braucht die geöffnete App.")
                }

                NotificationSettings()

                Section {
                    Toggle("Hinweise aufgeklappt zeigen", isOn: $showWarnings)
                } header: {
                    Text("Steckbrief")
                }

                Section("Konto") {
                    if model.isDemo {
                        LabeledContent("Modus", value: "Beispieldaten")
                    } else {
                        if let user = model.user { LabeledContent("Angemeldet als", value: user.name) }
                        Button("Namen ändern", systemImage: "pencil") { newName = model.user?.name ?? ""; renaming = true }
                        if let host = model.serverURL?.host() { LabeledContent("Server", value: host) }
                    }
                    Button(model.isDemo ? "Beispieldaten verlassen" : "Abmelden", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                        confirmSignOut = true
                    }
                }

                if !model.isDemo, let user = model.user {
                    Section {
                        if user.apple == true {
                            Label("Apple-ID verknüpft", systemImage: "checkmark.seal.fill").foregroundStyle(.green)
                            Button("Verknüpfung lösen", role: .destructive) {
                                Task { do { try await model.unlinkApple(); appleError = nil } catch { appleError = model.message(for: error) } }
                            }
                        } else {
                            AppleButton(label: .continue) { token, nonce in
                                Task { do { try await model.linkApple(identityToken: token, nonce: nonce); appleError = nil } catch { appleError = model.message(for: error) } }
                            } failed: { appleError = $0 }
                        }
                        if let appleError { Label(appleError, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                    } header: {
                        Text("Auf mehreren Geräten")
                    } footer: {
                        Text(user.apple == true ? "Auf einem weiteren Gerät meldest du dich auf dem Startbildschirm mit Apple an und landest in diesem Konto."
                                                : "Verknüpfe deine Apple-ID mit diesem Konto. Danach öffnest du es auf weiteren Geräten ohne neue Einladung.")
                    }
                }

                Section("App") {
                    LabeledContent("Version", value: version)
                    LabeledContent("Herkunft", value: origin)
                    if let built { LabeledContent("Gebaut am", value: built) }
                }
            }
            .navigationTitle("Einstellungen")
            .alert("Dein Name", isPresented: $renaming) {
                TextField("Name", text: $newName)
                Button("Abbrechen", role: .cancel) {}
                Button("Sichern") {
                    let name = newName.trimmingCharacters(in: .whitespaces)
                    if !name.isEmpty { Task { do { try await model.rename(name); appleError = nil } catch { appleError = model.message(for: error) } } }
                }
            } message: {
                Text("So sehen dich die anderen bei Stimmen, Kommentaren und in der Gruppe.")
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Fertig") { dismiss() } } }
            .alert(model.isDemo ? "Beispieldaten verlassen?" : "Wirklich abmelden?", isPresented: $confirmSignOut) {
                Button("Abbrechen", role: .cancel) {}
                Button(model.isDemo ? "Verlassen" : "Abmelden", role: .destructive) {
                    dismiss()
                    Task { await model.signOut() }
                }
            }
        }
    }

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }

    /// Where this copy of the app came from, so two copies with the same number can be told apart.
    private var origin: String {
        #if DEBUG
        return "Entwicklerversion vom Mac"
        #else
        return Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt" ? "TestFlight" : "App Store"
        #endif
    }

    /// When the app itself was built, read from its program file.
    private var built: String? {
        guard let path = Bundle.main.executablePath,
              let date = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date else { return nil }
        return date.formatted(.dateTime.day().month().year().hour().minute().locale(Locale(identifier: "de_DE")))
    }
}

/// Notifications about what others do in one's trips, switched on as a whole and per kind.
struct NotificationSettings: View {
    @AppStorage(Notifier.enabledKey) private var enabled = false
    @State private var denied = false

    var body: some View {
        Section {
            Toggle("Mitteilungen", isOn: Binding(get: { enabled }, set: { wanted in
                guard wanted else { enabled = false; return }
                Task {
                    let allowed = await Notifier.requestPermission()
                    enabled = allowed
                    denied = !allowed
                    if allowed { Notifier.caughtUp() }
                }
            }))
            if enabled {
                ForEach(ActivityCategory.allCases) { kind in
                    CategoryToggle(kind: kind)
                }
            }
        } header: {
            Text("Neuigkeiten")
        } footer: {
            Text(denied
                 ? "iOS erlaubt der App keine Mitteilungen. Du kannst sie in den Einstellungen von iOS unter „Mitteilungen“ für Travel Planner einschalten."
                 : "Die App meldet, was andere in euren Reisen tun, etwa ein neues Angebot oder eine Stimme. Eigene Aktionen meldet sie nicht. Wann sie nachsieht, bestimmt iOS: oft nach einer Viertelstunde, manchmal erst nach einigen Stunden.")
        }
    }
}

private struct CategoryToggle: View {
    let kind: ActivityCategory
    @AppStorage private var on: Bool

    init(kind: ActivityCategory) {
        self.kind = kind
        _on = AppStorage(wrappedValue: [.offers, .votes, .comments, .decision].contains(kind), Notifier.key(kind))
    }

    var body: some View {
        Toggle(kind.label, isOn: $on)
    }
}
