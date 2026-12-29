import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dateOptions, listings, listingSources, priceSnapshots, tripListings, trips } from "../db/schema.js";
import { extractBlocks, joinPhotos, profileFromBlocks, sameIn, type PageOffer } from "./blocks.js";
import { positionFitsCountry } from "./country.js";
import type { Extractor, ReviewSummarizer } from "./extract.js";
import { looksBlocked, UnsafeUrlError, type PageFetcher } from "./fetch.js";
import { emptyProfile, fillPercent, mergeProfiles, type Profile } from "./profile.js";
import { analyzeLink, carriesStay, embeddedTarget, isLoginPage, nightsBetween, personsAsked, urlForStay, urlForWindow, type LinkInfo } from "./url.js";

const APPROXIMATE_POSITION = new Set(["airbnb", "vrbo"]);
/** A title a security check left behind in place of the advert's own. */
const SECURITY_CHECK_TITLE = /Bot oder Mensch|Bot or human|Just a moment|Access Denied|Sicherheitsüberprüfung/i;

export interface ImportDeps {
  db: Db;
  fetcher: PageFetcher;
  extractor: Extractor;
  /** Writes one summary over the reviews of several platforms. Without it the first source's summary stays. */
  summarizer?: ReviewSummarizer | null;
}

export interface StartedImport {
  candidateId: string;
  listingId: string;
  sourceId: string;
  link: LinkInfo;
  /** True when the listing was already known and is reused. */
  duplicate: boolean;
}

/** Resolve app short links to the advert they point at. */
export async function resolveLink(raw: string, fetcher: PageFetcher): Promise<LinkInfo> {
  let info = analyzeLink(raw);
  if (!info.isShortLink) return info;
  const embedded = embeddedTarget(new URL(raw.trim()));
  if (embedded) return analyzeLink(embedded);
  const page = await fetcher(raw.trim());
  // The last hop that is a real web page is the advert; later hops may lead to an app store.
  for (const candidate of [page.finalUrl, ...page.redirects.toReversed()]) {
    info = analyzeLink(candidate);
    if (!info.isShortLink && info.platform !== "other") return info;
    // A hop on the way may carry the target itself, as Holidu's link service does.
    const carried = embeddedTarget(new URL(candidate));
    if (carried) {
      const target = analyzeLink(carried);
      if (!target.isShortLink && target.platform !== "other") return target;
    }
  }
  return analyzeLink(page.finalUrl);
}

/**
 * A source that came in through a short link nobody could resolve at the time sits there as an unknown
 * platform. Once the link resolves, the source takes its real platform, number and address, so prices can be asked.
 */
export async function settleSource<S extends { id: string; listingId: string; platform: string; url: string; externalId: string | null; canonicalUrl: string }>(db: Db, fetcher: PageFetcher, source: S, /** The address the device ended up on, when it opened the link. */ opened?: string): Promise<S> {
  try {
    if (source.platform !== "other" || !analyzeLink(source.url).isShortLink) return source;
    // Where the device landed says it best: some short links lead on only by script, which the server does not run.
    const seen = opened ? analyzeLink(opened) : null;
    const link = seen && !seen.isShortLink && seen.platform !== "other" ? seen : await resolveLink(source.url, fetcher);
    if (link.platform === "other") return source;
    const [taken] = await db.select({ id: listingSources.id }).from(listingSources).where(and(eq(listingSources.platform, link.platform), eq(listingSources.externalId, link.externalId))).limit(1);
    if (taken) return source;
    await db.update(listingSources).set({ platform: link.platform, externalId: link.externalId, canonicalUrl: link.canonicalUrl }).where(eq(listingSources.id, source.id));
    await db.update(listings).set({ kind: link.kind }).where(eq(listings.id, source.listingId));
    return { ...source, platform: link.platform, externalId: link.externalId, canonicalUrl: link.canonicalUrl };
  } catch {
    return source;
  }
}

/** The reviews of two readings of one source, each once: the newer reading leads. */
export function joinReviews<R extends { text?: string | null; author?: string | null }>(newer: R[], older: R[], limit = 200): R[] {
  const key = (r: R) => `${(r.author ?? "").trim().toLowerCase()}|${(r.text ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80)}`;
  const seen = new Set(newer.map(key));
  return [...newer, ...older.filter((r) => !seen.has(key(r)) && seen.add(key(r)))].slice(0, limit);
}

function seedProfile(link: LinkInfo): Profile {
  const profile = emptyProfile(link.kind);
  const s = link.stay;
  // A search window says when the trip may happen, not how long it lasts.
  if (!link.searchWindow) {
    profile.price.startDate = s.startDate;
    profile.price.endDate = link.priceHint?.endDate ?? s.endDate;
    profile.price.nights = link.priceHint?.nights ?? s.nights;
  }
  profile.price.persons = s.adults !== null ? s.adults + (s.children ?? 0) : null;
  if (link.priceHint) {
    profile.price.totalEur = link.priceHint.totalEur;
    profile.price.kind = "total";
    profile.uncertain.push("price.totalEur");
    if (link.priceHint.nonRefundable) profile.cancellation = "Laut Link ein nicht erstattbarer Tarif.";
  }
  profile.warnings = [...link.warnings];
  return profile;
}

/**
 * Register a shared link in a trip. Returns at once; reading the page happens
 * in `processImport`, so the candidate is visible to everyone immediately.
 */
/** The link leads to a sign-in page instead of an advert. */
export class LoginPageError extends Error {
  override name = "LoginPageError";
}

export async function startImport(deps: ImportDeps, input: { tripId: string; userId: string; url: string }): Promise<StartedImport> {
  const link = await resolveLink(input.url, deps.fetcher);
  if (isLoginPage(link.canonicalUrl)) throw new LoginPageError();
  const { db } = deps;

  const [existing] = await db
    .select()
    .from(listingSources)
    .where(and(eq(listingSources.platform, link.platform), eq(listingSources.externalId, link.externalId)))
    .limit(1);

  let listingId: string;
  let sourceId: string;
  if (existing) {
    listingId = existing.listingId;
    sourceId = existing.id;
  } else {
    const profile = seedProfile(link);
    const [listing] = await db
      .insert(listings)
      .values({ kind: link.kind, profile, fillPercent: fillPercent(profile) })
      .returning({ id: listings.id });
    listingId = listing!.id;
    const [source] = await db
      .insert(listingSources)
      .values({ listingId, platform: link.platform, externalId: link.externalId, url: input.url.trim(), canonicalUrl: link.canonicalUrl, provenance: { stay: "Link" } })
      .returning({ id: listingSources.id });
    sourceId = source!.id;
    if (link.priceHint) {
      // The link alone already carries a price; keep it even if the page turns out to be blocked.
      await db.insert(priceSnapshots).values({
        listingSourceId: sourceId,
        startDate: profile.price.startDate,
        endDate: profile.price.endDate,
        nights: profile.price.nights,
        persons: profile.price.persons,
        totalCents: Math.round(link.priceHint.totalEur * 100),
        kind: "total",
        capture: "import",
        capturedBy: input.userId,
      });
    }
  }

  const [already] = await db
    .select({ id: tripListings.id })
    .from(tripListings)
    .where(and(eq(tripListings.tripId, input.tripId), eq(tripListings.listingId, listingId)))
    .limit(1);
  if (already) return { candidateId: already.id, listingId, sourceId, link, duplicate: true };

  const [candidate] = await db
    .insert(tripListings)
    .values({ tripId: input.tripId, listingId, addedBy: input.userId, importStatus: "pending" })
    .returning({ id: tripListings.id });
  return { candidateId: candidate!.id, listingId, sourceId, link, duplicate: false };
}

export interface Window {
  flexStart: string | null;
  flexEnd: string | null;
  nightsMin: number | null;
  nightsMax: number | null;
  /** The length the group would like best. */
  nightsPreferred?: number | null;
}

/**
 * Which of several bookable stays speaks for an advert. Without a wish for a length the cheapest night wins.
 * With one, the cheapest stay of that length does, unless a longer one costs at least a tenth less by the night.
 * Where the wished length is not to be had, the nearest length is taken: the platform sells only weeks, or asks for more nights.
 */
export function chooseStay<S>(stays: S[], nightsOf: (s: S) => number | null, perNightOf: (s: S) => number, preferred: number | null | undefined): { stay: S; why: "cheapest" | "preferred" | "cheaper_longer" | "nearest" } | null {
  const usable = stays.filter((s) => nightsOf(s) !== null);
  const cheapest = (list: S[]) => [...list].sort((a, b) => perNightOf(a) - perNightOf(b))[0];
  if (!usable.length) return null;
  if (!preferred) return { stay: cheapest(usable)!, why: "cheapest" };
  const wished = cheapest(usable.filter((s) => nightsOf(s) === preferred));
  if (wished) {
    const longer = cheapest(usable.filter((s) => nightsOf(s)! > preferred));
    if (longer && perNightOf(longer) <= 0.9 * perNightOf(wished)) return { stay: longer, why: "cheaper_longer" };
    return { stay: wished, why: "preferred" };
  }
  const gap = Math.min(...usable.map((s) => Math.abs(nightsOf(s)! - preferred)));
  return { stay: cheapest(usable.filter((s) => Math.abs(nightsOf(s)! - preferred) === gap))!, why: "nearest" };
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Whether a stay lies inside the trip's window of possible dates and is as long as the trip may be. */
export function inWindow(w: Window, startDate: string | null, endDate: string | null): boolean {
  if (!w.flexStart || !w.flexEnd || !startDate || !endDate || endDate <= startDate) return false;
  const nights = nightsBetween(startDate, endDate);
  if (nights === null) return false;
  return startDate >= w.flexStart && endDate <= w.flexEnd && nights >= (w.nightsMin ?? 1) && nights <= (w.nightsMax ?? 366);
}

/**
 * The stay a trip asks about: dates named for this one look, else the chosen period, else the earliest one.
 * A trip with only a window is asked about its middle length from the first possible day.
 */
export async function tripStay(db: Db, tripId: string, dateOptionId?: string | null, dates?: { startDate: string; endDate: string } | null) {
  const [trip] = await db.select().from(trips).where(eq(trips.id, tripId)).limit(1);
  const all = await db.select().from(dateOptions).where(eq(dateOptions.tripId, tripId)).orderBy(asc(dateOptions.startDate));
  let option: { id: string | null; startDate: string; endDate: string } | undefined = dates ? { id: all.find((o) => o.startDate === dates.startDate && o.endDate === dates.endDate)?.id ?? null, ...dates } : ((dateOptionId ? all.find((o) => o.id === dateOptionId) : undefined) ?? all[0]);
  if (!option && trip?.flexStart && trip.flexEnd) {
    const room = nightsBetween(trip.flexStart, trip.flexEnd) ?? 0;
    const wish = trip.nightsPreferred ?? Math.round(((trip.nightsMin ?? room) + (trip.nightsMax ?? trip.nightsMin ?? room)) / 2);
    const nights = Math.max(1, Math.min(room, wish));
    if (room > 0) option = { id: null, startDate: trip.flexStart, endDate: addDays(trip.flexStart, nights) };
  }
  return {
    dateOptionId: option?.id ?? null,
    startDate: option?.startDate ?? null,
    endDate: option?.endDate ?? null,
    window: { flexStart: trip?.flexStart ?? null, flexEnd: trip?.flexEnd ?? null, nightsMin: trip?.nightsMin ?? null, nightsMax: trip?.nightsMax ?? null, nightsPreferred: trip?.nightsPreferred ?? null } as Window,
    adults: trip?.adults ?? null,
    children: trip?.children ?? null,
    households: trip?.households ?? null,
  };
}

/**
 * Read the page and fill the profile. `html` is page content captured on the
 * user's device; without it the server fetches the page itself.
 */
export async function processImport(
  deps: ImportDeps,
  input: { candidateId: string; listingId: string; sourceId: string; link: LinkInfo; tripId: string; userId: string; html?: string; /** The device opened the page for the trip's own dates and party. */ forTrip?: boolean; /** Which of the trip's periods is asked about; the earliest when left out. */ dateOptionId?: string | null; /** Dates asked about in this one look, inside the trip's window. */ dates?: { startDate: string; endDate: string } | null; /** The address the device had open, for diagnosis. */ openedUrl?: string },
): Promise<void> {
  const { db } = deps;
  const sources = await db.select().from(listingSources).where(eq(listingSources.listingId, input.listingId)).orderBy(asc(listingSources.createdAt));
  // The link an advert was shared with leads. Further sources of the same property only add to it.
  const secondary = sources.length > 0 && sources[0]!.id !== input.sourceId;
  const setCandidate = async (values: { importStatus: "ready" | "partial" | "failed"; importNote: string | null }) => {
    if (secondary) return;
    await db.update(tripListings).set(values).where(eq(tripListings.id, input.candidateId));
  };

  try {
    let stay = await tripStay(db, input.tripId, input.dateOptionId, input.dates);
    // The link was shared with dates that fit the trip's window: somebody picked them because the house is free then.
    // They are what this look is about, unless a period was named.
    const picked = input.link.stay;
    // A trip with only a window, and a platform that shows every stay inside it on one page: that page is the look.
    const windowUrl = !input.dates && !input.dateOptionId && stay.dateOptionId === null ? urlForWindow(input.link, stay.window) : null;
    if (!windowUrl && !input.dates && !input.dateOptionId && !input.link.searchWindow && picked.startDate && picked.endDate && inWindow(stay.window, picked.startDate, picked.endDate)) {
      stay = await tripStay(db, input.tripId, null, { startDate: picked.startDate, endDate: picked.endDate });
    }
    const fromDevice = input.html !== undefined;
    let html = input.html ?? "";
    // The device's word only counts where a link can carry the trip's dates; otherwise it opened the undated page.
    let priceBelongsToTrip =
      fromDevice && input.forTrip === true && carriesStay(input.link, stay);

    if (!fromDevice) {
      // Ask for the trip's dates and party, so the price on the page is the one that matters.
      const target = windowUrl ?? urlForStay(input.link, stay);
      priceBelongsToTrip = windowUrl !== null || carriesStay(input.link, stay);
      const page = await deps.fetcher(target);
      const refused = page.blocked || page.status >= 400 || page.html.length < 500;
      await db.update(listingSources).set({ lastFetchedAt: new Date(), fetchNote: refused ? "blocked" : `http ${page.status}` }).where(eq(listingSources.id, input.sourceId));
      if (refused) {
        await setCandidate({
          importStatus: "partial",
          importNote: "Die Plattform lässt den Abruf vom Server nicht zu. Öffne das Angebot in der App, dann werden die Details auf deinem Gerät ausgelesen.",
        });
        return;
      }
      html = page.html;
    }

    if (fromDevice && input.forTrip && input.openedUrl && stay.startDate) {
      // Whether the page was open for the trip's dates; only that, never the address itself.
      const [y, m, d] = stay.startDate.split("-");
      const dated = input.openedUrl.includes(stay.startDate) || input.openedUrl.includes(`${d}-${m}-${y}`);
      console.info(`import ${input.link.platform}/${input.link.externalId}: opened address ${dated ? "carries" : "does not carry"} the trip's arrival date`);
    }
    if (fromDevice && looksBlocked(200, html)) {
      // The platform showed the device a "bot or human?" check instead of the advert. Nothing of it is the property's.
      console.warn(`import ${input.link.platform}/${input.link.externalId}: device sent a security check page (${html.length} bytes), nothing taken over`);
      return;
    }
    const blocks = extractBlocks(html);
    if (isLoginPage(input.openedUrl ?? "") || (input.link.platform === "other" && isLoginPage(input.link.canonicalUrl))) {
      // A sign-in page is nobody's advert: nothing of it is taken over.
      console.warn(`import ${input.link.platform}/${input.link.externalId}: page is a sign-in page, nothing taken over`);
      await setCandidate({ importStatus: "failed", importNote: "Der Link führt auf eine Anmeldeseite statt auf das Angebot. Bitte das Angebot von der Angebotsseite der Plattform aus neu teilen." });
      return;
    }
    // Shape of what arrived, for diagnosis; never content.
    console.info(
      `import ${input.link.platform}/${input.link.externalId}${secondary ? " (further source)" : ""}: ${fromDevice ? "device" : "server"} html ${html.length} bytes, json-ld ${blocks.jsonLd.length}, state [${Object.keys(blocks.state).join(",")}], text ${blocks.text.length}, photos ${blocks.photos.length}, reviews ${blocks.reviews.length}, captured ${blocks.captured.total} marked ${blocks.captured.marked}, review blocks ${blocks.capturedReviews.length}`,
    );
    // Stays the page lists itself, with dates and total, need no reading between the lines.
    const inside = priceBelongsToTrip ? (blocks.offers ?? []).filter((o) => inWindow(stay.window, o.startDate, o.endDate)) : [];
    const perNight = (o: PageOffer) => o.totalEur / (nightsBetween(o.startDate, o.endDate) ?? 1);
    let fixed: PageOffer | null = null;
    // Whether the page spans the whole window, so that no single price on it is the one for the stay asked about.
    let spansWindow = false;
    if (windowUrl) {
      const same = (opened: string) => {
        try {
          const [a, b] = [new URL(opened).searchParams, new URL(windowUrl).searchParams];
          return ["departureDate", "returnDate", "days"].every((k) => a.get(k) === b.get(k));
        } catch {
          return false;
        }
      };
      spansWindow = !fromDevice || (input.openedUrl !== undefined && same(input.openedUrl));
      // By the night, as stays of different length compare; the length the group wishes for comes first.
      fixed = chooseStay(inside, (o) => nightsBetween(o.startDate, o.endDate), perNight, stay.window.nightsPreferred)?.stay ?? null;
      if (fixed) stay = await tripStay(db, input.tripId, null, { startDate: fixed.startDate, endDate: fixed.endDate });
    } else if (priceBelongsToTrip) {
      fixed = (blocks.offers ?? []).find((o) => o.startDate === stay.startDate && o.endDate === stay.endDate) ?? null;
    }
    const others = inside.filter((o) => o.startDate !== stay.startDate || o.endDate !== stay.endDate);
    if (blocks.offers?.length) console.info(`import ${input.link.platform}/${input.link.externalId}: page lists ${blocks.offers.length} dated stays, ${inside.length} inside the trip's window${fixed ? ", one taken as the price" : ""}`);
    const { profile: baseline, provenance } = profileFromBlocks(blocks, input.link.kind);
    const read = () => deps.extractor({ blocks, link: input.link, baseline, ...(priceBelongsToTrip ? { requestedFor: stay } : {}) });
    let { profile: extracted, note } = await read();
    // The same page has been seen to give a price on one reading and nothing on the next.
    // A look for the trip that comes back empty is therefore read once more before it counts as empty.
    if (fixed) {
      extracted.price.totalEur = fixed.totalEur;
      extracted.price.kind = "total";
      extracted.price.rangeMaxEur = null;
      extracted.price.available = true;
    } else if (spansWindow && priceBelongsToTrip) {
      // A page over the whole window with no stay to be made out: whatever amount was read belongs to no stay.
      extracted.price.totalEur = null;
      extracted.price.kind = null;
      extracted.price.rangeMaxEur = null;
      extracted.price.available = null;
    } else if (priceBelongsToTrip && extracted.price.totalEur === null && extracted.price.available === null) {
      console.info(`import ${input.link.platform}/${input.link.externalId}: no price and no availability for the trip, reading once more`);
      const second = await read();
      if (second.profile.price.totalEur !== null || second.profile.price.available !== null) ({ profile: extracted, note } = second);
    } else if (priceBelongsToTrip && extracted.price.available === false) {
      // "Not to be had" takes an advert out of the running, and pages that list several offers have been read
      // as sold out when only one of them was. It counts only when a second reading says the same.
      console.info(`import ${input.link.platform}/${input.link.externalId}: read as not available for the trip, reading once more`);
      const second = await read();
      if (second.profile.price.available !== false) ({ profile: extracted, note } = second);
    }
    // A total on a page that was opened for the trip's dates is an offer for them, even where nothing says so in words.
    if (priceBelongsToTrip && extracted.price.available === null && extracted.price.totalEur !== null && extracted.price.kind === "total") extracted.price.available = true;

    const [current] = await db.select().from(listings).where(eq(listings.id, input.listingId)).limit(1);
    const before = current?.profile ?? emptyProfile(input.link.kind);
    const readBefore = sources.find((x) => x.id === input.sourceId)?.extract != null && Boolean(before.title) && !SECURITY_CHECK_TITLE.test(before.title ?? "");
    const checkOnly = !secondary && fromDevice && priceBelongsToTrip && readBefore;
    let profile: Profile;
    // The price this source showed. For the leading source it is the profile's own.
    let price: Profile["price"];
    if (secondary) {
      // Fill gaps only. Name, text, hints, pictures and price stay those of the advert that was shared.
      const { title: _t, summary: _s, highlights: _h, warnings: _w, price: _p, reviews: _r, reviewSummary: _rs, uncertain: _u, coverImageUrl: _c, ...facts } = extracted;
      profile = mergeProfiles(before, before.photos.length ? { ...facts, photos: [] } : facts);
      price = structuredClone(extracted.price);
    } else if (checkOnly) {
      // A look at price and availability for the trip. The page may show less, or something else, than the
      // full reading did; name, text, pictures and facts stay as they are.
      profile = structuredClone(before);
      profile.price = mergeProfiles(before, extracted, true).price;
      price = profile.price;
    } else {
      // What was read from the page replaces what was only seeded from the link.
      profile = mergeProfiles(before, extracted, true);
      // How many pictures a reading brings depends on how far the gallery was opened on the device.
      // A thinner reading must not shrink what an earlier one collected.
      // So the two are put together: sharper renditions and newly seen pictures come in, nothing is lost.
      if (before.photos.length && profile.photos.length) {
        const joined = joinPhotos(profile.photos, before.photos);
        console.info(`import ${input.link.platform}/${input.link.externalId}: ${profile.photos.length} new and ${before.photos.length} earlier photos make ${joined.length}`);
        profile.photos = joined;
        const cover = profile.coverImageUrl ?? before.coverImageUrl;
        profile.coverImageUrl = (cover && sameIn(cover, joined)) || joined[0]?.url || cover;
      } else if (before.photos.length) {
        profile.photos = before.photos;
        profile.coverImageUrl = before.coverImageUrl ?? profile.coverImageUrl;
      }
      price = profile.price;
    }
    if (priceBelongsToTrip) {
      // Only what this very page showed is the trip's price. An amount an earlier reading or the shared
      // link left behind is for other dates and must not be carried over under the trip's.
      // A general "from" price is no price for the trip's dates.
      price.totalEur = fromDevice && extracted.price.kind === "from" ? null : extracted.price.totalEur;
      price.kind = fromDevice && extracted.price.kind === "from" ? null : extracted.price.kind;
      price.rangeMaxEur = extracted.price.rangeMaxEur;
      // The page was asked for the trip's dates and party, so whatever price it showed belongs to those,
      // not to what the sharer had selected in the link.
      price.startDate = stay.startDate;
      price.endDate = stay.endDate;
      price.nights = nightsBetween(stay.startDate, stay.endDate);
      price.persons = personsAsked(input.link, stay) ?? price.persons;
    }
    if (input.link.searchWindow && !fromDevice && !priceBelongsToTrip) {
      // Whatever was read, a window of possible dates is not a stay.
      price.startDate = null;
      price.endDate = null;
      price.nights = null;
    }
    price.nights ??= nightsBetween(price.startDate, price.endDate);
    // What this reading said about availability counts, also when it said nothing: an old "booked out" must not linger.
    price.available = extracted.price.available;
    // A stay that cannot be booked has no price; whatever figure the page still showed is for other dates.
    if (price.available === false) price.totalEur = null;
    if (!secondary && !checkOnly) {
      // Hints from the link itself (one guest only, contradictory dates) stay visible next to what the page showed.
      // Not when the page was read for the trip itself: then the sharer's guest count and dates are beside the point.
      const fromLink = priceBelongsToTrip ? before.warnings.filter((w) => !input.link.warnings.includes(w)) : before.warnings;
      profile.warnings = [...new Set([...extracted.warnings, ...fromLink])].slice(0, 5);
    }

    // A position outside the advert's own country is somebody else's: the visitor's, or the server's.
    if (profile.lat !== null && profile.lon !== null && !positionFitsCountry(profile.lat, profile.lon, profile.country)) {
      console.warn(`import ${input.link.platform}/${input.link.externalId}: position dropped, it lies outside ${profile.country}`);
      profile.lat = null;
      profile.lon = null;
      profile.uncertain = profile.uncertain.filter((u) => u !== "lat" && u !== "lon");
    }
    // These platforms show the neighbourhood, not the house, until someone has booked.
    if (!secondary && profile.lat !== null && APPROXIMATE_POSITION.has(input.link.platform)) profile.uncertain = [...new Set([...profile.uncertain, "lat", "lon"])];

    // Reviews are kept per source and put together anew each time, so reading one platform again
    // never loses what another one said.
    // A reading that brought no reviews (the server sees far less of some pages than the device) must not
    // wipe the ones an earlier reading of the same source found.
    const earlier = sources.find((s) => s.id === input.sourceId)?.extract;
    const own = {
      title: checkOnly ? (earlier?.title ?? extracted.title) : extracted.title,
      rating: checkOnly ? (earlier?.rating ?? extracted.rating) : extracted.rating,
      // Nor must a thinner reading: what an earlier one found and this one did not stays as well.
      reviews: joinReviews(extracted.reviews, earlier?.reviews ?? []),
      // A summary resting on fewer reviews than the one before (a quick look at the page) does not replace it.
      reviewSummary:
        extracted.reviewSummary.summary && (extracted.reviewSummary.basedOn ?? 0) >= (earlier?.reviewSummary.summary ? (earlier.reviewSummary.basedOn ?? 0) : 0)
          ? extracted.reviewSummary
          : (earlier?.reviewSummary ?? extracted.reviewSummary),
    };
    const perSource = sources.map((s, i) => {
      if (s.id === input.sourceId) return { platform: s.platform, extract: own };
      if (s.extract) return { platform: s.platform, extract: s.extract };
      // Read before sources kept their own share: what the profile holds belongs to the leading source.
      return { platform: s.platform, extract: i === 0 ? { title: before.title, rating: before.rating, reviews: before.reviews.filter((r) => !r.platform || r.platform === s.platform), reviewSummary: before.reviewSummary } : null };
    });
    profile.reviews = perSource.flatMap((s) => (s.extract?.reviews ?? []).map((r) => ({ ...r, platform: s.platform }))).slice(0, 400);
    const told = perSource.filter((s) => s.extract?.reviewSummary.summary || s.extract?.reviews.length);
    const leading = perSource[0]?.extract?.reviewSummary;
    profile.reviewSummary = leading?.summary ? leading : (told[0]?.extract?.reviewSummary ?? profile.reviewSummary);
    if (told.length > 1 && deps.summarizer) {
      const overall = await deps.summarizer(told.map((s) => ({ platform: s.platform, rating: s.extract!.rating, summary: s.extract!.reviewSummary, reviews: s.extract!.reviews }))).catch((err: unknown) => {
        console.warn(`reviews: no joint summary for ${input.link.platform}/${input.link.externalId}: ${err instanceof Error ? err.name : "error"}`);
        return null;
      });
      if (overall?.summary) profile.reviewSummary = overall;
    }

    await db
      .update(listings)
      .set({
        profile,
        title: profile.title,
        place: profile.place,
        country: profile.country,
        lat: profile.lat,
        lon: profile.lon,
        coverImageUrl: profile.coverImageUrl,
        fillPercent: fillPercent(profile),
        updatedAt: new Date(),
      })
      .where(eq(listings.id, input.listingId));
    await db
      .update(listingSources)
      .set({ extract: own, provenance: { ...provenance, stay: "Link", details: fromDevice ? "Auf dem Gerät ausgelesen" : "Abruf vom Server" }, ...(fromDevice ? { fetchNote: "device" } : {}) })
      .where(eq(listingSources.id, input.sourceId));

    // A price belongs to the trip only if it is for one of the trip's periods. A price that merely
    // came along with a shared link for other dates stays unassigned, even when the device sent the page.
    const options = await db.select().from(dateOptions).where(eq(dateOptions.tripId, input.tripId));
    // With a window of possible dates, a price for any stay inside it is one for the trip: the dates somebody
    // picked on the platform because the house was free then come along with the shared link.
    // Not so for a page that was not opened for the trip and only named a "from" price or a range, or whose link
    // spans a search window: the dates it stands beside are left over from an earlier look, the amount is not theirs.
    const loose = !priceBelongsToTrip && (price.kind === "from" || price.kind === "range" || input.link.searchWindow);
    const forTrip = priceBelongsToTrip || (!loose && (options.some((o) => o.startDate === price.startDate && o.endDate === price.endDate) || inWindow(stay.window, price.startDate, price.endDate)));
    const totalCents = price.totalEur !== null ? Math.round(price.totalEur * 100) : null;
    if (others.length) {
      // Every further stay the page listed inside the window is known for the trip as well, each as a price of its own.
      const seen = await db.select().from(priceSnapshots).where(and(eq(priceSnapshots.listingSourceId, input.sourceId), eq(priceSnapshots.tripId, input.tripId))).orderBy(desc(priceSnapshots.capturedAt));
      const fresh = [];
      const again: string[] = [];
      for (const o of others) {
        const last = seen.find((x) => x.startDate === o.startDate && x.endDate === o.endDate);
        const cents = Math.round(o.totalEur * 100);
        if (last && last.totalCents === cents && last.available === true && last.kind === "total") again.push(last.id);
        else fresh.push({ listingSourceId: input.sourceId, tripId: input.tripId, startDate: o.startDate, endDate: o.endDate, nights: nightsBetween(o.startDate, o.endDate), persons: personsAsked(input.link, stay), totalCents: cents, kind: "total" as const, available: true, capture: fromDevice ? ("device" as const) : ("import" as const), capturedBy: input.userId });
      }
      if (fresh.length) await db.insert(priceSnapshots).values(fresh);
      if (again.length) await db.update(priceSnapshots).set({ confirmedAt: new Date() }).where(inArray(priceSnapshots.id, again));
    }
    const [latest] = await db.select().from(priceSnapshots).where(eq(priceSnapshots.listingSourceId, input.sourceId)).orderBy(desc(priceSnapshots.capturedAt)).limit(1);
    const unchanged =
      latest !== undefined &&
      latest.totalCents === totalCents &&
      latest.startDate === price.startDate &&
      latest.endDate === price.endDate &&
      latest.kind === (price.kind ?? "total") &&
      latest.available === price.available &&
      (latest.tripId === input.tripId) === forTrip;
    // Reading the same price again is not a new observation.
    // A look for the trip that found neither price nor answer is recorded too, so the list can say that the last look came back empty.
    if ((totalCents !== null || price.available === false || priceBelongsToTrip) && !unchanged) {
      await db.insert(priceSnapshots).values({
        listingSourceId: input.sourceId,
        tripId: forTrip ? input.tripId : null,
        startDate: price.startDate,
        endDate: price.endDate,
        nights: price.nights,
        persons: price.persons,
        totalCents,
        rangeMaxCents: price.rangeMaxEur !== null ? Math.round(price.rangeMaxEur * 100) : null,
        kind: price.kind ?? "total",
        available: price.available,
        breakdown: price.extraCosts.map((c) => ({ item: c.item, amountCents: c.amountEur !== null ? Math.round(c.amountEur * 100) : null })),
        capture: fromDevice ? "device" : "import",
        capturedBy: input.userId,
      });
    }

    else if (unchanged) await db.update(priceSnapshots).set({ confirmedAt: new Date() }).where(eq(priceSnapshots.id, latest!.id));

    await setCandidate({ importStatus: note ? "partial" : "ready", importNote: note });
  } catch (err) {
    const note =
      err instanceof UnsafeUrlError
        ? "Dieser Link kann nicht abgerufen werden."
        : "Beim Auslesen ist ein Fehler aufgetreten. Die Angaben lassen sich von Hand ergänzen.";
    await setCandidate({ importStatus: "failed", importNote: note });
    if (secondary) await db.update(listingSources).set({ fetchNote: "failed" }).where(eq(listingSources.id, input.sourceId));
    if (!(err instanceof UnsafeUrlError)) throw err;
  }
}

/** Runs imports in the background and lets tests wait for them. */
export class ImportQueue {
  private running = new Set<Promise<void>>();
  constructor(private onError: (err: unknown) => void) {}

  push(job: () => Promise<void>): void {
    const p = job()
      .catch(this.onError)
      .finally(() => this.running.delete(p));
    this.running.add(p);
  }

  async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running);
  }
}
