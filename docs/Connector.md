# Lesender Connector (MCP) für das Morgenblatt

Stand 29.11.2026. Der Server bietet unter `https://reisen.tail39c0d8.ts.net/mcp` einen Remote-MCP-Server, den Claude (claude.ai, Claude Code, Morning Briefing) als Custom Connector einbinden kann.

## Was er kann

Nur lesen. Es gibt kein Werkzeug, das etwas anlegt, ändert, abstimmt, einlädt oder löscht. Gelesen wird mit den Augen der Person, deren Schlüssel benutzt wurde, und nur aus Reisen, in denen sie Mitglied ist.

| Werkzeug | Inhalt |
|---|---|
| `neuigkeiten(seit, nur_andere, max)` | Änderungen seit einem Zeitpunkt (Standard 24 Stunden), neueste zuerst: Zeitpunkt (Europe/Berlin), Reise, Art, wer, Beschreibung, Zwischenstand bei Abstimmungen, Link in die App. Eigene Aktionen tragen `eigene: true` und „(du)“. |
| `reisen()` | Laufende und geplante Reisen: Zeitraum, Ziel, Phase, Reisende, Mitglieder, Stand der Auswahl, Ende der Abstimmung, Budget. |
| `offene_todos(reise, alle_listen)` | Offene To-dos mit Fälligkeit und Zuständigen. Pack- und Einkaufslisten nur mit `alle_listen`. |
| `fristen(tage)` | Was in den nächsten Tagen ansteht (Standard 30): Zahlungen, kostenlose Stornierung, Ende der Abstimmung, fällige To-dos, An- und Abreise, Flüge und andere Buchungen. Überfälliges der letzten 30 Tage ist dabei. |

Arten in `neuigkeiten`: Unterkunft (neu, weiteres Inserat, Status, verschoben, entfernt), Abstimmung (Stimme mit Zwischenstand, Rangfolge mit Punkten, Antworten zu Aktivitäten), Entscheidung, Kommentar, To-do (neu, erledigt, geändert, wieder offen, gestrichen), Reise geändert (Felder, Zeiträume, Kriterien), Preis (Preis oder Verfügbarkeit anders als bei der Messung davor), Buchung (neu, geändert, gelöscht, Dokument), Kasse, Planung, Mitglied (beigetreten, Einladung erstellt).

Nie in den Antworten: Einladungslinks oder -token, Buchungsnummern, Zugangscodes und WLAN der Hausmappe, Bank- oder Kartendaten. Private Listeneinträge anderer erscheinen nicht.

Neu protokolliert seit diesem Stand (vorher nicht erfasst, erscheinen also erst ab dem Einspielen): Änderungen an der Reise und ihren Zeiträumen, geänderte und gestrichene To-dos, geänderte Buchungen, Antworten zu Aktivitäten. Neue und erledigte To-dos, Kommentare, Beitritte, Einladungen und Preisänderungen liest der Connector direkt aus den Daten, auch rückwirkend.

Links haben die Form `reiseplaner://reise/<Reise>` und `reiseplaner://reise/<Reise>/angebot/<Angebot>`. Die App öffnet bisher nur Einladungslinks; das Öffnen dieser Links muss die App noch lernen.

## Anmeldung

OAuth 2.1 mit dynamischer Client-Registrierung und PKCE, so wie claude.ai es für Custom Connectors erwartet. Rücksprung nur zu `https://claude.ai/api/mcp/auth_callback` und `https://claude.com/api/mcp/auth_callback` (einstellbar mit `MCP_REDIRECT_URIS`). Auf der Anmeldeseite gibt man einmal einen **Connector-Schlüssel** ein. Danach erneuert Claude den Zugang selbst (Zugangstoken 30 Tage, Refresh-Token ein Jahr).

Eine Sitzung der App öffnet den Connector nicht, und ein Connector-Token öffnet die App-API nicht.

Schlüssel verwalten, in der VM `reisen` unter `/srv/reisen/app`:

```
docker compose exec api node dist/connector-key.js neu Kristian
docker compose exec api node dist/connector-key.js liste
docker compose exec api node dist/connector-key.js zurueckziehen <Kennung>
```

`neu` zeigt den Schlüssel genau einmal. Zurückziehen beendet sofort alle Verbindungen, die mit ihm hergestellt wurden.

## In claude.ai einbinden

1. claude.ai → Einstellungen → Connectors → „Custom Connector hinzufügen“.
2. Name: `Reiseplaner`. URL: `https://reisen.tail39c0d8.ts.net/mcp`. Die erweiterten OAuth-Felder leer lassen.
3. „Verbinden“: Es öffnet sich die Seite „Reiseplaner verbinden“. Dort den Connector-Schlüssel einfügen.

## Erreichbarkeit

Keine neue Freigabe: Der Connector läuft im selben Dienst wie die API und ist über den bestehenden Funnel erreichbar. Neue Pfade: `/mcp`, `/oauth/*`, `/.well-known/oauth-*`. Begrenzung: 120 Aufrufe je Minute auf `/mcp`, 10 je Minute für Anmeldung und Token.
