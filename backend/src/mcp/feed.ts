import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  activities,
  activityEvents,
  bookingPayments,
  bookings,
  checklistItems,
  comments,
  dateOptions,
  documents,
  expenses,
  groupMembers,
  groups,
  invites,
  listings,
  listingSources,
  priceSnapshots,
  rooms,
  travelLegs,
  tripListings,
  tripMembers,
  tripParties,
  tripRankings,
  trips,
  users,
  votes,
  type TripPhase,
} from "../db/schema.js";
import { currentPhase } from "../routes/trips.js";

/**
 * What the read-only connector tells: news since a moment, the trips under way, open to-dos and dates
 * not to miss. Everything is read with the eyes of one person and only from trips they belong to.
 * Nothing here writes, and nothing secret leaves: no invitation links, no booking references, no house
 * codes, no bank or card details.
 */

const TZ = "Europe/Berlin";

/** A wrong argument: the message goes back to the assistant as it is. */
export class ToolInputError extends Error {}

// ---------- time ----------

const dateTimeFmt = new Intl.DateTimeFormat("de-DE", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("de-DE", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });

export const berlinDateTime = (d: Date) => `${dateTimeFmt.format(d)} Uhr`;
/** A calendar day as written in the data, 2027-05-15, without moving it through a time zone. */
export const berlinDay = (day: string) => dayFmt.format(new Date(`${day.slice(0, 10)}T12:00:00Z`));
/** A local date with optional time as written on a confirmation, 2027-05-15T16:00. */
const localStamp = (v: string) => (v.length > 10 ? `${berlinDay(v)}, ${v.slice(11, 16)} Uhr` : berlinDay(v));

/** Today as a calendar day in Berlin. */
export function berlinToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return parts;
}

/** How far Berlin is ahead of UTC at a moment, in milliseconds. */
function berlinOffset(at: Date): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** A wall-clock time in Berlin as a moment. */
function fromBerlin(y: number, m: number, d: number, h = 0, min = 0, s = 0): Date {
  const guess = Date.UTC(y, m - 1, d, h, min, s);
  let t = guess - berlinOffset(new Date(guess));
  t = guess - berlinOffset(new Date(t));
  return new Date(t);
}

/**
 * Where "since" begins. Understands a moment with offset, a Berlin date or wall-clock time without one,
 * and short spans such as "24h", "3 Tage". Nothing given: the last 24 hours.
 */
export function parseSince(seit: string | undefined | null, now = new Date()): Date {
  const v = (seit ?? "").trim();
  if (!v) return new Date(now.getTime() - 24 * 3600_000);
  const span = v.match(/^(\d{1,4})\s*(h|std|stunden?|d|t|tage?)$/i);
  if (span) {
    const n = Number(span[1]);
    const hours = /^(h|std|stunden?)$/i.test(span[2]!) ? n : n * 24;
    return new Date(now.getTime() - hours * 3600_000);
  }
  const local = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/);
  if (local) return fromBerlin(Number(local[1]), Number(local[2]), Number(local[3]), Number(local[4] ?? 0), Number(local[5] ?? 0), Number(local[6] ?? 0));
  const parsed = new Date(v);
  if (!Number.isNaN(parsed.getTime())) return parsed;
  throw new ToolInputError(`„${v}“ ist kein lesbarer Zeitpunkt. Beispiele: 2026-11-28T06:18:00+01:00, 2026-11-28, 48h, 3 Tage.`);
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
function relativeDay(day: string, today: string): string {
  const n = daysBetween(today, day);
  if (n === 0) return "heute";
  if (n === 1) return "morgen";
  if (n === -1) return "seit gestern überfällig";
  if (n < 0) return `seit ${-n} Tagen überfällig`;
  return `in ${n} Tagen`;
}

// ---------- words ----------

export const euro = (cents: number) => `${new Intl.NumberFormat("de-DE", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 }).format(cents / 100)} €`;

const PHASES: Record<TripPhase, string> = { framing: "Rahmen", research: "Recherche", decision: "Entscheidung", booking: "Buchung", preparation: "Vorbereitung", travelling: "Unterwegs", review: "Rückblick", archived: "Archiv" };
const STATUS: Record<string, string> = { new: "neu", shortlist: "auf die engere Wahl gesetzt", favorite: "als Favorit markiert", rejected: "aussortiert", booked: "als gebucht markiert" };
const VERDICT: Record<string, string> = { yes: "ja", maybe: "vielleicht", no: "nein" };
const LISTS: Record<string, string> = { packing: "Packliste", shopping: "Einkaufsliste", todo: "To-do-Liste" };
const BOOKING_KINDS: Record<string, string> = { accommodation: "Unterkunft", flight: "Flug", car: "Mietwagen", ferry: "Fähre", train: "Bahn", insurance: "Versicherung", activity: "Aktivität", other: "Sonstiges" };
const PLATFORMS: Record<string, string> = { airbnb: "Airbnb", vrbo: "FeWo-direkt", novasol: "Novasol", check24: "Check24", casamundo: "Casamundo", booking: "Booking.com", other: "andere Seite" };
const TRIP_FIELDS: Record<string, string> = {
  title: "Name",
  region: "Ziel",
  adults: "Erwachsene",
  children: "Kinder",
  pets: "Haustiere",
  budgetTotalCents: "Budget",
  voteDeadline: "Ende der Abstimmung",
  flexStart: "frühester Anreisetag",
  flexEnd: "spätester Abreisetag",
  nightsMin: "kürzeste Dauer",
  nightsMax: "längste Dauer",
  nightsPreferred: "bevorzugte Dauer",
  households: "Haushalte",
  status: "Status",
  phase: "Phase",
  splitMode: "Kostenaufteilung",
  childWeight: "Kinderanteil",
  groupId: "Gruppe",
};
const BOOKING_FIELDS: Record<string, string> = {
  title: "Bezeichnung",
  provider: "Anbieter",
  status: "Status",
  startsAt: "Beginn",
  endsAt: "Ende",
  place: "Ort",
  totalCents: "Preis",
  depositCents: "Kaution",
  depositReturnedOn: "Kaution zurück am",
  freeCancellationUntil: "kostenlos stornierbar bis",
  kind: "Art",
  notes: "Notizen",
};
const listName = (l: string) => LISTS[l] ?? `Liste „${l}“`;
const shorten = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function fieldValue(field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "leer";
  if (field.endsWith("Cents") && typeof v === "number") return euro(v);
  if (field === "phase" && typeof v === "string") return PHASES[v as TripPhase] ?? v;
  if (field === "voteDeadline" && typeof v === "string") return berlinDateTime(new Date(v));
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return localStamp(v);
  if (field === "groupId") return "geändert";
  return String(v);
}
function describeChanges(changes: unknown, labels: Record<string, string>): string {
  if (!changes || typeof changes !== "object") return "";
  const parts = Object.entries(changes as Record<string, { from?: unknown; to?: unknown }>)
    .filter(([k]) => labels[k])
    .map(([k, c]) => (k === "notes" ? `${labels[k]} geändert` : `${labels[k]}: ${fieldValue(k, c?.from)} → ${fieldValue(k, c?.to)}`));
  return parts.join("; ");
}

// ---------- links ----------

export const tripLink = (tripId: string) => `reiseplaner://reise/${tripId}`;
export const candidateLink = (tripId: string, candidateId: string) => `reiseplaner://reise/${tripId}/angebot/${candidateId}`;

// ---------- shared lookups ----------

interface VisibleTrip {
  id: string;
  title: string;
  kind: "trip" | "watchlist";
  groupId: string | null;
  createdBy: string;
  createdAt: Date;
}

async function visibleTrips(db: Db, uid: string): Promise<VisibleTrip[]> {
  const rows = await db
    .select({ id: trips.id, title: trips.title, kind: trips.kind, groupId: trips.groupId, createdBy: trips.createdBy, createdAt: trips.createdAt, groupName: groups.name })
    .from(tripMembers)
    .innerJoin(trips, eq(trips.id, tripMembers.tripId))
    .leftJoin(groups, eq(groups.id, trips.groupId))
    .where(eq(tripMembers.userId, uid));
  return rows.map((r) => ({ ...r, title: r.kind === "watchlist" ? (r.groupName ? `Merkliste ${r.groupName}` : "Eigene Merkliste") : r.title }));
}

async function namesOf(db: Db, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((v): v is string => typeof v === "string"))];
  if (!unique.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Candidates by id and listings by id, with the title the app shows. */
async function candidateTitles(db: Db, tripIds: string[]) {
  if (!tripIds.length) return { byCandidate: new Map<string, { title: string; tripId: string }>(), byListing: new Map<string, string>(), candidateOf: new Map<string, string>() };
  const rows = await db
    .select({ id: tripListings.id, tripId: tripListings.tripId, listingId: listings.id, title: listings.title, place: listings.place })
    .from(tripListings)
    .innerJoin(listings, eq(listings.id, tripListings.listingId))
    .where(inArray(tripListings.tripId, tripIds));
  const name = (r: { title: string | null; place: string | null }) => r.title ?? (r.place ? `Unterkunft in ${r.place}` : "Unterkunft ohne Namen");
  return {
    byCandidate: new Map(rows.map((r) => [r.id, { title: name(r), tripId: r.tripId }])),
    byListing: new Map(rows.map((r) => [r.listingId, name(r)])),
    /** The candidate of a listing within a trip, keyed "tripId:listingId". */
    candidateOf: new Map(rows.map((r) => [`${r.tripId}:${r.listingId}`, r.id])),
  };
}

function tally(rows: { verdict: string; veto: boolean; name: string }[]): string {
  const n = (v: string) => rows.filter((r) => r.verdict === v).length;
  const vetoes = rows.filter((r) => r.veto).map((r) => r.name);
  return `${n("yes")}× ja, ${n("maybe")}× vielleicht, ${n("no")}× nein${vetoes.length ? `, Veto von ${vetoes.join(", ")}` : ""}`;
}

/** Points of the pitch: a place in a ranking of n finalists is worth n, n-1, … points. */
async function pitchStanding(db: Db, tripId: string, titles: Map<string, { title: string }>): Promise<{ id: string; title: string; points: number }[]> {
  const finalists = await db.select({ id: tripListings.id }).from(tripListings).where(and(eq(tripListings.tripId, tripId), eq(tripListings.finalist, true)));
  if (!finalists.length) return [];
  const ids = finalists.map((f) => f.id);
  const ranks = await db.select({ order: tripRankings.order }).from(tripRankings).where(eq(tripRankings.tripId, tripId));
  const points = new Map(ids.map((id) => [id, 0]));
  for (const r of ranks) r.order.forEach((id, place) => points.has(id) && points.set(id, points.get(id)! + ids.length - place));
  return ids.map((id) => ({ id, title: titles.get(id)?.title ?? "Angebot", points: points.get(id)! })).sort((a, b) => b.points - a.points);
}

// ---------- neuigkeiten ----------

export interface NewsEntry {
  zeit: string;
  zeitBerlin: string;
  reise: string;
  reiseId: string | null;
  art: string;
  wer: string;
  eigene: boolean;
  beschreibung: string;
  zwischenstand?: string;
  link: string | null;
  /** Entries with the same key close together are folded into one. */
  bundle?: string;
  /** For folding price readings: before and after, and whether availability flipped. */
  price?: { label: string; from: number | null; to: number | null; avail: boolean | null };
  at: Date;
}

export async function news(db: Db, uid: string, since: Date, now = new Date()) {
  const visible = await visibleTrips(db, uid);
  const tripIds = visible.map((t) => t.id);
  const tripOf = new Map(visible.map((t) => [t.id, t]));
  const entries: NewsEntry[] = [];
  if (!tripIds.length) return { since, entries };

  const { byCandidate, byListing, candidateOf } = await candidateTitles(db, tripIds);

  const events = await db
    .select()
    .from(activityEvents)
    .where(and(inArray(activityEvents.tripId, tripIds), gte(activityEvents.createdAt, since), lt(activityEvents.createdAt, now), ne(activityEvents.type, "comment")))
    .orderBy(desc(activityEvents.createdAt))
    .limit(1000);

  const commentRows = await db
    .select({ id: comments.id, body: comments.body, createdAt: comments.createdAt, userId: comments.userId, candidateId: comments.tripListingId, tripId: tripListings.tripId })
    .from(comments)
    .innerJoin(tripListings, eq(tripListings.id, comments.tripListingId))
    .where(and(inArray(tripListings.tripId, tripIds), gte(comments.createdAt, since), lt(comments.createdAt, now)));

  const todoRows = await db
    .select()
    .from(checklistItems)
    .where(and(inArray(checklistItems.tripId, tripIds), or(eq(checklistItems.private, false), eq(checklistItems.createdBy, uid)), or(gte(checklistItems.createdAt, since), gte(checklistItems.doneAt, since))));

  const memberRows = await db
    .select({ tripId: tripMembers.tripId, userId: tripMembers.userId, role: tripMembers.role, joinedAt: tripMembers.joinedAt })
    .from(tripMembers)
    .where(and(inArray(tripMembers.tripId, tripIds), gte(tripMembers.joinedAt, since), lt(tripMembers.joinedAt, now)));

  const myGroups = await db.select({ groupId: groupMembers.groupId }).from(groupMembers).where(eq(groupMembers.userId, uid));
  const groupIds = myGroups.map((g) => g.groupId);
  const groupInfo = groupIds.length ? await db.select().from(groups).where(inArray(groups.id, groupIds)) : [];
  const groupPeople = groupIds.length ? await db.select().from(groupMembers).where(inArray(groupMembers.groupId, groupIds)) : [];
  const inGroup = (groupId: string | null, userId: string) => !!groupId && groupPeople.some((g) => g.groupId === groupId && g.userId === userId);

  const inviteRows = await db
    .select({ id: invites.id, tripId: invites.tripId, groupId: invites.groupId, role: invites.role, createdBy: invites.createdBy, expiresAt: invites.expiresAt, maxUses: invites.maxUses, createdAt: invites.createdAt })
    .from(invites)
    .where(and(gte(invites.createdAt, since), lt(invites.createdAt, now), or(tripIds.length ? inArray(invites.tripId, tripIds) : undefined, groupIds.length ? inArray(invites.groupId, groupIds) : undefined)));

  const prices = await db
    .select({ snap: priceSnapshots, platform: listingSources.platform, listingId: listingSources.listingId })
    .from(priceSnapshots)
    .innerJoin(listingSources, eq(listingSources.id, priceSnapshots.listingSourceId))
    .where(and(isNotNull(priceSnapshots.tripId), inArray(priceSnapshots.tripId, tripIds), gte(priceSnapshots.capturedAt, since), lt(priceSnapshots.capturedAt, now)))
    .orderBy(asc(priceSnapshots.capturedAt));

  // Titles of things the log names only by id.
  const idsOf = (types: string[], key: string) => events.filter((e) => types.includes(e.type)).map((e) => e.payload[key]).filter((v): v is string => typeof v === "string");
  const expenseIds = idsOf(["expense_added"], "expenseId");
  const bookingIds = idsOf(["booking_added"], "bookingId");
  const documentIds = idsOf(["document_added"], "documentId");
  const planIds = idsOf(["leg_added", "room_added", "activity_added"], "id");
  const [expenseRows, bookingRows, documentRows, legRows, roomRows, activityRows] = await Promise.all([
    expenseIds.length ? db.select({ id: expenses.id, title: expenses.title }).from(expenses).where(inArray(expenses.id, expenseIds)) : [],
    bookingIds.length ? db.select({ id: bookings.id, title: bookings.title }).from(bookings).where(inArray(bookings.id, bookingIds)) : [],
    documentIds.length ? db.select({ id: documents.id, title: documents.title }).from(documents).where(inArray(documents.id, documentIds)) : [],
    planIds.length ? db.select({ id: travelLegs.id, from: travelLegs.fromPlace, to: travelLegs.toPlace, mode: travelLegs.mode }).from(travelLegs).where(inArray(travelLegs.id, planIds)) : [],
    planIds.length ? db.select({ id: rooms.id, name: rooms.name }).from(rooms).where(inArray(rooms.id, planIds)) : [],
    planIds.length ? db.select({ id: activities.id, title: activities.title }).from(activities).where(inArray(activities.id, planIds)) : [],
  ]);
  const goneListings = idsOf(["candidate_removed", "candidate_moved_away"], "listingId").filter((id) => !byListing.has(id));
  if (goneListings.length) {
    for (const l of await db.select({ id: listings.id, title: listings.title, place: listings.place }).from(listings).where(inArray(listings.id, goneListings))) {
      byListing.set(l.id, l.title ?? (l.place ? `Unterkunft in ${l.place}` : "Unterkunft ohne Namen"));
    }
  }
  const titleIn = (rows: { id: string; title: string }[], id: unknown) => rows.find((r) => r.id === id)?.title;

  const names = await namesOf(db, [
    ...events.map((e) => e.userId),
    ...commentRows.map((c) => c.userId),
    ...todoRows.flatMap((t) => [t.createdBy, t.doneBy]),
    ...memberRows.map((m) => m.userId),
    ...groupPeople.map((g) => g.userId),
    ...inviteRows.map((i) => i.createdBy),
    ...prices.map((p) => p.snap.capturedBy),
    uid,
  ]);
  const who = (id: string | null | undefined) => (id ? (names.get(id) ?? "Jemand") : "automatisch");

  // Where votes stand now, for every candidate somebody voted on.
  const votedOn = [...new Set(events.filter((e) => e.type === "vote").map((e) => e.payload.candidateId).filter((v): v is string => typeof v === "string"))];
  const voteRows = votedOn.length ? await db.select({ candidateId: votes.tripListingId, verdict: votes.verdict, veto: votes.veto, name: users.name }).from(votes).innerJoin(users, eq(users.id, votes.userId)).where(inArray(votes.tripListingId, votedOn)) : [];
  const standings = new Map<string, string>();
  for (const tripId of new Set(events.filter((e) => e.type === "ranking_set").map((e) => e.tripId))) {
    const s = await pitchStanding(db, tripId, byCandidate);
    if (s.length) standings.set(tripId, s.map((x) => `${x.title} ${x.points} Punkte`).join(", "));
  }

  const push = (e: Omit<NewsEntry, "zeit" | "zeitBerlin" | "eigene" | "reise" | "reiseId" | "link" | "wer"> & { tripId: string | null; reise?: string; userId: string | null; link?: string | null }) => {
    const trip = e.tripId ? tripOf.get(e.tripId) : undefined;
    entries.push({
      zeit: e.at.toISOString(),
      zeitBerlin: berlinDateTime(e.at),
      reise: e.reise ?? trip?.title ?? "Reise",
      reiseId: e.tripId,
      art: e.art,
      wer: e.userId === uid ? `${who(e.userId)} (du)` : who(e.userId),
      eigene: e.userId === uid,
      beschreibung: e.beschreibung,
      ...(e.zwischenstand ? { zwischenstand: e.zwischenstand } : {}),
      link: e.link !== undefined ? e.link : e.tripId ? tripLink(e.tripId) : null,
      ...(e.bundle ? { bundle: e.bundle } : {}),
      ...(e.price ? { price: e.price } : {}),
      at: e.at,
    });
  };

  for (const ev of events) {
    const p = ev.payload;
    const cand = typeof p.candidateId === "string" ? byCandidate.get(p.candidateId) : undefined;
    const candTitle = cand?.title ?? (typeof p.listingId === "string" ? byListing.get(p.listingId) : undefined) ?? "ein Angebot";
    const candLink = typeof p.candidateId === "string" && cand ? candidateLink(ev.tripId, p.candidateId) : tripLink(ev.tripId);
    const platform = typeof p.platform === "string" ? (PLATFORMS[p.platform] ?? p.platform) : null;
    const base = { at: ev.createdAt, tripId: ev.tripId, userId: ev.userId };
    switch (ev.type) {
      case "trip_created":
        push({ ...base, art: "Reise", beschreibung: "hat die Reise angelegt" });
        break;
      case "candidate_added":
        push({ ...base, art: "Unterkunft", beschreibung: `hat eine neue Unterkunft hinzugefügt: ${candTitle}${platform ? ` (${platform})` : ""}`, link: candLink });
        break;
      case "source_added":
        push({ ...base, art: "Unterkunft", beschreibung: `hat ein weiteres Inserat zu ${candTitle} ergänzt${platform ? ` (${platform})` : ""}`, link: candLink });
        break;
      case "candidate_moved_in":
        push({ ...base, art: "Unterkunft", beschreibung: `hat ${candTitle} in diese Reise verschoben`, link: candLink });
        break;
      case "candidate_moved_away":
        push({ ...base, art: "Unterkunft", beschreibung: `hat ${candTitle} in eine andere Reise verschoben` });
        break;
      case "candidate_removed":
        push({ ...base, art: "Unterkunft", beschreibung: `hat ${candTitle} aus der Reise entfernt` });
        break;
      case "candidate_status":
        push({ ...base, art: "Unterkunft", beschreibung: `hat ${candTitle} ${STATUS[String(p.status)] ?? `auf „${String(p.status)}“ gesetzt`}`, link: candLink });
        break;
      case "vote": {
        const now = voteRows.filter((v) => v.candidateId === p.candidateId);
        push({ ...base, art: "Abstimmung", beschreibung: `hat für ${candTitle} gestimmt: ${VERDICT[String(p.verdict)] ?? String(p.verdict)}${p.veto ? " mit Veto" : ""}`, zwischenstand: now.length ? `${candTitle}: ${tally(now)}` : undefined, link: candLink });
        break;
      }
      case "ranking_set":
        push({ ...base, art: "Abstimmung", beschreibung: "hat die eigene Rangfolge der Finalisten abgegeben", zwischenstand: standings.get(ev.tripId) });
        break;
      case "pitch_opened":
        push({ ...base, art: "Abstimmung", beschreibung: `hat die Abstimmung über ${Number(p.finalists) || "mehrere"} Finalisten eröffnet` });
        break;
      case "decision_made":
        push({ ...base, art: "Entscheidung", beschreibung: `hat die Entscheidung festgehalten: ${candTitle}`, link: candLink });
        break;
      case "decision_withdrawn":
        push({ ...base, art: "Entscheidung", beschreibung: "hat die Entscheidung zurückgenommen, die Abstimmung läuft wieder" });
        break;
      case "criteria_changed":
        push({ ...base, art: "Reise geändert", beschreibung: `hat die Kriterien der Reise überarbeitet (${Number(p.count) || 0} Kriterien)` });
        break;
      case "availability_checked":
        push({ ...base, art: "Preis", beschreibung: `hat Preise und Verfügbarkeit von ${Number(p.candidates) || 0} Angeboten prüfen lassen` });
        break;
      case "trip_updated": {
        const text = describeChanges(p.changes, TRIP_FIELDS);
        if (text) push({ ...base, art: "Reise geändert", beschreibung: `hat die Reise geändert: ${text}` });
        break;
      }
      case "dates_added":
        push({ ...base, art: "Reise geändert", beschreibung: `hat einen Zeitraum ergänzt: ${berlinDay(String(p.startDate))} bis ${berlinDay(String(p.endDate))}${p.label ? ` (${String(p.label)})` : ""}` });
        break;
      case "dates_removed":
        push({ ...base, art: "Reise geändert", beschreibung: `hat einen Zeitraum entfernt: ${berlinDay(String(p.startDate))} bis ${berlinDay(String(p.endDate))}${p.label ? ` (${String(p.label)})` : ""}` });
        break;
      case "todo_changed": {
        if ((p.changes as Record<string, unknown> | undefined)?.done) {
          push({ ...base, art: "To-do", beschreibung: `hat „${String(p.title)}“ (${listName(String(p.list))}) wieder als offen markiert` });
          break;
        }
        const text = describeChanges(p.changes, { title: "Text", dueOn: "fällig", assignedTo: "zuständig", assignedParty: "zuständiger Haushalt", list: "Liste", quantity: "Menge" });
        push({ ...base, art: "To-do", beschreibung: `hat „${String(p.title)}“ (${listName(String(p.list))}) geändert${text ? `: ${text.replace(/zuständig: [^;]+→ [^;]+/, "Zuständigkeit geändert").replace(/zuständiger Haushalt: [^;]+→ [^;]+/, "Zuständigkeit geändert")}` : ""}` });
        break;
      }
      case "todo_removed":
        push({ ...base, art: "To-do", beschreibung: `hat „${String(p.title)}“ von der ${listName(String(p.list))} gestrichen` });
        break;
      case "booking_added":
        push({ ...base, art: "Buchung", beschreibung: `hat eine Buchung angelegt: ${titleIn(bookingRows, p.bookingId) ?? BOOKING_KINDS[String(p.kind)] ?? "Buchung"}` });
        break;
      case "booking_changed": {
        const text = describeChanges(p.changes, BOOKING_FIELDS);
        if (text) push({ ...base, art: "Buchung", beschreibung: `hat die Buchung „${String(p.title)}“ geändert: ${text}` });
        break;
      }
      case "booking_removed":
        push({ ...base, art: "Buchung", beschreibung: `hat eine Buchung (${BOOKING_KINDS[String(p.kind)] ?? "Buchung"}) gelöscht` });
        break;
      case "document_added":
        push({ ...base, art: "Buchung", beschreibung: `hat ein Dokument abgelegt: ${titleIn(documentRows, p.documentId) ?? "Dokument"}` });
        break;
      case "parties_changed":
        push({ ...base, art: "Kasse", beschreibung: "hat die Haushalte der Reise überarbeitet" });
        break;
      case "expense_added":
        push({ ...base, art: "Kasse", beschreibung: `hat eine Ausgabe erfasst: ${titleIn(expenseRows, p.expenseId) ?? "Ausgabe"}${typeof p.amountCents === "number" ? `, ${euro(p.amountCents)}` : ""}` });
        break;
      case "expense_removed":
        push({ ...base, art: "Kasse", beschreibung: `hat eine Ausgabe gelöscht${typeof p.amountCents === "number" ? ` (${euro(p.amountCents)})` : ""}` });
        break;
      case "payment_noted":
        push({ ...base, art: "Kasse", beschreibung: `hat eine Ausgleichszahlung vermerkt${typeof p.amountCents === "number" ? ` (${euro(p.amountCents)})` : ""}` });
        break;
      case "leg_added": {
        const leg = legRows.find((r) => r.id === p.id);
        push({ ...base, art: "Planung", beschreibung: `hat eine Anreise eingetragen${leg ? `: ${[leg.from, leg.to].filter(Boolean).join(" → ") || leg.mode}` : ""}` });
        break;
      }
      case "room_added":
        push({ ...base, art: "Planung", beschreibung: `hat ein Zimmer eingetragen: ${roomRows.find((r) => r.id === p.id)?.name ?? "Zimmer"}` });
        break;
      case "activity_added":
        push({ ...base, art: "Planung", beschreibung: `hat eine Aktivität vorgeschlagen: ${titleIn(activityRows, p.id) ?? "Aktivität"}` });
        break;
      case "activity_response":
        push({ ...base, art: "Abstimmung", beschreibung: `hat bei der Aktivität „${String(p.title)}“ geantwortet: ${p.answer ? (VERDICT[String(p.answer)] ?? String(p.answer)) : "Antwort zurückgenommen"}`, zwischenstand: typeof p.tally === "string" ? p.tally : undefined });
        break;
      default:
        push({ ...base, art: "Sonstiges", beschreibung: `Eintrag „${ev.type}“` });
    }
  }

  for (const c of commentRows) {
    const cand = byCandidate.get(c.candidateId);
    push({ at: c.createdAt, tripId: c.tripId, userId: c.userId, art: "Kommentar", beschreibung: `hat ${cand?.title ?? "ein Angebot"} kommentiert: „${shorten(c.body.replace(/\s+/g, " ").trim())}“`, link: candidateLink(c.tripId, c.candidateId) });
  }

  for (const t of todoRows) {
    const where = listName(t.list);
    if (t.createdAt >= since && t.createdAt < now) {
      push({ at: t.createdAt, tripId: t.tripId, userId: t.createdBy, art: "To-do", beschreibung: `hat „${t.title}“ auf die ${where} gesetzt${t.dueOn ? `, fällig ${berlinDay(t.dueOn)}` : ""}${t.private ? " (privat)" : ""}`, bundle: `todo_added:${t.list}` });
    }
    if (t.done && t.doneAt && t.doneAt >= since && t.doneAt < now) {
      push({ at: t.doneAt, tripId: t.tripId, userId: t.doneBy, art: "To-do", beschreibung: `hat „${t.title}“ auf der ${where} erledigt${t.private ? " (privat)" : ""}`, bundle: `todo_done:${t.list}` });
    }
  }

  for (const m of memberRows) {
    const trip = tripOf.get(m.tripId);
    if (!trip || trip.kind === "watchlist") continue;
    // The one who made the trip is no news, nor is someone who came along with their group.
    if (m.userId === trip.createdBy && Math.abs(m.joinedAt.getTime() - trip.createdAt.getTime()) < 60_000) continue;
    if (inGroup(trip.groupId, m.userId)) continue;
    push({ at: m.joinedAt, tripId: m.tripId, userId: m.userId, art: "Mitglied", beschreibung: `ist der Reise beigetreten (${m.role === "guest" ? "als Gast" : m.role === "organizer" ? "als Organisator" : "als Mitglied"})` });
  }
  for (const g of groupPeople) {
    if (g.joinedAt < since || g.joinedAt >= now) continue;
    const group = groupInfo.find((x) => x.id === g.groupId);
    if (group && g.userId === group.createdBy && Math.abs(g.joinedAt.getTime() - group.createdAt.getTime()) < 60_000) continue;
    push({ at: g.joinedAt, tripId: null, reise: `Gruppe ${group?.name ?? ""}`.trim(), userId: g.userId, art: "Mitglied", beschreibung: "ist der Gruppe beigetreten und sieht damit alle ihre Reisen", link: null });
  }
  for (const i of inviteRows) {
    const target = i.tripId ? tripOf.get(i.tripId)?.title : `Gruppe ${groupInfo.find((g) => g.id === i.groupId)?.name ?? ""}`.trim();
    push({
      at: i.createdAt,
      tripId: i.tripId,
      reise: target,
      userId: i.createdBy,
      art: "Mitglied",
      beschreibung: `hat eine Einladung ${i.tripId ? (i.role === "guest" ? "als Gast " : "als Mitglied ") : "in die Gruppe "}erstellt, gültig bis ${berlinDateTime(i.expiresAt)}${i.maxUses > 1 ? `, für bis zu ${i.maxUses} Personen` : ""}`,
    });
  }

  // A price is news when it differs from the reading before it for the same advert, trip and stay.
  if (prices.length) {
    const sourceIds = [...new Set(prices.map((p) => p.snap.listingSourceId))];
    const earlier = await db
      .select()
      .from(priceSnapshots)
      .where(and(inArray(priceSnapshots.listingSourceId, sourceIds), lt(priceSnapshots.capturedAt, since)))
      .orderBy(desc(priceSnapshots.capturedAt))
      .limit(2000);
    const seen: (typeof priceSnapshots.$inferSelect)[] = [...earlier].reverse();
    for (const { snap, platform, listingId } of prices) {
      const same = (x: typeof snap) => x.listingSourceId === snap.listingSourceId && x.tripId === snap.tripId && x.startDate === snap.startDate && x.endDate === snap.endDate;
      const before = [...seen].reverse().find(same);
      seen.push(snap);
      if (!before) continue;
      const priceMoved = before.totalCents !== null && snap.totalCents !== null && before.totalCents !== snap.totalCents;
      const availMoved = before.available !== null && snap.available !== null && before.available !== snap.available;
      if (!priceMoved && !availMoved) continue;
      const title = byListing.get(listingId) ?? "ein Angebot";
      const stay = snap.startDate && snap.endDate ? ` für ${berlinDay(snap.startDate)} bis ${berlinDay(snap.endDate)}` : "";
      const parts = [priceMoved ? `Preis ${euro(before.totalCents!)} → ${euro(snap.totalCents!)}` : null, availMoved ? (snap.available ? "wieder verfügbar" : "nicht mehr verfügbar") : null].filter(Boolean).join(", ");
      const cid = candidateOf.get(`${snap.tripId}:${listingId}`);
      const label = `${title} (${PLATFORMS[platform] ?? platform})`;
      push({
        at: snap.capturedAt,
        tripId: snap.tripId,
        userId: snap.capturedBy,
        art: "Preis",
        beschreibung: `${label}${stay}: ${parts}`,
        link: cid ? candidateLink(snap.tripId!, cid) : undefined,
        bundle: `price:${snap.listingSourceId}`,
        price: { label, from: priceMoved ? before.totalCents : null, to: priceMoved ? snap.totalCents : null, avail: availMoved ? snap.available : null },
      });
    }
  }

  entries.sort((a, b) => b.at.getTime() - a.at.getTime());
  return { since, entries: fold(entries) };
}

/** Many ticks on one list by one person within an hour read as one line. */
function fold(entries: NewsEntry[]): NewsEntry[] {
  const out: NewsEntry[] = [];
  const used = new Set<NewsEntry>();
  for (const e of entries) {
    if (used.has(e)) continue;
    if (!e.bundle) {
      out.push(e);
      continue;
    }
    const mates = entries.filter((x) => !used.has(x) && x.bundle === e.bundle && x.reiseId === e.reiseId && x.wer === e.wer && Math.abs(x.at.getTime() - e.at.getTime()) < 3600_000);
    if (e.bundle.startsWith("price:") && mates.length >= 2) {
      // One check reads several stays of one advert: one line with the span before and after.
      for (const m of mates) used.add(m);
      const moved = mates.filter((m) => m.price?.from != null && m.price.to != null);
      const span = (v: number[]) => (Math.min(...v) === Math.max(...v) ? euro(Math.min(...v)) : `${euro(Math.min(...v))} bis ${euro(Math.max(...v))}`);
      const gone = mates.filter((m) => m.price?.avail === false).length;
      const back = mates.filter((m) => m.price?.avail === true).length;
      const parts = [
        moved.length ? `${moved.length} Zeiträume mit neuem Preis, jetzt ${span(moved.map((m) => m.price!.to!))} (vorher ${span(moved.map((m) => m.price!.from!))})` : null,
        gone ? `${gone} Zeiträume nicht mehr verfügbar` : null,
        back ? `${back} Zeiträume wieder verfügbar` : null,
      ].filter(Boolean);
      out.push({ ...e, beschreibung: `${e.price!.label}: ${parts.join(", ")}` });
      continue;
    }
    if (mates.length < 4 || e.bundle.startsWith("price:")) {
      out.push(e);
      used.add(e);
      continue;
    }
    for (const m of mates) used.add(m);
    const [kind, list] = e.bundle.split(":");
    const titles = mates.map((m) => m.beschreibung.match(/„(.+?)“/)?.[1]).filter(Boolean) as string[];
    out.push({ ...e, beschreibung: `hat ${mates.length} Einträge ${kind === "todo_done" ? "auf der" : "zur"} ${listName(list!)} ${kind === "todo_done" ? "erledigt" : "hinzugefügt"}: ${shorten(titles.join(", "), 200)}` });
  }
  return out.map(({ bundle: _b, price: _p, ...rest }) => rest as NewsEntry);
}

// ---------- reisen ----------

export async function tripOverview(db: Db, uid: string, today = berlinToday()) {
  const rows = await db
    .select({ trip: trips, role: tripMembers.role, groupName: groups.name })
    .from(tripMembers)
    .innerJoin(trips, eq(trips.id, tripMembers.tripId))
    .leftJoin(groups, eq(groups.id, trips.groupId))
    .where(and(eq(tripMembers.userId, uid), eq(trips.kind, "trip"), ne(trips.status, "archived")))
    .orderBy(asc(trips.createdAt));
  const ids = rows.map((r) => r.trip.id);
  if (!ids.length) return [];
  const [periods, members, cands] = await Promise.all([
    db.select().from(dateOptions).where(inArray(dateOptions.tripId, ids)).orderBy(asc(dateOptions.startDate)),
    db.select({ tripId: tripMembers.tripId, userId: users.id, name: users.name, role: tripMembers.role }).from(tripMembers).innerJoin(users, eq(users.id, tripMembers.userId)).where(inArray(tripMembers.tripId, ids)).orderBy(asc(tripMembers.joinedAt)),
    db.select({ id: tripListings.id, tripId: tripListings.tripId, status: tripListings.status, finalist: tripListings.finalist, title: listings.title, place: listings.place }).from(tripListings).innerJoin(listings, eq(listings.id, tripListings.listingId)).where(inArray(tripListings.tripId, ids)),
  ]);
  const candIds = cands.map((c) => c.id);
  const voteRows = candIds.length ? await db.select({ candidateId: votes.tripListingId, verdict: votes.verdict, veto: votes.veto }).from(votes).where(inArray(votes.tripListingId, candIds)) : [];
  const titleMap = new Map(cands.map((c) => [c.id, { title: c.title ?? (c.place ? `Unterkunft in ${c.place}` : "Unterkunft ohne Namen") }]));

  const out = [];
  for (const { trip, groupName } of rows) {
    const own = periods.filter((p) => p.tripId === trip.id);
    const chosen = own.find((p) => p.id === trip.decidedDateOptionId) ?? (own.length === 1 ? own[0] : undefined);
    const phase = currentPhase(trip.phase, { startDate: chosen?.startDate ?? own[0]?.startDate ?? null, endDate: chosen?.endDate ?? own[0]?.endDate ?? null }, today);
    const lastDay = chosen?.endDate ?? (own.length ? own[own.length - 1]!.endDate : trip.flexEnd);
    if (phase === "review" || phase === "archived" || (lastDay && lastDay < today && phase !== "framing" && phase !== "research")) continue;

    const zeitraum = chosen
      ? `${berlinDay(chosen.startDate)} bis ${berlinDay(chosen.endDate)}${chosen.label ? ` (${chosen.label})` : ""}`
      : own.length
        ? `noch offen zwischen ${own.map((o) => `${berlinDay(o.startDate)}–${berlinDay(o.endDate)}${o.label ? ` (${o.label})` : ""}`).join(" oder ")}`
        : trip.flexStart && trip.flexEnd
          ? `flexibel zwischen ${berlinDay(trip.flexStart)} und ${berlinDay(trip.flexEnd)}${trip.nightsMin || trip.nightsMax ? `, ${trip.nightsMin ?? "?"}–${trip.nightsMax ?? "?"} Nächte` : ""}`
          : "noch kein Zeitraum";

    const mine = cands.filter((c) => c.tripId === trip.id);
    const live = mine.filter((c) => c.status !== "rejected");
    const yes = (id: string) => voteRows.filter((v) => v.candidateId === id && v.verdict === "yes").length;
    const vetoed = (id: string) => voteRows.some((v) => v.candidateId === id && v.veto);
    let stand: string;
    if (trip.decidedCandidateId) {
      stand = `Entschieden: ${titleMap.get(trip.decidedCandidateId)?.title ?? "Unterkunft"}`;
    } else if (live.some((c) => c.finalist)) {
      const s = await pitchStanding(db, trip.id, titleMap);
      const lead = s[0];
      stand = `${live.length} ${live.length === 1 ? "Unterkunft" : "Unterkünfte"}, ${s.length} Finalisten in der Abstimmung${lead && lead.points > 0 ? `, vorn: ${lead.title} mit ${lead.points} Punkten` : ", noch keine Rangfolge abgegeben"}`;
    } else if (live.length) {
      const ranked = live.filter((c) => !vetoed(c.id)).sort((a, b) => yes(b.id) - yes(a.id) || Number(b.status === "favorite") - Number(a.status === "favorite"));
      const top = ranked[0];
      const favs = live.filter((c) => c.status === "favorite").length;
      stand = `${live.length} ${live.length === 1 ? "Unterkunft" : "Unterkünfte"}${favs ? `, ${favs} als Favorit markiert` : ""}${top && yes(top.id) > 0 ? `, Favorit ${titleMap.get(top.id)!.title} mit ${yes(top.id)} Ja-Stimme${yes(top.id) === 1 ? "" : "n"}` : ", noch keine Ja-Stimmen"}`;
    } else {
      stand = "noch keine Unterkünfte";
    }

    out.push({
      reise: trip.title,
      reiseId: trip.id,
      gruppe: groupName ?? null,
      ziel: trip.region ?? null,
      zeitraum,
      phase: PHASES[phase] ?? phase,
      reisende: `${trip.adults} Erwachsene${trip.children ? `, ${trip.children} Kinder` : ""}${trip.pets ? `, ${trip.pets} Haustier${trip.pets === 1 ? "" : "e"}` : ""}`,
      mitglieder: members.filter((m) => m.tripId === trip.id).map((m) => (m.userId === uid ? `${m.name} (du)` : m.name)),
      auswahl: stand,
      abstimmungEndet: trip.voteDeadline && !trip.decidedCandidateId ? berlinDateTime(trip.voteDeadline) : null,
      budget: trip.budgetTotalCents !== null ? euro(trip.budgetTotalCents) : null,
      link: tripLink(trip.id),
    });
  }
  return out;
}

// ---------- offene To-dos ----------

async function resolveTrip(db: Db, uid: string, reise: string | undefined | null): Promise<VisibleTrip[]> {
  const all = (await visibleTrips(db, uid)).filter((t) => t.kind === "trip");
  const q = (reise ?? "").trim().toLowerCase();
  if (!q) return all;
  const exact = all.filter((t) => t.id === q || t.title.toLowerCase() === q);
  if (exact.length) return exact;
  const loose = all.filter((t) => t.title.toLowerCase().includes(q));
  if (!loose.length) throw new ToolInputError(`Keine Reise passt zu „${reise}“. Vorhanden: ${all.map((t) => t.title).join(", ") || "keine"}.`);
  return loose;
}

export async function openTodos(db: Db, uid: string, opts: { reise?: string | null; alleListen?: boolean }, today = berlinToday()) {
  const chosen = await resolveTrip(db, uid, opts.reise);
  const ids = chosen.map((t) => t.id);
  if (!ids.length) return [];
  const archived = await db.select({ id: trips.id }).from(trips).where(and(inArray(trips.id, ids), eq(trips.status, "archived")));
  const live = ids.filter((id) => !archived.some((a) => a.id === id));
  if (!live.length) return [];
  const rows = await db
    .select()
    .from(checklistItems)
    .where(and(inArray(checklistItems.tripId, live), eq(checklistItems.done, false), or(eq(checklistItems.private, false), eq(checklistItems.createdBy, uid))))
    .orderBy(asc(checklistItems.dueOn), asc(checklistItems.position));
  const picked = opts.alleListen ? rows : rows.filter((r) => r.list !== "packing" && r.list !== "shopping");
  const names = await namesOf(db, picked.map((r) => r.assignedTo));
  const partyIds = [...new Set(picked.map((r) => r.assignedParty).filter((v): v is string => !!v))];
  const parties = partyIds.length ? await db.select({ id: tripParties.id, name: tripParties.name, memberIds: tripParties.memberIds }).from(tripParties).where(inArray(tripParties.id, partyIds)) : [];
  const title = new Map(chosen.map((t) => [t.id, t.title]));
  return picked
    .map((r) => {
      const party = parties.find((p) => p.id === r.assignedParty);
      const person = r.assignedTo ? names.get(r.assignedTo) : undefined;
      const zustaendig = person ? (r.assignedTo === uid ? `${person} (du)` : person) : party ? `Haushalt ${party.name}${party.memberIds.includes(uid) ? " (deiner)" : ""}` : null;
      return {
        reise: title.get(r.tripId)!,
        reiseId: r.tripId,
        liste: listName(r.list),
        todo: r.title,
        ...(r.quantity ? { menge: r.quantity } : {}),
        faellig: r.dueOn ? `${berlinDay(r.dueOn)} (${relativeDay(r.dueOn, today)})` : null,
        faelligAm: r.dueOn,
        zustaendig,
        deins: r.assignedTo === uid || (party?.memberIds.includes(uid) ?? false),
        privat: r.private,
        link: tripLink(r.tripId),
      };
    })
    .sort((a, b) => (a.faelligAm ?? "9999").localeCompare(b.faelligAm ?? "9999"));
}

// ---------- Fristen ----------

export async function deadlines(db: Db, uid: string, opts: { tage?: number }, today = berlinToday()) {
  const horizon = Math.max(1, Math.min(365, opts.tage ?? 30));
  const until = new Date(Date.parse(`${today}T00:00:00Z`) + horizon * 86_400_000).toISOString().slice(0, 10);
  const lookBack = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  const visible = (await visibleTrips(db, uid)).filter((t) => t.kind === "trip");
  const ids = visible.map((t) => t.id);
  if (!ids.length) return { bis: until, fristen: [] };
  const tripRows = await db.select().from(trips).where(and(inArray(trips.id, ids), ne(trips.status, "archived")));
  const live = tripRows.map((t) => t.id);
  if (!live.length) return { bis: until, fristen: [] };
  const title = new Map(tripRows.map((t) => [t.id, t.title]));

  const [bookingRows, periods, todoRows] = await Promise.all([
    db.select().from(bookings).where(and(inArray(bookings.tripId, live), ne(bookings.status, "cancelled"))),
    db.select().from(dateOptions).where(inArray(dateOptions.tripId, live)),
    db.select().from(checklistItems).where(and(inArray(checklistItems.tripId, live), eq(checklistItems.done, false), isNotNull(checklistItems.dueOn), or(eq(checklistItems.private, false), eq(checklistItems.createdBy, uid)))),
  ]);
  const payments = bookingRows.length ? await db.select().from(bookingPayments).where(and(inArray(bookingPayments.bookingId, bookingRows.map((b) => b.id)), isNull(bookingPayments.paidOn), isNotNull(bookingPayments.dueOn))) : [];

  type Item = { datum: string; uhrzeit?: string; reise: string; reiseId: string; art: string; beschreibung: string; link: string };
  const items: Item[] = [];
  const add = (day: string, tripId: string, art: string, beschreibung: string, uhrzeit?: string, overdueAllowed = true) => {
    if (day > until) return;
    if (day < today && (!overdueAllowed || day < lookBack)) return;
    items.push({ datum: day, ...(uhrzeit ? { uhrzeit } : {}), reise: title.get(tripId)!, reiseId: tripId, art, beschreibung, link: tripLink(tripId) });
  };

  for (const p of payments) {
    const b = bookingRows.find((x) => x.id === p.bookingId)!;
    add(p.dueOn!, b.tripId, "Zahlung fällig", `${p.label} für ${b.title}: ${euro(p.amountCents)}${p.refundable ? " (Kaution, kommt zurück)" : ""}`);
  }
  for (const b of bookingRows) {
    if (b.freeCancellationUntil) add(b.freeCancellationUntil, b.tripId, "Kostenlose Stornierung endet", `${b.title} ist bis zu diesem Tag kostenlos stornierbar`, undefined, false);
    if (b.startsAt && b.kind !== "accommodation") add(b.startsAt.slice(0, 10), b.tripId, `${BOOKING_KINDS[b.kind] ?? "Buchung"} beginnt`, b.title, b.startsAt.length > 10 ? b.startsAt.slice(11, 16) : undefined, false);
  }
  for (const t of tripRows) {
    if (t.voteDeadline && !t.decidedCandidateId) {
      const day = berlinToday(t.voteDeadline);
      const time = new Intl.DateTimeFormat("de-DE", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(t.voteDeadline);
      add(day, t.id, "Abstimmung endet", "Bis dahin sollten alle abgestimmt haben", time, false);
    }
    const own = periods.filter((p) => p.tripId === t.id);
    const chosen = own.find((p) => p.id === t.decidedDateOptionId) ?? (own.length === 1 ? own[0] : undefined);
    if (chosen) {
      add(chosen.startDate, t.id, "Anreise", `Beginn der Reise${chosen.label ? ` (${chosen.label})` : ""}`, undefined, false);
      add(chosen.endDate, t.id, "Abreise", "Ende der Reise", undefined, false);
    }
  }
  const names = await namesOf(db, todoRows.map((r) => r.assignedTo));
  for (const r of todoRows) {
    const person = r.assignedTo ? names.get(r.assignedTo) : undefined;
    add(r.dueOn!, r.tripId, "To-do fällig", `${r.title} (${listName(r.list)})${person ? `, zuständig: ${r.assignedTo === uid ? `${person} (du)` : person}` : ""}`);
  }

  items.sort((a, b) => a.datum.localeCompare(b.datum) || (a.uhrzeit ?? "").localeCompare(b.uhrzeit ?? ""));
  return {
    bis: until,
    fristen: items.map((i) => ({ ...i, wann: `${berlinDay(i.datum)}${i.uhrzeit ? `, ${i.uhrzeit} Uhr` : ""} (${relativeDay(i.datum, today)})` })),
  };
}
