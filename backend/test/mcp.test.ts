import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { listingSources, priceSnapshots, tripListings } from "../src/db/schema.js";
import { createConnectorKey } from "../src/mcp/oauth.js";
import { parseSince } from "../src/mcp/feed.js";
import { testApp } from "./helpers.js";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

async function setup() {
  const t = await testApp();
  const owner = await t.bootstrap("Kristian");
  const created = await t.call("POST", "/trips", owner, { title: "Pfingsten 2027", region: "Dänemark", adults: 4, children: 2, dateOptions: [{ label: "Pfingstferien", startDate: "2027-05-15", endDate: "2027-05-22" }] });
  const tripId = created.body.trip.id as string;
  const invite = await t.call("POST", `/trips/${tripId}/invites`, owner, { role: "member" });
  const sophia = (await t.call("POST", `/auth/invites/${invite.body.token}/accept`, null, { name: "Sophia" })).body.token as string;
  const me = (await t.call("GET", "/me", owner)).body.user.id as string;
  return { ...t, owner, sophia, tripId, me, inviteToken: invite.body.token as string };
}

/** The whole sign-in as claude.ai goes through it: register, authorise with the key, swap the code. */
async function connect(s: Awaited<ReturnType<typeof setup>>, key: string) {
  const reg = await s.app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [CALLBACK], client_name: "Claude", token_endpoint_auth_method: "none" } });
  expect(reg.statusCode).toBe(201);
  const clientId = reg.json().client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = { client_id: clientId, redirect_uri: CALLBACK, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "xyz" };
  const page = await s.app.inject({ method: "GET", url: `/oauth/authorize?${new URLSearchParams(params)}` });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain("nur lesen");
  const form = await s.app.inject({ method: "POST", url: "/oauth/authorize", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ ...params, key }).toString() });
  expect(form.statusCode).toBe(302);
  const location = new URL(form.headers.location as string);
  expect(location.origin + location.pathname).toBe(CALLBACK);
  expect(location.searchParams.get("state")).toBe("xyz");
  const code = location.searchParams.get("code")!;
  const token = await s.app.inject({ method: "POST", url: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CALLBACK }).toString() });
  expect(token.statusCode).toBe(200);
  return { clientId, code, verifier, access: token.json().access_token as string, refresh: token.json().refresh_token as string };
}

async function rpc(s: Awaited<ReturnType<typeof setup>>, token: string | null, method: string, params: Record<string, unknown> = {}) {
  const res = await s.app.inject({ method: "POST", url: "/mcp", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method, params } });
  return { status: res.statusCode, headers: res.headers, body: res.body ? res.json() : null };
}
const tool = async (s: Awaited<ReturnType<typeof setup>>, token: string, name: string, args: Record<string, unknown> = {}) => (await rpc(s, token, "tools/call", { name, arguments: args })).body.result;

describe("connector sign-in", () => {
  it("publishes the OAuth metadata and asks for a token on /mcp", async () => {
    const s = await setup();
    const meta = await s.call("GET", "/.well-known/oauth-protected-resource/mcp");
    expect(meta.body).toMatchObject({ resource: "https://reisen.example.test/mcp", authorization_servers: ["https://reisen.example.test"] });
    const as = await s.call("GET", "/.well-known/oauth-authorization-server");
    expect(as.body).toMatchObject({ authorization_endpoint: "https://reisen.example.test/oauth/authorize", code_challenge_methods_supported: ["S256"] });
    const none = await rpc(s, null, "initialize");
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toContain("resource_metadata=");
    // A session of the app opens nothing here.
    expect((await rpc(s, s.owner, "initialize")).status).toBe(401);
  });

  it("goes through with the key only, once per code, with the right verifier", async () => {
    const s = await setup();
    const key = await createConnectorKey(s.ctx, s.me, "Test");
    const c = await connect(s, key);
    expect((await rpc(s, c.access, "initialize", { protocolVersion: "2025-06-18" })).body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "reiseplaner" } });

    const again = await s.app.inject({ method: "POST", url: "/oauth/token", payload: { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, client_id: c.clientId } });
    expect(again.statusCode).toBe(400);

    const refreshed = await s.app.inject({ method: "POST", url: "/oauth/token", payload: { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId } });
    expect(refreshed.statusCode).toBe(200);
    expect((await rpc(s, refreshed.json().access_token, "ping")).status).toBe(200);
  });

  it("turns away a wrong key, a wrong verifier, foreign redirects and withdrawn keys", async () => {
    const s = await setup();
    const foreign = await s.app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: ["https://evil.example/cb"] } });
    expect(foreign.statusCode).toBe(400);

    const reg = (await s.app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [CALLBACK] } })).json();
    const verifier = randomBytes(32).toString("base64url");
    const params = { client_id: reg.client_id, redirect_uri: CALLBACK, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
    const wrong = await s.app.inject({ method: "POST", url: "/oauth/authorize", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ ...params, key: "rpk_falsch" }).toString() });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).toContain("nicht gültig");

    const key = await createConnectorKey(s.ctx, s.me, "Test");
    const ok = await s.app.inject({ method: "POST", url: "/oauth/authorize", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ ...params, key }).toString() });
    const code = new URL(ok.headers.location as string).searchParams.get("code")!;
    const badVerifier = await s.app.inject({ method: "POST", url: "/oauth/token", payload: { grant_type: "authorization_code", code, code_verifier: "x".repeat(43), client_id: reg.client_id } });
    expect(badVerifier.statusCode).toBe(400);

    const c = await connect(s, key);
    expect((await rpc(s, c.access, "ping")).status).toBe(200);
    await s.db.execute(`update connector_keys set revoked_at = now()` as never);
    expect((await rpc(s, c.access, "ping")).status).toBe(401);
  });
});

describe("connector tools", () => {
  it("offers four tools, all of them read-only", async () => {
    const s = await setup();
    const c = await connect(s, await createConnectorKey(s.ctx, s.me, "Test"));
    const tools = (await rpc(s, c.access, "tools/list")).body.result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    expect(tools.map((t) => t.name)).toEqual(["neuigkeiten", "reisen", "offene_todos", "fristen"]);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });

  it("tells what others did, marks one's own, and keeps secrets out", async () => {
    const s = await setup();
    // Others: Sophia adds an advert, votes, comments, adds and ticks off to-dos.
    const imported = await s.call("POST", `/trips/${s.tripId}/imports`, s.sophia, { url: "https://www.novasol.de/ferienhaeuser/XYZ123" });
    await s.ctx.queue.idle();
    const candidateId = imported.body.candidateId as string;
    await s.call("PUT", `/candidates/${candidateId}/vote`, s.sophia, { verdict: "yes" });
    await s.call("PUT", `/candidates/${candidateId}/vote`, s.owner, { verdict: "maybe" });
    await s.call("POST", `/candidates/${candidateId}/comments`, s.sophia, { body: "Schöne Terrasse, aber weit zum Strand." });
    const todo = await s.call("POST", `/trips/${s.tripId}/checklist-items`, s.sophia, { list: "todo", title: "Fährtickets prüfen", dueOn: "2027-04-01" });
    await s.call("PATCH", `/checklist-items/${todo.body.item.id}`, s.sophia, { dueOn: "2027-03-15" });
    await s.call("POST", `/trips/${s.tripId}/checklist-items`, s.sophia, { list: "todo", title: "Hund anmelden" });
    // One's own: Kristian changes the trip.
    await s.call("PATCH", `/trips/${s.tripId}`, s.owner, { region: "Dänemark, Nordsee", budgetTotalCents: 600000 });
    await s.call("POST", `/trips/${s.tripId}/checklist-items`, s.owner, { list: "packing", title: "Tagebuch", private: true });

    const c = await connect(s, await createConnectorKey(s.ctx, s.me, "Test"));
    const res = await tool(s, c.access, "neuigkeiten");
    const entries = res.structuredContent.eintraege as { art: string; wer: string; eigene: boolean; beschreibung: string; zwischenstand?: string; link: string }[];
    const text = res.content[0].text as string;

    const of = (art: string) => entries.filter((e) => e.art === art);
    expect(of("Unterkunft")[0]).toMatchObject({ wer: "Sophia", eigene: false });
    expect(of("Unterkunft")[0]!.link).toBe(`reiseplaner://reise/${s.tripId}/angebot/${candidateId}`);
    const votes = of("Abstimmung");
    expect(votes.find((v) => v.wer === "Sophia")!.beschreibung).toContain("gestimmt: ja");
    expect(votes.find((v) => v.eigene)!.wer).toBe("Kristian (du)");
    expect(votes[0]!.zwischenstand).toContain("1× ja, 1× vielleicht, 0× nein");
    expect(of("Kommentar")[0]!.beschreibung).toContain("Schöne Terrasse");
    expect(of("To-do").map((e) => e.beschreibung).join("\n")).toMatch(/Fährtickets prüfen.*fällig/);
    expect(of("To-do").some((e) => /geändert: fällig/.test(e.beschreibung))).toBe(true);
    // Somebody else's private line is no news, one's own is.
    expect(of("Reise geändert").find((e) => e.eigene)!.beschreibung).toMatch(/Ziel: Dänemark → Dänemark, Nordsee; Budget: leer → 6\.000 €/);
    expect(of("Mitglied").map((e) => e.beschreibung).join(" ")).toMatch(/Einladung als Mitglied erstellt/);
    expect(of("Mitglied").some((e) => e.wer === "Sophia" && /beigetreten/.test(e.beschreibung))).toBe(true);

    expect(text).not.toContain(s.inviteToken);
    expect(JSON.stringify(res)).not.toContain(s.inviteToken);
    expect(text).toMatch(/Uhr/);

    const onlyOthers = await tool(s, c.access, "neuigkeiten", { nur_andere: true });
    expect((onlyOthers.structuredContent.eintraege as { eigene: boolean }[]).every((e) => !e.eigene)).toBe(true);

    const none = await tool(s, c.access, "neuigkeiten", { seit: new Date(Date.now() + 60_000).toISOString() });
    expect(none.structuredContent.anzahl).toBe(0);
    const bad = await tool(s, c.access, "neuigkeiten", { seit: "irgendwann" });
    expect(bad.isError).toBe(true);
  });

  it("gives trips, open to-dos and deadlines", async () => {
    const s = await setup();
    const imported = await s.call("POST", `/trips/${s.tripId}/imports`, s.sophia, { url: "https://www.novasol.de/ferienhaeuser/XYZ123" });
    await s.ctx.queue.idle();
    const candidateId = imported.body.candidateId as string;
    await s.call("PUT", `/candidates/${candidateId}/vote`, s.sophia, { verdict: "yes" });
    await s.call("PUT", `/candidates/${candidateId}/vote`, s.owner, { verdict: "yes" });
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    await s.call("POST", `/trips/${s.tripId}/checklist-items`, s.sophia, { list: "todo", title: "Fährtickets prüfen", dueOn: soon, assignedTo: s.me });
    await s.call("POST", `/trips/${s.tripId}/checklist-items`, s.sophia, { list: "packing", title: "Sonnencreme" });
    const booking = await s.call("POST", `/trips/${s.tripId}/bookings`, s.owner, { kind: "accommodation", title: "Haus am Meer", reference: "GEHEIM-4711", freeCancellationUntil: soon, status: "booked" });
    await s.call("POST", `/bookings/${booking.body.booking.id}/payments`, s.owner, { label: "Anzahlung", amountCents: 120000, dueOn: soon });

    const c = await connect(s, await createConnectorKey(s.ctx, s.me, "Test"));
    const trips = await tool(s, c.access, "reisen");
    expect(trips.structuredContent.reisen[0]).toMatchObject({ reise: "Pfingsten 2027", mitglieder: ["Kristian (du)", "Sophia"] });
    expect(trips.structuredContent.reisen[0].zeitraum).toContain("15.05.2027");
    expect(trips.structuredContent.reisen[0].auswahl).toMatch(/1 Unterkunft, Favorit .+ mit 2 Ja-Stimmen/);

    const todos = await tool(s, c.access, "offene_todos", { reise: "pfingsten" });
    expect(todos.structuredContent.todos).toHaveLength(1);
    expect(todos.structuredContent.todos[0]).toMatchObject({ todo: "Fährtickets prüfen", zustaendig: "Kristian (du)", deins: true });
    expect((await tool(s, c.access, "offene_todos", { alle_listen: true })).structuredContent.todos).toHaveLength(2);
    expect((await tool(s, c.access, "offene_todos", { reise: "Mallorca" })).isError).toBe(true);

    const due = await tool(s, c.access, "fristen");
    const arts = (due.structuredContent.fristen as { art: string }[]).map((f) => f.art);
    expect(arts).toEqual(expect.arrayContaining(["Zahlung fällig", "Kostenlose Stornierung endet", "To-do fällig"]));
    expect(due.content[0].text).toContain("1.200 €");
    expect(due.content[0].text).toContain("in 5 Tagen");
    expect(JSON.stringify(due)).not.toContain("GEHEIM-4711");
    // Nothing went in through the connector.
    expect((await s.call("GET", `/trips/${s.tripId}/checklists`, s.owner)).body.lists.find((l: { list: string }) => l.list === "todo").total).toBe(1);
  });
});

describe("price news", () => {
  it("folds the stays of one check into one line", async () => {
    const s = await setup();
    const imported = await s.call("POST", `/trips/${s.tripId}/imports`, s.sophia, { url: "https://www.novasol.de/ferienhaeuser/XYZ123" });
    await s.ctx.queue.idle();
    const [c] = await s.db.select().from(tripListings).where(eq(tripListings.id, imported.body.candidateId));
    const [src] = await s.db.select().from(listingSources).where(eq(listingSources.listingId, c!.listingId));
    const old = new Date(Date.now() - 3 * 86_400_000);
    const stays = [["2027-05-15", "2027-05-25"], ["2027-05-16", "2027-05-26"], ["2027-05-17", "2027-05-27"]];
    const row = (i: number, cents: number, at: Date) => ({ listingSourceId: src!.id, tripId: s.tripId, startDate: stays[i]![0]!, endDate: stays[i]![1]!, totalCents: cents, capture: "auto" as const, capturedAt: at });
    await s.db.insert(priceSnapshots).values([row(0, 480000, old), row(1, 490000, old), row(2, 500000, old)]);
    const now = new Date();
    await s.db.insert(priceSnapshots).values([row(0, 450000, now), row(1, 460000, now), row(2, 500000, now)]);
    const c2 = await connect(s, await createConnectorKey(s.ctx, s.me, "Test"));
    const entries = (await tool(s, c2.access, "neuigkeiten")).structuredContent.eintraege as { art: string; beschreibung: string }[];
    const prices = entries.filter((e) => e.art === "Preis");
    expect(prices).toHaveLength(1);
    expect(prices[0]!.beschreibung).toMatch(/2 Zeiträume mit neuem Preis, jetzt 4\.500 € bis 4\.600 € \(vorher 4\.800 € bis 4\.900 €\)/);
  });
});

describe("since", () => {
  it("reads Berlin wall-clock times and spans", () => {
    const now = new Date("2026-11-29T10:00:00Z");
    expect(parseSince(undefined, now).toISOString()).toBe("2026-11-28T10:00:00.000Z");
    expect(parseSince("48h", now).toISOString()).toBe("2026-11-27T10:00:00.000Z");
    expect(parseSince("2026-11-28T06:18", now).toISOString()).toBe("2026-11-28T05:18:00.000Z");
    expect(parseSince("2027-06-01", now).toISOString()).toBe("2027-05-31T22:00:00.000Z");
    expect(parseSince("2026-11-28T06:18:00+01:00", now).toISOString()).toBe("2026-11-28T05:18:00.000Z");
  });
});
