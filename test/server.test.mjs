// Runs against the built server (npm test builds first). No network: every request goes to a stubbed fetch.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { VERSION, createServer } from "../dist/server.js";

const KEY = "or_live_test_key_that_must_never_show";
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const fixture = (name) => read(`fixtures/${name}`);

/** A fetch stub: `route(url)` returns [status, body, headers?]; every request is recorded. */
function stub(route) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u, headers: init.headers });
    const [status, body, headers = {}] = route(u);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  };
  return { fetch, calls };
}

/** `key` null means no ODDSRELAY_KEY at all. */
async function connect(fetch, key = KEY) {
  if (key === null) delete process.env.ODDSRELAY_KEY;
  else process.env.ODDSRELAY_KEY = key;
  const server = createServer({ fetch });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  return { text, body: JSON.parse(text), isError: res.isError === true };
}

const quote = (cost) => [200, { cost, remaining: 100000, rate_card: "test" }];
const isQuote = (url) => url.searchParams.get("quote") === "true";
/** A stub that prices every call at `cost` and answers it with `data(url)`. `bought()` lists the calls that were paid for. */
function shop(cost, data) {
  const { fetch, calls } = stub((u) => (isQuote(u) ? quote(cost) : [200, data(u), spent]));
  return { fetch, calls, bought: () => calls.filter((c) => !isQuote(c.url)).map((c) => c.url) };
}
const spent = { "x-tokens-cost": "12", "x-tokens-remaining": "988" };

function board(n) {
  const event = (i) => ({
    event_id: `or_evt_${i}`,
    sport_key: "soccer_test",
    sport_title: "Test League",
    commence_time: "2026-10-10T14:00:00Z",
    home_team: `Home ${i}`,
    away_team: `Away ${i}`,
    markets: [{ key: "h2h", outcomes: [{ name: `Home ${i}`, back: [{ bookmaker: "ladbrokes", price: 2.1, link: null }], lay: [{ exchange: "betfair_exchange", price: 2.2, available: 50, link: null }] }] }],
  });
  const meta = { feed_type: "standard", region: "uk", odds_format: "decimal", processed_at: "2026-10-09T00:00:00Z", count: n, version: "v2", next_cursor: null };
  return { meta, data: Array.from({ length: n }, (_, i) => event(i)) };
}

/** A board whose events are each longer than one reply's budget. */
function wideBoard(n) {
  const b = board(n);
  for (const e of b.data) e.markets[0].outcomes[0].name = "x".repeat(35000);
  return b;
}

const rawEvent = {
  id: "or_evt_1",
  cluster_id: null,
  sport_key: "soccer_test",
  sport_title: "Test League",
  commence_time: "2026-10-10T14:00:00Z",
  home_team: "Home",
  away_team: "Away",
  bookmakers: ["ladbrokes", "betfred", "betfair_exchange"].map((key) => ({
    key,
    title: key,
    region: "uk",
    last_update: null,
    markets: [
      { key: "h2h", last_update: null, outcomes: [{ name: "Home", price: 2 }] },
      { key: "totals", last_update: null, outcomes: [{ name: "Over", price: 1.9 }] },
    ],
  })),
};

const oddsArgs = { type: "standard", sport: "soccer", bookmakers: ["ladbrokes"] };

const SPENDING = ["event_odds", "history", "odds", "raw_odds"];

test("lists the ten tools: max_tokens and no read-only mark on the four that spend", async () => {
  const client = await connect(stub(() => [500, {}]).fetch);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["bookmakers", "coverage", "event_odds", "events", "history", "odds", "raw_odds", "regions", "sports", "usage"]);
  for (const t of tools) {
    const spends = SPENDING.includes(t.name);
    assert.equal(t.annotations?.readOnlyHint, !spends, t.name);
    if (spends) assert.equal(t.annotations?.destructiveHint, false, t.name);
    assert.equal("max_tokens" in (t.inputSchema.properties ?? {}), spends, t.name);
  }
  const odds = tools.find((t) => t.name === "odds");
  assert.deepEqual(odds.inputSchema.required.sort(), ["bookmakers", "sport", "type"]);
  assert.equal(typeof odds.inputSchema.properties.max_tokens.default, "number");
});

test("odds quotes first and refuses above max_tokens without making the call", async () => {
  const { fetch, calls } = stub((u) => (u.searchParams.get("quote") === "true" ? quote(900000) : [200, board(3), spent]));
  const client = await connect(fetch);

  const refused = await call(client, "odds", oddsArgs);
  assert.equal(refused.isError, true);
  assert.equal(refused.body.error, "over_max_tokens");
  assert.equal(refused.body.cost, 900000);
  assert.equal(calls.length, 1, "only the quote was requested");
  assert.equal(calls[0].url.pathname, "/v2/odds/standard");
  assert.equal(calls[0].url.searchParams.get("sports"), "soccer");
  assert.equal(calls[0].url.searchParams.get("bookmakers"), "ladbrokes");
  assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);

  const allowed = await call(client, "odds", { ...oddsArgs, max_tokens: 900000 });
  assert.equal(allowed.isError, false);
  assert.equal(calls.length, 3, "a quote, then the call");
  assert.equal(calls[2].url.searchParams.get("quote"), null);
  assert.deepEqual(allowed.body.tokens, { cost: 12, remaining: 988 });
});

test("event_odds quotes first and refuses above max_tokens, asking the raw board for the one event", async () => {
  const { fetch, calls } = shop(900000, () => rawBoard(1));
  const res = await call(await connect(fetch), "event_odds", { id: "or_evt_1", bookmakers: ["ladbrokes", "betfred"], markets: ["h2h"], region: "us" });
  assert.equal(res.body.error, "over_max_tokens");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/v2/odds/raw");
  const q = calls[0].url.searchParams;
  assert.deepEqual(
    [q.get("eventIds"), q.get("bookmakers"), q.get("markets"), q.get("region"), q.get("inPlay")],
    ["or_evt_1", "ladbrokes,betfred", "h2h", "us", "include"],
  );
});

/** Calls a tool until it gives no next_cursor, and returns every reply. */
async function walk(client, name, args) {
  const replies = [];
  for (let cursor; replies.length === 0 || cursor; cursor = replies.at(-1).next_cursor) {
    assert.ok(replies.length < 20, "the walk ends");
    const res = await call(client, name, { ...args, ...(cursor ? { cursor } : {}) });
    assert.equal(res.isError, false, res.text);
    replies.push(res.body);
  }
  return replies;
}

test("what a call paid for is shown to the end for one price", async (t) => {
  // A matched board: cut by limit, then by size, where the reply still holds one event.
  for (const [data, args, sizes] of [[() => board(12), { limit: 5 }, [5, 5, 2]], [() => wideBoard(3), {}, [1, 1, 1]]]) {
    const { fetch, bought } = shop(10, data);
    const replies = await walk(await connect(fetch), "odds", { ...oddsArgs, ...args });
    assert.deepEqual(replies.map((r) => r.events.length), sizes);
    assert.deepEqual(replies.flatMap((r) => r.events.map((e) => e.event_id)), data().data.map((e) => e.event_id));
    assert.deepEqual(replies.map((r) => r.tokens.cost), sizes.map((_, i) => (i ? 0 : 12)));
    assert.equal(bought().length, 1);
    assert.match(replies[0].more, /^\d+ more events not shown: pass next_cursor back as cursor\. They are paid for, and kept five minutes/);
    assert.equal(replies[0].meta.count, data().meta.count);
  }

  // The end of a list asked for again, as after a timeout, is still paid for.
  const again = shop(10, () => board(12));
  const client = await connect(again.fetch);
  const ask = async (more) => (await call(client, "odds", { ...oddsArgs, limit: 8, ...more })).body;
  const { next_cursor: end } = await ask();
  for (const reply of [await ask({ cursor: end }), await ask({ cursor: end })]) assert.deepEqual([reply.events.length, reply.tokens.cost], [4, 0]);
  assert.equal(again.bought().length, 1);

  // Raw pages: each is bought once, whatever it took to show it.
  const pages = { "": rawBoard(3, "P2"), P2: rawBoard(2) };
  for (const e of pages[""].data) e.home_team = "x".repeat(20000);
  const { fetch, bought } = shop(10, (u) => pages[u.searchParams.get("cursor") ?? ""]);
  const replies = await walk(await connect(fetch), "raw_odds", { sport: "soccer", region: "us", limit: 3 });
  assert.deepEqual(replies.map((r) => r.events.map((e) => e.id)), [["or_evt_0"], ["or_evt_1"], ["or_evt_2"], ["or_evt_0", "or_evt_1"]]);
  assert.deepEqual(bought().map((u) => u.searchParams.get("cursor")), [null, "P2"]);
  assert.match(replies[0].more, /^2 more events of this page not shown/, "more pages follow, so the count is not the whole list's");

  // As a reply advises: the next page first, then the rest of this one, whose last cursor leads to the same page.
  const raw = await connect(fetch);
  const read = async (cursor) => (await call(raw, "raw_odds", { sport: "soccer", region: "us", limit: 3, cursor })).body;
  const [paid, first] = [bought().length, await read()];
  await read(first.next_page);
  const last = await read((await read(first.next_cursor)).next_cursor);
  assert.deepEqual([(await read(last.next_cursor)).tokens, bought().length - paid], [{ cost: 0 }, 2]);
  const later = clock(t, new Date().toISOString());
  const { next_page } = await read();
  await read(next_page);
  assert.equal(bought().length - paid, 4, "a new first page has a new page after it");
  later(6 * MINUTE);
  await read(next_page);
  assert.equal(bought().length - paid, 5, "a live board's page is given again for five minutes");
});

test("lists read side by side each go on for nothing", async () => {
  const { fetch, bought } = shop(10, () => board(12));
  const client = await connect(fetch);
  const sports = ["soccer", "tennis", "golf", "darts", "mma", "cricket", "boxing", "snooker"];
  const ask = async (sport, cursor) => (await call(client, "odds", { ...oddsArgs, sport, limit: 5, cursor })).body;
  const cursors = [];
  for (const sport of sports) cursors.push((await ask(sport)).next_cursor);
  for (const [i, sport] of sports.entries()) assert.equal((await ask(sport, cursors[i])).tokens.cost, 0, sport);
  assert.equal(bought().length, sports.length);
});

test("a first call always buys fresh prices, and rows no longer kept are refused, never bought again unasked", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = clock();
  Date.now = () => now;
  const { fetch, calls, bought } = shop(10, () => board(12));
  const client = await connect(fetch);
  const ask = (args) => call(client, "odds", { ...oddsArgs, limit: 5, ...args });
  const { next_cursor } = (await ask()).body;
  await ask();
  assert.equal(bought().length, 2, "the same question again is a new board");
  now += 299_000;
  assert.equal((await ask({ cursor: next_cursor })).body.tokens.cost, 0);
  // Kept for the question asked, not for another one, and for five minutes. The board has moved on since: going on from
  // the same place in a new one would pass over events without a word.
  const made = calls.length;
  const other = await ask({ cursor: next_cursor, markets: ["h2h"] });
  now += 2_000;
  assert.match((await ask({ cursor: next_cursor })).body.message, /^the rows this cursor goes on from are gone.*Nothing was spent/);
  for (const res of [other, await ask({ cursor: "made_up" })]) assert.match(res.body.message, /^this cursor belongs to another call/);
  assert.equal(calls.length, made, "nothing asked, nothing spent");
});

test("a row longer than a reply comes in parts, and all of what was paid for is there to read", async () => {
  const long = rawBoard(2);
  const markets = Array.from({ length: 40 }, (_, i) => ({ key: `m${i}`, last_update: null, outcomes: [{ name: "x".repeat(2000), price: 2 }] }));
  long.data[0].bookmakers = [{ key: "bet365", title: "bet365", markets }, { key: "betfred", title: "Betfred", markets }];
  const whole = long.data[0].bookmakers.flatMap((b) => b.markets.map((m) => `${b.key} ${m.key}`));
  const { fetch, bought } = shop(10, () => long);
  const client = await connect(fetch);

  const replies = await walk(client, "raw_odds", { sport: "soccer" });
  for (const r of replies) assert.ok(JSON.stringify(r).length < 32000, String(JSON.stringify(r).length));
  const events = replies.flatMap((r) => r.events);
  const parts = events.filter((e) => e.id === "or_evt_0");
  assert.deepEqual(parts.map((e) => e.part), parts.map((_, i) => `${i + 1} of ${parts.length}`));
  assert.deepEqual(parts.flatMap((e) => e.bookmakers.flatMap((b) => b.markets.map((m) => `${b.key} ${m.key}`))), whole);
  assert.deepEqual([parts.length, events.at(-1).id, events.at(-1).part], [6, "or_evt_1", undefined]);
  assert.match(replies[0].more, /^6 more events, or parts of one,/);
  assert.deepEqual([bought().length, ...replies.map((r) => r.tokens.cost)], [1, 12, ...Array(replies.length - 1).fill(0)]);

  // By event, each bookmaker is a row of its own, and a long one comes in parts too.
  const rows = (await walk(client, "event_odds", { id: "or_evt_0" })).flatMap((r) => r.bookmakers);
  assert.deepEqual(rows.flatMap((b) => b.markets.map((m) => `${b.key} ${m.key}`)), whole);
  assert.deepEqual(rows.map((b) => `${b.key} ${b.part}`).slice(0, 2), ["bet365 1 of 3", "bet365 2 of 3"]);
});

const sportRow = (key, title, group, competition_key = key, markets = ["h2h"]) => ({ key, title, group, competition_key, markets, regions: ["uk"] });
const SPORTS = [
  sportRow("american_football_nfl", "NFL", "American Football"),
  sportRow("ice_hockey_nhl", "NHL", "Ice Hockey", undefined, ["h2h", "puck_line"]),
  sportRow("basketball_premier_league_israel", "Premier League Israel", "Basketball", "basketball_super_league"),
  sportRow("basketball_super_league", "Super League", "Basketball"),
  sportRow("soccer_epl", "EPL", "Soccer", "soccer_english_premier_league"),
  sportRow("soccer_premier_league", "Premier League", "Soccer", null),
  sportRow("soccer_english_premier_league", "English Premier League", "Soccer"),
  sportRow("soccer_england_championship", "England Championship", "Soccer"),
];

test("sports reads the whole list and finds a sport or a competition by name", async () => {
  // Two API pages, so a competition on the second one is found too.
  const { fetch, calls } = stub((u) => {
    const second = u.searchParams.get("cursor") === "P2";
    return [200, { meta: { next_cursor: second ? null : "P2" }, data: second ? SPORTS.slice(5) : SPORTS.slice(0, 5) }];
  });
  const client = await connect(fetch);
  const find = async (search, more = {}) => (await call(client, "sports", { search, region: "us", ...more })).body;

  assert.deepEqual((await find(undefined)).sports, ["american_football", "basketball", "ice_hockey", "soccer"]);
  assert.deepEqual(calls.map((c) => [c.url.searchParams.get("region"), c.url.searchParams.get("cursor")]), [["us", null], ["us", "P2"]]);

  // Its own name first, then a competition found by an older name of its own, then a name several share, marked.
  const premier = await find("Premier League");
  assert.deepEqual(premier.competitions, [
    { key: "soccer_english_premier_league", title: "English Premier League" },
    { key: "basketball_super_league", title: "Super League" },
    { key: "soccer_premier_league", title: "Premier League", shared: true },
  ]);
  assert.equal("sport" in premier, false);
  assert.deepEqual((await find("epl")).competitions.map((c) => c.key), ["soccer_english_premier_league"]);

  // A sport's name, however typed, gives that sport's competitions; football is soccer.
  const hockey = await find("ice hockey,");
  assert.deepEqual([hockey.sport, hockey.competitions.map((c) => c.key), hockey.matched_markets], ["ice_hockey", ["ice_hockey_nhl"], ["h2h", "puck_line"]]);
  assert.deepEqual((await find("Football")).sport, "soccer");
  assert.deepEqual((await find("football england")).competitions.map((c) => c.key), ["soccer_england_championship"]);
  assert.deepEqual((await find("champ")).competitions.length, 1, "the start of a word is enough");
  assert.deepEqual((await find("premier l")).competitions, [], "but one letter is a word of its own");
  assert.equal((await find("american football")).sport, "american_football");

  assert.match((await find("soccer", { limit: 1 })).more, /^2 more not shown: add a word/);
  const none = await find("korfball");
  assert.deepEqual([none.competitions, none.note.slice(0, 14)], [[], "No competition"]);
});

test("a date alone as commence_to means the end of that day", async () => {
  const { fetch, calls } = shop(10, () => rawBoard(1));
  const client = await connect(fetch);
  const day = { commence_from: "2026-12-26", commence_to: "2026-12-26" };
  for (const [name, args] of [["odds", oddsArgs], ["raw_odds", { sport: "soccer" }], ["events", { sport: "soccer" }]]) {
    await call(client, name, { ...args, ...day });
    const q = calls.at(-1).url.searchParams;
    assert.deepEqual([q.get("commenceTimeFrom"), q.get("commenceTimeTo")], ["2026-12-26", "2026-12-26T23:59:59Z"], name);
  }
  await call(client, "events", { sport: "soccer", commence_to: "2026-12-26T12:00:00Z" });
  assert.equal(calls.at(-1).url.searchParams.get("commenceTimeTo"), "2026-12-26T12:00:00Z");
  const { tools } = await client.listTools();
  assert.match(tools.find((t) => t.name === "odds").inputSchema.properties.commence_to.description, /end of that day \(UTC\)/);
});

test("events reaches every row when limit cuts a page short", async () => {
  // Two API pages: 250 rows, then 105. Each page is requested with the API's cursor, never ours.
  const rows = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}` }));
  const pages = { "": { data: rows("a", 250), next: "P2" }, P2: { data: rows("b", 105), next: null } };
  const { fetch, calls } = stub((u) => {
    const p = pages[u.searchParams.get("cursor") ?? ""];
    return [200, { meta: { next_cursor: p.next }, data: p.data }];
  });
  const replies = await walk(await connect(fetch), "events", { sport: "soccer", limit: 100 });
  assert.deepEqual(replies.flatMap((r) => r.events.map((e) => e.id)), [...rows("a", 250), ...rows("b", 105)].map((r) => r.id));
  assert.deepEqual(calls.map((c) => c.url.searchParams.get("cursor")), [null, null, null, "P2", "P2"]);
});

/** A raw board page of n events, as the raw route and the history routes send one. */
function rawBoard(n, next = null, region = "us") {
  const meta = { feed_type: "raw", region, odds_format: "decimal", processed_at: "2026-11-18T00:00:00Z", count: n, version: "v2", next_cursor: next, total: n, board_version: 1 };
  return { meta, data: Array.from({ length: n }, (_, i) => ({ ...rawEvent, id: `or_evt_${i}` })) };
}

test("every tool's description says which regions it serves", async () => {
  const { tools } = await (await connect(stub(() => [500, {}]).fetch)).listTools();
  for (const t of tools) assert.match(t.description, /region/, t.name);
  const about = Object.fromEntries(tools.map((t) => [t.name, t.description]));
  for (const name of ["sports", "events", "bookmakers", "raw_odds", "event_odds", "history"]) assert.match(about[name], /every region/, name);
  for (const name of ["odds", "coverage", "regions", "bookmakers"]) assert.match(about[name], /UK & Ireland/, name);
  assert.match(about.odds, /product_not_in_region/);
});

test("raw_odds sends a region list, the filters and in-play as the API names them, quoting first", async () => {
  const { fetch, calls } = stub((u) => (u.searchParams.get("quote") === "true" ? quote(40) : [200, rawBoard(3, "P2"), spent]));
  const client = await connect(fetch);
  const res = await call(client, "raw_odds", { sport: "basketball", region: "us,global", bookmakers: ["fanduel"], markets: ["h2h"], in_play: "include", limit: 3 });
  assert.equal(res.isError, false);
  assert.equal(calls.length, 2, "a quote, then the call");
  assert.match(calls[0].url.search, /region=us,global/, "the list goes as one region parameter");
  for (const c of calls) {
    assert.equal(c.url.pathname, "/v2/odds/raw");
    const q = c.url.searchParams;
    assert.deepEqual(
      [q.get("region"), q.get("sports"), q.get("bookmakers"), q.get("markets"), q.get("inPlay"), q.get("limit")],
      ["us,global", "basketball", "fanduel", "h2h", "include", "3"],
    );
  }
  assert.equal(res.body.events.length, 3);
  assert.equal("next_cursor" in res.body.meta, false);
  assert.deepEqual(res.body.tokens, { cost: 12, remaining: 988 });

  // A page of another length goes on from the same place.
  await call(client, "raw_odds", { sport: "basketball", region: "us,global", bookmakers: ["fanduel"], markets: ["h2h"], in_play: "include", limit: 7, cursor: res.body.next_cursor });
  assert.deepEqual(["cursor", "limit"].map((p) => calls.at(-1).url.searchParams.get(p)), ["P2", "7"]);

  const dear = stub((u) => (u.searchParams.get("quote") === "true" ? quote(900000) : [200, rawBoard(1)]));
  const refused = await call(await connect(dear.fetch), "raw_odds", { sport: "soccer", region: "za" });
  assert.equal(refused.body.error, "over_max_tokens");
  assert.equal(dear.calls.length, 1, "only the quote was requested");
});

test("raw_odds by event ids: the ids instead of a sport, in play too, and always one of the two", async () => {
  const { fetch, calls } = stub((u) => (u.searchParams.get("quote") === "true" ? quote(3) : [200, rawBoard(2)]));
  const client = await connect(fetch);
  await call(client, "raw_odds", { ids: ["or_evt_a", "or_evt_b"], markets: ["h2h"] });
  const q = calls.at(-1).url.searchParams;
  assert.deepEqual([q.get("eventIds"), q.get("sports"), q.get("inPlay"), q.get("markets")], ["or_evt_a,or_evt_b", null, "include", "h2h"]);
  const made = calls.length;
  for (const args of [{}, { sport: "soccer", ids: ["or_evt_a"] }]) {
    const res = await call(client, "raw_odds", args);
    assert.match(res.body.message, /pass sport, or ids/);
  }
  assert.equal(calls.length, made, "neither or both asks nothing");
});

test("raw_odds refuses a region that is not lowercase codes joined by commas, before any request", async () => {
  const { fetch, calls } = stub(() => [200, rawBoard(1)]);
  const client = await connect(fetch);
  for (const region of ["US", "us, global", "us,", ""]) {
    const res = await client.callTool({ name: "raw_odds", arguments: { sport: "soccer", region } }).catch(() => ({ isError: true }));
    assert.equal(res.isError, true, JSON.stringify(region));
  }
  assert.equal(calls.length, 0);
});

test("every key the sports tool gives is taken, letters with accents too, and never two in one", async () => {
  const { fetch, calls } = shop(10, () => rawBoard(1));
  const client = await connect(fetch);
  await call(client, "raw_odds", { sport: "soccer_s\u00fcper_lig" });
  assert.equal(calls.at(-1).url.searchParams.get("sports"), "soccer_s\u00fcper_lig");
  const made = calls.length;
  for (const sport of ["soccer,tennis", "Soccer", "ice hockey", ""]) {
    const res = await client.callTool({ name: "raw_odds", arguments: { sport } }).catch(() => ({ isError: true }));
    assert.equal(res.isError, true, JSON.stringify(sport));
  }
  assert.equal(calls.length, made);
});

test("an empty reply says that market names differ from board to board", async () => {
  const client = await connect(shop(0, () => rawBoard(0)).fetch);
  const past = { kind: "closing", date: "2026-12-20", sport: "football" };
  for (const [name, args] of [["odds", { ...oddsArgs, markets: ["over_under"] }], ["raw_odds", { sport: "soccer", markets: ["totals"] }], ["history", past]]) {
    const { body } = await call(client, name, args);
    assert.deepEqual(body.events, []);
    assert.match(body.note, /nothing was spent.*coverage/, name);
    assert.equal(/A day is added the night after it ends/.test(body.note), name === "history", name);
  }
});

test("a call over the cap is refused with advice that lowers that tool's price", async () => {
  const client = await connect(stub((u) => (isQuote(u) ? quote(900000) : [200, { meta: {}, data: [] }])).fetch);
  const advice = { odds: [oddsArgs, /standard and dutching/], raw_odds: [{ sport: "soccer" }, /ids/], event_odds: [{ id: "or_evt_1" }, /markets/], history: [{ kind: "snapshot", date: "2026-12-20T12:00:00Z", sport: "soccer" }, /same whatever you name/] };
  for (const [name, [args, words]] of Object.entries(advice)) {
    const { body } = await call(client, name, args);
    assert.deepEqual([body.error, body.cost], ["over_max_tokens", 900000]);
    assert.match(body.message, words, name);
  }
});

/** Stops the clock at `iso` for one test, and gives a way to move it on. */
function clock(t, iso) {
  const real = Date.now;
  t.after(() => (Date.now = real));
  let now = Date.parse(iso);
  Date.now = () => now;
  return (ms) => (now += ms);
}
const MINUTE = 60_000;

/**
 * History pages, and the API's free list of events behind them, as strict as the API: by sport (a competition brings
 * everything filed under a name it goes by, others' games too), state and a window of at most seven days, which
 * `scheduled` alone can do without, two rows a page; or by ids, with what a merged one became.
 * `listed` null: the list cannot be read. `next`: the first page's cursor to a second and last one, or a function of the
 * call's own. `data`: the rows of every page, or a function of the call's URL.
 */
function archive(listed, next = null, data = rawBoard(12).data) {
  const { fetch, calls } = stub((u) => {
    const q = Object.fromEntries(u.searchParams);
    if (u.pathname !== "/v2/events/state") return isQuote(u) ? quote(40) : [200, { ...rawBoard(0, typeof next === "function" ? next(q.cursor) : q.cursor ? null : next), data: typeof data === "function" ? data(u) : data }, spent];
    if (!listed) return [503, {}];
    const here = listed.filter((e) => !e.region || e.region === q.region);
    if (q.eventIds) {
      const asked = q.eventIds.split(",");
      assert.ok(asked.length <= 50, "the API takes 50 ids a call");
      const own = here.filter((e) => asked.includes(e.id));
      return [200, { meta: { next_cursor: null }, data: here.filter((e) => own.some((o) => o === e || o.merged_into === e.id)) }];
    }
    const [from, to] = [Date.parse(q.commenceTimeFrom), Date.parse(q.commenceTimeTo)];
    if (q.states !== "scheduled" && !(to - from <= 7 * 86_400_000)) return [400, { error: { code: "bad_request", message: "at most 7 days apart" } }];
    const names = here.filter((e) => e.competition_key === q.sports).map((e) => e.sport_key);
    const hit = (e) => e.sport_key.startsWith(q.sports) || names.includes(e.sport_key);
    if (!here.some(hit)) return [400, { error: { code: "unknown_sport", message: "unknown", valid: ["soccer"] } }];
    const state = (e) => (e.merged_into ? "merged" : Date.parse(e.commence_time) < Date.now() ? "started" : "scheduled");
    const rows = here.filter((e) => hit(e) && q.states.split(",").includes(state(e)) && !(Date.parse(e.commence_time) < from) && !(Date.parse(e.commence_time) > to));
    const at = Number(q.cursor ?? 0);
    return [200, { meta: { next_cursor: at + 2 < rows.length ? String(at + 2) : null }, data: rows.slice(at, at + 2) }];
  });
  const past = () => calls.map((c) => c.url).filter((u) => u.pathname !== "/v2/events/state");
  return { fetch, calls, past, bought: () => past().filter((u) => !isQuote(u)).length, asked: () => past().at(-1)?.searchParams.get("sports") };
}

const LIGA = "soccer_la_liga";
/** A game as a page of past prices has it, and as the free list does. */
const game = (id, sport_key, commence_time = "2026-12-20T15:00:00Z", more = {}) => ({ ...rawEvent, id, sport_key, commence_time, ...more });
const listing = (id, sport_key, competition_key, commence_time = "2026-12-20T15:00:00Z", merged_into = null) => ({ id, sport_key, competition_key, commence_time, merged_into });
const ids = (res) => res.body.events.map((e) => e.id);

test("history buys the largest page of the snapshot and closing routes, quoting first, and shows limit at a time", async () => {
  const { fetch, calls, past } = archive([], "N2");
  const client = await connect(fetch);

  const args = { kind: "snapshot", date: "2026-11-17T12:00:00Z", sport: "soccer", region: "us", bookmakers: ["fanduel"], bookmakers_only: true, limit: 10 };
  const snap = await call(client, "history", args);
  assert.equal(snap.isError, false);
  assert.deepEqual(past().map((u) => [u.pathname, u.searchParams.get("quote")]), [["/v2/historical/odds/raw", "true"], ["/v2/historical/odds/raw", null]]);
  const q = past()[1].searchParams;
  assert.deepEqual(
    [q.get("date"), q.get("sports"), q.get("region"), q.get("bookmakers"), q.get("bookmakersOnly"), q.get("limit")],
    ["2026-11-17T12:00:00Z", "soccer", "us", "fanduel", "true", "250"],
  );
  assert.equal(calls.at(-1).headers.Authorization, `Bearer ${KEY}`);
  assert.equal(snap.body.events.length, 10);
  assert.deepEqual(snap.body.tokens, { cost: 12, remaining: 988 });

  const rest = await call(client, "history", { ...args, cursor: snap.body.next_cursor });
  assert.equal(past().length, 2, "the rest of the page is already paid for");
  assert.deepEqual([rest.body.events.length, rest.body.tokens], [2, { cost: 0 }]);
  await call(client, "history", { ...args, cursor: rest.body.next_cursor });
  assert.equal(past().at(-1).searchParams.get("cursor"), "N2");

  await call(client, "history", { kind: "closing", date: "2026-11-17", sport: "soccer" });
  const last = past().at(-1);
  assert.equal(last.pathname, "/v2/historical/closing");
  assert.deepEqual([last.searchParams.get("date"), last.searchParams.get("limit"), last.searchParams.get("cursor")], ["2026-11-17", "50", null]);
  assert.equal(last.searchParams.get("region"), null, "left out, the API picks the region");
});

test("history reads a competition under every key its events are filed under, at one price, its own events first", async (t) => {
  clock(t, "2026-12-25T12:00:00Z");
  const listed = [
    listing("w", `${LIGA}_women`, `${LIGA}_women`), listing("a", LIGA, LIGA), listing("b", "soccer_spain_la_liga", LIGA),
    listing("x", "soccer_spain_la_liga", "soccer_segunda"), listing("n", "soccer_primera", null), listing("later", "soccer_primera", LIGA, "2027-01-23T15:00:00Z"),
    listing("a1", LIGA, LIGA, undefined, "a"), listing("c1", "soccer_primera", null, undefined, "c"), listing("c", "soccer_primera_division", LIGA),
    listing("x1", "soccer_primera", null, undefined, "x"), listing("s", "soccer_segunda_b", "soccer_segunda"),
    listing("since", LIGA, LIGA), listing("long", "soccer_primera_division_2", LIGA), listing("b1", "soccer_laliga", LIGA, undefined, "b"),
  ];
  const rows = [
    game("a", LIGA), game("b", "soccer_spain_la_liga"), game("a1", LIGA, undefined, { home_team: "Another team" }), game("c1", "soccer_primera"), game("n", "soccer_primera"),
    game("w", `${LIGA}_women`), game("x", "soccer_spain_la_liga"), game("x1", "soccer_primera"),
    game("old", "soccer_primera"), game("told", LIGA, undefined, { competition_key: "soccer_segunda" }),
    game("since", LIGA, undefined, { competition_key: null }),
  ];
  const { fetch, calls, past, asked, bought } = archive(listed, "N2", rows);
  const client = await connect(fetch);
  const args = { kind: "closing", date: "2026-12-20", sport: LIGA, region: "uk" };
  const first = await call(client, "history", args);
  // January's game is no reason to read a name on this day, and one that begins with another is read with it.
  assert.equal(asked(), `${LIGA},soccer_laliga,soccer_primera_division,soccer_spain_la_liga`);
  const q = calls[0].url.searchParams;
  assert.deepEqual([q.get("sports"), q.get("region"), q.get("commenceTimeFrom"), q.get("commenceTimeTo")], [LIGA, "uk", "2026-12-20T00:00:00Z", "2026-12-20T23:59:59Z"]);
  // Another league's come last: w, x, x1 that became x, and told, which says so itself. What nobody claims stays, and says
  // so: n, and old, which the list does not hold. since had no competition when the archive was written, and has one now.
  // A game under an id it had before stays beside the one it became: they can be two games, joined by mistake.
  assert.deepEqual(ids(first), ["a", "b", "a1", "c1", "n", "old", "since"]);
  assert.deepEqual(first.body.events.map((e) => e.merged_into), [undefined, undefined, "a", "c", undefined, undefined, undefined]);
  assert.deepEqual(first.body.events.map((e) => e.competition_key), [LIGA, LIGA, LIGA, LIGA, null, null, LIGA]);
  assert.match(first.body.note, /filed under soccer_laliga, soccer_primera_division, soccer_spain_la_liga too.*4 events of this page are filed under other competitions.*: soccer_segunda \(3\), soccer_la_liga_women \(1\)\..*competition_key null: .*merged_into: .*check the teams\.$/);
  // They were paid for too, so a call that goes on past the league's own can read them.
  assert.match(first.body.more, /^4 events of other competitions of this page not shown: pass next_cursor back as cursor\./);
  const rest = await call(client, "history", { ...args, cursor: first.body.next_cursor });
  assert.deepEqual(rest.body.events.map((e) => [e.id, e.competition_key]), [["w", `${LIGA}_women`], ["x", "soccer_segunda"], ["x1", "soccer_segunda"], ["told", "soccer_segunda"]]);
  assert.deepEqual([rest.body.tokens, bought()], [{ cost: 0 }, 1]);
  await call(client, "history", { ...args, cursor: first.body.next_page });
  assert.equal(past().at(-1).searchParams.get("cursor"), "N2");

  // A page of other leagues' events alone shows none of them unasked, says whose they are, and has them there to read.
  const alone = await connect(archive(listed, null, [game("x", "soccer_spain_la_liga")]).fetch);
  const none = (await call(alone, "history", args)).body;
  assert.deepEqual([none.events, none.tokens.cost], [[], 12]);
  assert.match(none.note, /No event of this page is filed under soccer_la_liga\. All 1 are under other competitions: soccer_segunda \(1\)/);
  assert.deepEqual(ids(await call(alone, "history", { ...args, cursor: none.next_cursor })), ["x"]);

  // A snapshot's page can hold 250 events, and the list is asked for 50 ids at a time.
  const wide = archive(listed, null, Array.from({ length: 120 }, (_, i) => game(`g${i}`, LIGA)));
  await call(await connect(wide.fetch), "history", { ...args, kind: "snapshot", date: "2026-12-20T12:00:00Z" });
  assert.equal(wide.calls.filter((c) => c.url.searchParams.has("eventIds")).length, 3);

  // A time with no zone is UTC, as the API reads it, wherever this computer is.
  const zone = process.env.TZ;
  t.after(() => (zone === undefined ? delete process.env.TZ : (process.env.TZ = zone)));
  process.env.TZ = "America/New_York";
  const bare = archive(listed);
  await call(await connect(bare.fetch), "history", { ...args, kind: "snapshot", date: "2026-12-20T12:00:00" });
  assert.equal(bare.calls[0].url.searchParams.get("commenceTimeFrom"), "2026-12-13T12:00:00Z");
});

test("history finds a competition's keys for a day before the list of events begins, and by its everyday name", async () => {
  const CUP = "soccer_fa_cup_competition";
  const listed = [
    listing("f", "soccer_fa_cup", CUP, "2026-12-12T15:00:00Z"), listing("w", `${CUP}_women`, "soccer_women", "2026-11-16T15:00:00Z"),
    listing("l", "soccer_spain_la_liga", LIGA), listing("m", LIGA, LIGA), listing("n", "soccer_spain_la_liga", null),
    listing("e", "soccer_premier_league", "soccer_england"), listing("g", "soccer_premier_league", "soccer_ghana"),
  ];
  const ask = async (sport, date, rows) => {
    const { fetch, asked, calls } = archive(listed, null, rows);
    const res = await call(await connect(fetch), "history", { kind: "closing", date, sport });
    return { asked: asked(), note: res.body.note, events: res.body.events, from: calls[0].url.searchParams.get("commenceTimeFrom") };
  };
  // Five weeks before its next round, with others' games in between, and before the list's first day.
  const cup = await ask(CUP, "2026-11-07", [game("o", "soccer_fa_cup", "2026-11-07T15:00:00Z")]);
  assert.deepEqual([cup.asked, cup.from, cup.events.map((e) => [e.id, e.competition_key])], [`${CUP},soccer_fa_cup`, "2026-11-15T00:00:00Z", [["o", null]]]);
  assert.match(cup.note, /competition_key null/);
  // A name one competition alone goes by, as events and the sports list give it, is that competition.
  const liga = await ask("soccer_spain_la_liga", "2026-12-20", [game("m", LIGA)]);
  assert.deepEqual([liga.asked, liga.events.length], [`${LIGA},soccer_spain_la_liga`, 1]);
  assert.match(liga.note, /^soccer_spain_la_liga is one of the names of soccer_la_liga, so this is that competition\. Past prices go by/);
  // A name several share is read as asked, and says whose it is; so is one no event has, when nothing is found too.
  const shared = await ask("soccer_premier_league", "2026-12-20");
  assert.equal(shared.asked, "soccer_premier_league");
  assert.match(shared.note, /share: soccer_england \(\d\), soccer_ghana \(\d\)/);
  for (const [sport, rows] of [["soccer_epl", []], ["soccer_epl", undefined], [CUP.slice(0, 13), []]]) {
    const { asked, note } = await ask(sport, "2026-12-20", rows);
    assert.equal(asked, sport);
    assert.match(note, new RegExp(`^${sport} is not the key of a competition with events around that time`));
  }
});

test("history reads a whole sport as asked, and a competition with more keys than a call takes under those with the most events", async () => {
  const args = { kind: "closing", date: "2026-12-20", sport: "soccer", region: "uk" };
  // No event is of a competition called soccer: a full page of the list shows it, and the simulated games' keys stay out.
  const sport = archive(Array.from({ length: 30 }, (_, i) => listing(`m${i}`, `soccer_${i}`, "soccer_segunda")));
  const whole = await call(await connect(sport.fetch), "history", args);
  assert.deepEqual([whole.body.events.length, whole.body.note, sport.asked(), sport.calls.length], [12, undefined, "soccer", 3]);

  const race = archive(Array.from({ length: 5 }, (_, i) => listing(`r${i}`, "horse_racing", null)));
  const races = await call(await connect(race.fetch), "history", { ...args, sport: "horse_racing" });
  assert.deepEqual([race.asked(), race.calls.length], ["horse_racing", 3]);
  assert.match(races.body.note, /^Read as given.* begins with horse_racing\.$/, "two words can be a guess at a competition");

  // Names with more events than a page of the list holds: a league's everyday one, and one a small league shares.
  const busy = archive([1, 2, 3].map((i) => listing(`b${i}`, "soccer_primera", "soccer_primera_femenina")).concat(listing("own", "soccer_primera", LIGA), listing("u", "soccer_liga_f", "soccer_primera_femenina")));
  const ask = async (sport) => [(await call(await connect(busy.fetch), "history", { ...args, sport })).body.note, busy.asked()];
  const [note, names] = await ask("soccer_primera");
  assert.equal(names, "soccer_primera_femenina,soccer_liga_f,soccer_primera");
  assert.match(note, /^soccer_primera is one of the names of soccer_primera_femenina/);
  assert.equal((await ask(LIGA))[1], `${LIGA},soccer_primera`);

  const many = Array.from({ length: 25 }, (_, i) => listing(`m${i}`, `key${i}_x`, LIGA));
  const full = archive([...many, ...many.slice(5).map((e) => ({ ...e, id: `${e.id}b` }))]);
  const res = await call(await connect(full.fetch), "history", { ...args, sport: LIGA });
  assert.equal(full.asked().split(",").length, 20);
  assert.ok(!full.asked().includes("key3_x"), "a key with fewer events than the others");
  assert.match(res.body.note, /25 other keys.*key3_x/);
  assert.doesNotMatch(res.body.note, /Not read here/, "its own missing events are named once");
});

test("history buys nothing while the list that tells competitions apart is down, and says so when it goes down after the purchase", async () => {
  const listed = [listing("a", LIGA, LIGA), listing("b", "soccer_spain_la_liga", LIGA), listing("x", "soccer_spain_la_liga", "soccer_segunda")];
  const good = archive(listed, null, [game("a", LIGA), game("b", "soccer_spain_la_liga"), game("x", "soccer_spain_la_liga")]);
  let down = (u) => u.pathname === "/v2/events/state";
  const client = await connect((url, init) => (down(new URL(url)) ? Promise.resolve(new Response("{}", { status: 503 })) : good.fetch(url, init)));
  const args = { kind: "closing", date: "2026-12-20", sport: LIGA };
  const refused = await call(client, "history", args);
  assert.deepEqual([refused.isError, refused.body.status, good.past().length], [true, 503, 0]);
  // Down only after the purchase: all that was paid for is shown, and the note says nothing was sorted out.
  down = (u) => u.searchParams.has("eventIds");
  const whole = await call(client, "history", args);
  assert.deepEqual([ids(whole), whole.body.tokens.cost], [["a", "b", "x"], 12]);
  assert.match(whole.body.note, /could not be read/);
});

test("a page of past prices is paid for once, asked for twice at once, an hour later or read slowly", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = clock();
  Date.now = () => now;
  const args = { kind: "snapshot", date: "2026-12-17T12:00:00Z", sport: "soccer", limit: 5 };
  const bought = (stub) => stub.past().filter((u) => !isQuote(u)).length;

  // An assistant that stops waiting asks again while the first answer is still on its way.
  const one = archive([]);
  const client = await connect(one.fetch);
  const both = await Promise.all([call(client, "history", args), call(client, "history", args)]);
  assert.deepEqual([both.map((r) => [r.body.events.length, r.body.tokens.cost]), bought(one)], [[[5, 12], [5, 0]], 1]);
  now += 3_600_000;
  for (const cursor of [both[0].body.next_cursor, undefined]) assert.equal((await call(client, "history", { ...args, cursor })).body.tokens.cost, 0);
  assert.equal(bought(one), 1, "the past has not changed in an hour");

  // The API's own cursor to a second page dies in five minutes. Then the rows of the first are still there to read, and
  // the first asked for again is a new purchase, with a cursor that works.
  const two = archive([], "N2");
  const reader = await connect(two.fetch);
  const { next_cursor } = (await call(reader, "history", args)).body;
  now += 301_000;
  assert.equal((await call(reader, "history", { ...args, cursor: next_cursor })).body.tokens.cost, 0);
  assert.equal((await call(reader, "history", args)).body.tokens.cost, 12);
  assert.equal(bought(two), 2);

  // Reading a long page takes longer than that, so its first reply gives the cursor to the page after it.
  const slow = archive([], "N3");
  const long = await connect(slow.fetch);
  const page1 = (await call(long, "history", args)).body;
  const page2 = (await call(long, "history", { ...args, cursor: page1.next_page })).body;
  assert.equal(slow.past().at(-1).searchParams.get("cursor"), "N3");
  now += 3_600_000;
  for (const { next_cursor: on } of [page1, page2]) assert.deepEqual((await call(long, "history", { ...args, cursor: on })).body.tokens, { cost: 0 });
  assert.equal(bought(slow), 2);

  // A purchase that failed is not kept as an answer.
  let down = true;
  const flaky = archive([]);
  const back = await connect(async (url, init) => (down && !isQuote(new URL(url)) && !String(url).includes("events/state") ? new Response("{}", { status: 400 }) : flaky.fetch(url, init)));
  assert.equal((await call(back, "history", args)).isError, true);
  down = false;
  assert.equal((await call(back, "history", args)).body.events.length, 5);
});

test("rows paid for and not yet shown outlive other questions, and a repeat of their own that fails", async () => {
  // A long page of past prices, and a dozen short questions while it is being read.
  const args = { kind: "snapshot", date: "2026-12-17T12:00:00Z", sport: "soccer", limit: 5 };
  const client = await connect(archive([]).fetch);
  const { next_cursor } = (await call(client, "history", args)).body;
  for (let hour = 10; hour < 22; hour++) assert.equal((await call(client, "history", { ...args, date: `2026-12-16T${hour}:00:00Z`, limit: 100 })).body.more, undefined);
  assert.deepEqual((await call(client, "history", { ...args, cursor: next_cursor })).body.tokens, { cost: 0 });

  // A live board asked for again: refused for its price, then not answered at all.
  const live = shop(10, () => board(12));
  let down = false;
  const again = await connect((url, init) => (down ? Promise.resolve(new Response("{}", { status: 503 })) : live.fetch(url, init)));
  const ask = (more) => call(again, "odds", { ...oddsArgs, limit: 5, ...more });
  const first = (await ask()).body;
  assert.equal((await ask({ max_tokens: 1 })).body.error, "over_max_tokens");
  down = true;
  assert.equal((await ask()).body.status, 503);
  const rest = (await ask({ cursor: first.next_cursor })).body;
  assert.deepEqual([rest.events?.map((e) => e.event_id), rest.tokens], [[5, 6, 7, 8, 9].map((i) => `or_evt_${i}`), { cost: 0 }]);
});

test("the same question at the same moment with two caps: each is judged by its own", async () => {
  const { fetch, bought } = archive([]);
  const client = await connect(fetch);
  const ask = (max_tokens) => call(client, "history", { kind: "closing", date: "2026-12-17", sport: "soccer", limit: 5, max_tokens });
  const [low, high] = await Promise.all([ask(10), ask(1000)]);
  assert.deepEqual([low.body.error, low.body.max_tokens], ["over_max_tokens", 10]);
  assert.deepEqual([high.body.events?.length, high.body.tokens?.cost, bought()], [5, 12, 1]);
});

test("a cursor goes on from its own purchase, whatever was asked since, and from no other question", async () => {
  let rows = 12;
  const { fetch, calls, bought } = shop(10, () => board(rows));
  const client = await connect(fetch);
  const ask = (more) => call(client, "odds", { ...oddsArgs, ...more });
  const [first, again] = [(await ask({ limit: 8 })).body, (await ask({ limit: 5 })).body];
  rows = 0;
  assert.deepEqual((await ask({ limit: 8 })).body.events, []);
  const read = async (cursor) => (({ events, tokens }) => [events?.map((e) => e.event_id.slice(7)).join(), tokens])((await ask({ cursor, max_tokens: 900 })).body);
  assert.deepEqual([await read(first.next_cursor), await read(again.next_cursor)], [["8,9,10,11", { cost: 0 }], ["5,6,7,8,9,10,11", { cost: 0 }]]);
  assert.equal(bought().length, 3);

  // The API takes one question's cursor with another's, and passes over events without a word.
  const made = calls.length;
  for (const more of [{ sport: "tennis" }, { type: "2up" }, { commence_to: "2026-12-26" }]) {
    const res = await ask({ ...more, cursor: first.next_cursor });
    assert.deepEqual([res.isError, calls.length], [true, made], JSON.stringify(more));
    assert.match(res.body.message, /same other arguments.*Nothing was spent/);
  }
  const free = stub(() => [200, { meta: { next_cursor: null }, data: board(12).data }]);
  const lists = await connect(free.fetch);
  const { next_cursor } = (await call(lists, "events", { sport: "soccer", limit: 5 })).body;
  assert.equal((await call(lists, "events", { sport: "tennis", limit: 5, cursor: next_cursor })).isError, true);
  assert.equal((await call(lists, "events", { sport: "soccer", limit: 9, cursor: next_cursor })).body.events.length, 7);
});

test("the next page of past prices is read under the names the first was, and from no other day", async (t) => {
  clock(t, "2026-12-25T12:00:00Z");
  const listed = [listing("a", LIGA, LIGA), listing("b", "soccer_spain_la_liga", LIGA)];
  const { fetch, calls, past, bought } = archive(listed, "N2", [game("a", LIGA)]);
  const client = await connect(fetch);
  const args = { kind: "closing", date: "2026-12-20", sport: LIGA };
  const { next_cursor } = (await call(client, "history", args)).body;
  // A game under a new name, listed between the two pages, would move what the API's cursor points to.
  listed.push(listing("c", "soccer_another", LIGA));
  assert.equal((await call(client, "history", { ...args, date: "2026-12-19", cursor: next_cursor })).isError, true);
  assert.equal(bought(), 1);
  const looked = calls.length;
  await call(client, "history", { ...args, cursor: next_cursor });
  assert.deepEqual([...new Set(past().map((u) => u.searchParams.get("sports")))], [`${LIGA},soccer_spain_la_liga`]);
  assert.equal(past().at(-1).searchParams.get("cursor"), "N2");
  assert.equal(calls.length - looked, 3, "a quote, the page and the lookup of its ids");
});

test("a day whose prices are not out yet is asked for again, and an answer that could not be sorted is not kept for good", async (t) => {
  const later = clock(t, "2026-12-25T04:30:00Z");
  const listed = [listing("a", LIGA, LIGA, "2026-12-24T15:00:00Z"), listing("x", LIGA, "soccer_segunda", "2026-12-24T15:00:00Z")];
  let out = false, down = false;
  const { fetch, bought } = archive(listed, null, () => (out ? [game("x", LIGA), game("a", LIGA)] : []));
  const client = await connect((url, init) => (down && url.includes("eventIds") ? Promise.resolve(new Response("{}", { status: 503 })) : fetch(url, init)));
  const ask = async () => (await call(client, "history", { kind: "closing", date: "2026-12-24", sport: LIGA })).body;
  assert.deepEqual((await ask()).events, []);
  [out, down] = [true, true];
  const poor = await ask();
  assert.deepEqual([poor.events.map((e) => e.id), poor.tokens.cost], [["x", "a"], 12]);
  assert.match(poor.note, /could not be read.*check the teams/);
  down = false;
  assert.deepEqual((await ask()).tokens, { cost: 0 }, "a repeat within five minutes is not paid for twice");
  later(6 * MINUTE);
  assert.deepEqual((await ask()).events.map((e) => e.id), ["a"]);
  assert.equal(bought(), 3);
});

test("a month of days asked for at once can all be read to the end, and only what is read last is kept once it is much", async () => {
  const { fetch, bought } = archive([], null, (u) => rawBoard(12).data.map((e, i) => ({ ...e, home_team: `Home ${i} ${u.searchParams.get("date")}` })));
  const client = await connect(fetch);
  const ask = async (date, more) => (await call(client, "history", { kind: "closing", date, sport: "soccer", limit: 5, ...more })).body;
  const days = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
  const firsts = await Promise.all(days.map((day) => ask(day)));
  for (const [i, day] of days.entries()) {
    const rest = await ask(day, { limit: 100, cursor: firsts[i].next_cursor });
    assert.deepEqual([rest.events.length, rest.events[0].home_team, rest.tokens], [7, `Home 5 ${day}`, { cost: 0 }], day);
  }
  assert.equal(bought(), 30);

  // A page of past prices can be 70 MB long. A second game of 40 million characters is never shown here.
  const giant = { ...rawEvent, id: "giant", bookmakers: [{ key: "bet365", markets: [{ key: "h2h", outcomes: [{ name: "x".repeat(51_000_000), price: 2 }] }] }] };
  const slow = "date=2026-12-09", pages = archive([], null, (u) => (u.search.includes(slow) ? rawBoard(2).data : [rawEvent, giant]));
  let open;
  const gate = new Promise((r) => (open = r));
  const wide = await connect(async (url, init) => (url.includes(slow) && !url.includes("quote") && (await gate), pages.fetch(url, init)));
  const big = async (date, more) => (await call(wide, "history", { kind: "closing", date, sport: "soccer", limit: 1, ...more })).body;
  // Asked for first and answered last, when long pages have filled the memory: there to read, and for a second call.
  const early = big("2026-12-09");
  const [one, two] = [await big("2026-12-01"), await big("2026-12-02")];
  const twin = big("2026-12-09");
  open();
  assert.deepEqual([(await twin).tokens, (await big("2026-12-09", { cursor: (await early).next_cursor })).tokens], [{ cost: 0 }, { cost: 0 }]);
  assert.equal((await big("2026-12-01")).tokens.cost, 0, "read again, so now the last");
  await big("2026-12-03");
  assert.match((await big("2026-12-02", { cursor: two.next_cursor })).message, /are gone.*Nothing was spent/);
  assert.equal((await big("2026-12-01")).tokens.cost, 0);
  assert.equal(one.events.length, 1);
});

test("a next page is offered only while the API still takes its cursor", async (t) => {
  const later = clock(t, "2026-12-25T12:00:00Z");
  const client = await connect(archive([], "N2").fetch);
  const ask = async (more) => (await call(client, "history", { kind: "closing", date: "2026-12-17", sport: "soccer", limit: 5, ...more })).body;
  const first = await ask();
  assert.match(first.more, /next_page is the cursor to the page after this one, at a price of its own, and dies five minutes after this one was bought/);
  later(6 * MINUTE);
  const second = await ask({ cursor: first.next_cursor });
  const last = await ask({ cursor: second.next_cursor });
  assert.deepEqual([second.next_page, last.events.length, last.next_cursor], [undefined, 2, undefined]);
  for (const { more } of [second, last]) assert.match(more, /There is a page after this one.*ask again without cursor/);

  // Bought while its cursor lived, as the first reply advises, that page is there for good, and so is the way to it.
  const both = archive([], "N2");
  const reader = await connect(both.fetch);
  const read = async (cursor) => (await call(reader, "history", { kind: "closing", date: "2026-12-17", sport: "soccer", limit: 5, cursor })).body;
  const page1 = await read();
  await read(page1.next_page);
  later(6 * MINUTE);
  const rest = await read(page1.next_cursor);
  assert.match(rest.more, /next_page is the cursor to the page after this one, which is paid for too/);
  const end = await read(rest.next_cursor);
  for (const cursor of [rest.next_page, end.next_cursor, undefined]) assert.deepEqual((await read(cursor)).tokens, { cost: 0 });
  assert.deepEqual([end.more, both.bought()], [undefined, 2]);

  // Of three pages the third was never asked for: the second is still there after the first, and the day asked for anew
  // is a new purchase, or the third could not be reached.
  const three = archive([], (cursor) => ({ undefined: "N2", N2: "N3" })[cursor]);
  const long = await connect(three.fetch);
  const go = async (cursor) => (await call(long, "history", { kind: "closing", date: "2026-12-17", sport: "soccer", limit: 100, cursor })).body;
  const one = await go();
  await go(one.next_cursor);
  later(6 * MINUTE);
  const two = await go(one.next_cursor);
  assert.deepEqual([two.tokens, two.next_cursor], [{ cost: 0 }, undefined]);
  assert.match(two.more, /ask again without cursor/);
  const costs = [];
  for (let cursor, i = 0; i < 3; i++) ({ next_cursor: cursor } = await go(cursor).then((r) => (costs.push(r.tokens.cost), r)));
  assert.deepEqual([costs, three.bought()], [[12, 12, 12], 5]);
});

test("a closing day is read under that day's names alone, and nothing is bought for a day without a game", async (t) => {
  clock(t, "2026-12-25T12:00:00Z");
  const NBA = "basketball_usa_nba_competition", TWIN = "basketball_usa_nba";
  const listed = [
    listing("a", "basketball_nba", NBA), listing("college", "basketball_ncaa", NBA, "2026-12-29T19:00:00Z"), listing("eve", "basketball_nba", NBA, "2026-12-17T23:00:00Z"),
    listing("t", "basketball_nba", TWIN, "2026-12-18T19:00:00Z"), listing("u", "basketball_nba", TWIN, "2026-12-18T21:00:00Z"),
  ].map((e) => ({ ...e, region: "us" }));
  const { fetch, asked, bought } = archive(listed, null, [game("a", "basketball_nba")]);
  const client = await connect(fetch);
  const ask = (more) => call(client, "history", { kind: "closing", date: "2026-12-20", sport: NBA, region: "us", ...more });
  assert.deepEqual([(await ask()).body.events.map((e) => [e.id, e.competition_key]), asked()], [[["a", NBA]], `${NBA},basketball_nba`]);
  // Wrongly filed a week on: a board can hold it, so a snapshot asks for its name.
  await ask({ kind: "snapshot", date: "2026-12-20T12:00:00Z" });
  assert.equal(asked(), `${NBA},basketball_nba,basketball_ncaa`);
  // Abroad the API files the NBA under two competitions, day by day.
  const none = await ask({ date: "2026-12-18" });
  assert.deepEqual([none.body.events, none.body.tokens, bought()], [[], { cost: 0 }, 2]);
  assert.match(none.body.note, new RegExp(`no event of ${NBA} on that day, so nothing was bought.*${TWIN} \\(2\\)`));
  // On a day under both keys, the other's games can stand under a name that this one's have on other days alone.
  const both = [...listed, listing("v", "basketball_pro", NBA, "2026-12-30T19:00:00Z"), listing("w", "basketball_pro", TWIN), listing("x", "basketball_pro", TWIN, undefined, "w"), listing("y", "basketball_nba", TWIN)];
  const mixed = archive(both.map((e) => ({ ...e, region: "us" })), null, [game("a", "basketball_nba"), game("y", "basketball_nba")]);
  const day = await call(await connect(mixed.fetch), "history", { kind: "closing", date: "2026-12-20", sport: NBA, region: "us" });
  assert.deepEqual([ids(day), mixed.asked()], [["a"], `${NBA},basketball_nba`]);
  assert.match(day.body.note, new RegExp(`Not read here[^.]*${TWIN} \\(1\\)\\. .*1 event of this page is filed under other competitions`));
  // The list does not keep a game for ever: where it has none of the competition's around a day, the archive is asked.
  const old = archive([listing("next", "basketball_nba", NBA, "2028-02-05T19:00:00Z")], null, [game("a", "basketball_nba")]);
  Date.now = () => Date.parse("2028-02-01T12:00:00Z");
  assert.deepEqual(ids(await call(await connect(old.fetch), "history", { kind: "closing", date: "2026-12-20", sport: NBA })), ["a"]);
  assert.equal(old.asked(), `${NBA},basketball_nba`);
});

test("a snapshot is read under the names of games in play then, and of a season still months away", async (t) => {
  clock(t, "2026-12-25T12:00:00Z");
  const AFL = "aussie_rules_afl_competition";
  const listed = [
    listing("now", "soccer_laliga", LIGA, "2026-12-21T20:00:00Z"), listing("next", "soccer_spain_la_liga", LIGA, "2027-01-03T20:00:00Z"), listing("far", "aussie_rules_afl", AFL, "2027-03-17T08:30:00Z"),
    listing("old", "soccer_primera", LIGA, "2026-11-20T20:00:00Z"), listing("soon", "soccer_primera", "soccer_primera_femenina", "2026-12-22T11:00:00Z"), listing("later", "soccer_primera", "soccer_primera_femenina", "2026-12-22T21:00:00Z"),
    listing("over", "soccer_primera", "soccer_primera_femenina", "2026-12-21T16:00:00Z"), listing("playing", "soccer_primera", "soccer_primera_femenina", "2026-12-21T17:00:00Z"),
  ];
  const ask = async (sport, date) => {
    const { fetch, calls, asked } = archive(listed, null, []);
    const { note } = (await call(await connect(fetch), "history", { kind: "snapshot", date, sport })).body;
    const lists = calls.filter(({ url }) => url.pathname === "/v2/events/state" && !url.searchParams.get("cursor"));
    assert.ok(lists.length <= 3, "what is still to come is asked for once, not week by week");
    return [asked(), note];
  };
  const [liga, left] = await ask(LIGA, "2026-12-21T20:45:00Z");
  assert.equal(liga, `${LIGA},soccer_laliga,soccer_spain_la_liga`);
  assert.match(left, /Not read here, and listed from 4 hours before then to 24 after .*soccer_primera_femenina \(2\)/);
  const [names, note] = await ask(AFL, "2026-12-24T12:00:00Z");
  assert.equal(names, `${AFL},aussie_rules_afl`);
  assert.doesNotMatch(note, /not the key/);
});

test("football is soccer in past prices too, and a date goes to the API as it is", async () => {
  const { fetch, past, asked } = archive([listing("a", LIGA, LIGA)]);
  const client = await connect(fetch);
  await call(client, "history", { kind: "closing", date: "2026-12-20", sport: "football" });
  assert.equal(asked(), "soccer");
  await call(client, "history", { kind: "closing", date: "yesterday", sport: "soccer" });
  assert.equal(past().at(-1).searchParams.get("date"), "yesterday", "one that is none is the API's to refuse, with the dates it holds");
});

test("history passes on the archive's earliest date when a date is before it, and its cap refuses a dear call", async () => {
  const early = { error: { code: "date_out_of_range", message: "before the archive", earliest: "2026-11-16T00:00:00.000Z" } };
  const res = await call(await connect(stub(() => [400, early]).fetch), "history", { kind: "snapshot", date: "2026-11-01T00:00:00Z", sport: "soccer", region: "us" });
  assert.equal(res.isError, true);
  assert.deepEqual([res.body.error, res.body.earliest], ["date_out_of_range", "2026-11-16T00:00:00.000Z"]);

  const dear = stub((u) => (u.searchParams.get("quote") === "true" ? quote(900000) : [200, rawBoard(1)]));
  const refused = await call(await connect(dear.fetch), "history", { kind: "closing", date: "2026-11-17", sport: "soccer" });
  assert.equal(refused.body.error, "over_max_tokens");
  const priced = dear.calls.filter((c) => c.url.pathname !== "/v2/events/state");
  assert.deepEqual(priced.map((c) => [c.url.pathname, isQuote(c.url)]), [["/v2/historical/closing", true]], "free lookups and the quote");
});

test("bookmakers passes the region on, and regions lists the key's codes", async () => {
  const regions = { version: "v2", default_region: "uk", regions: [{ code: "uk" }, { code: "us" }] };
  const { fetch, calls } = stub((u) => [200, u.pathname === "/v2/regions" ? regions : { meta: {}, data: [{ key: "fanduel" }] }]);
  const client = await connect(fetch);
  assert.deepEqual((await call(client, "bookmakers", { region: "us" })).body.venues, [{ key: "fanduel" }]);
  assert.equal(calls.at(-1).url.searchParams.get("region"), "us");
  assert.deepEqual((await call(client, "regions")).body, regions);
});

test("event_odds gives the event once and its bookmakers as rows, and says when there is nothing", async () => {
  const { fetch } = shop(10, () => rawBoard(1));
  const res = await call(await connect(fetch), "event_odds", { id: "or_evt_0", limit: 2 });
  assert.deepEqual([res.body.id, res.body.home_team, res.body.meta.region], ["or_evt_0", "Home", "us"]);
  assert.deepEqual(res.body.bookmakers.map((b) => b.key), ["ladbrokes", "betfred"]);
  assert.match(res.body.more, /^1 more bookmakers not shown/);

  const none = await call(await connect(shop(0, () => rawBoard(0)).fetch), "event_odds", { id: "or_evt_9" });
  assert.equal(none.isError, false);
  assert.deepEqual(none.body.bookmakers, []);
  assert.match(none.body.note, /^No prices for this event/);
});

test("coverage reads one product as flat rows with its market keys, never sending the key", async () => {
  const keyless = fixture("v2-coverage.keyless.json");
  for (const key of [null, KEY]) {
    const { fetch, calls } = stub(() => [200, keyless]);
    const res = await call(await connect(fetch, key), "coverage", { product: "dutching", bookmaker: "7bet" });
    assert.equal(calls[0].headers.Authorization, undefined, "no header, key set or not");
    assert.deepEqual(res.body.rows, keyless.products.dutching.filter((r) => r.bookmaker === "7bet"));
    assert.deepEqual(res.body.markets, keyless.markets.dutching);
  }

  const unknown = await call(await connect(stub(() => [200, keyless]).fetch), "coverage", { product: "nope" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.body.message, /products: /);
});

test("API errors come back as tool errors with the code and the valid values", async () => {
  const { fetch } = stub((u) => (u.searchParams.get("quote") === "true" ? [400, fixture("error-400.unknown_bookmaker.json")] : [500, {}]));
  const res = await call(await connect(fetch), "odds", { ...oddsArgs, bookmakers: ["nope"] });
  assert.equal(res.isError, true);
  assert.equal(res.body.error, "unknown_bookmaker");
  assert.ok(res.body.valid.includes("bet365"));
});

test("a 402 keeps the cost, the balance and when it renews", async () => {
  const short = { error: { code: "insufficient_tokens", message: "not enough tokens", cost: 12, remaining: 3, resets_at: "2026-11-01T00:00:00Z", request_id: "or_req_1" } };
  const { fetch } = stub((u) => (u.searchParams.get("quote") === "true" ? quote(12) : [402, short]));
  const res = await call(await connect(fetch), "odds", oddsArgs);
  assert.equal(res.isError, true);
  assert.deepEqual(
    [res.body.error, res.body.cost, res.body.remaining, res.body.resets_at, res.body.request_id],
    ["insufficient_tokens", 12, 3, "2026-11-01T00:00:00Z", "or_req_1"],
  );
});

test("the key never appears in any tool output or error", async () => {
  // A server that echoes the key everywhere: in error messages, in valid lists and in data.
  const echo = (u) => {
    if (u.pathname === "/v2/usage") return [200, { plan: KEY, key: { id: KEY } }];
    return [400, { error: { code: "bad_request", message: `echo ${KEY}`, request_id: KEY, valid: [KEY] } }];
  };
  const calls = [
    ["sports", {}],
    ["events", { sport: "soccer" }],
    ["bookmakers", {}],
    ["coverage", {}],
    ["odds", oddsArgs],
    ["event_odds", { id: "or_evt_1" }],
    ["raw_odds", { sport: "soccer", region: "us,global" }],
    ["history", { kind: "closing", date: "2026-11-16", sport: "soccer", region: "us" }],
    ["regions", {}],
    ["usage", {}],
  ];
  const client = await connect(stub(echo).fetch);
  for (const [name, args] of calls) {
    const { text } = await call(client, name, args);
    assert.ok(!text.includes(KEY), `${name} leaked the key: ${text}`);
    assert.ok(text.includes("[hidden]"), `${name} reached the echo`);
  }

  // A key with a quote mark reaches the reply text JSON-escaped; that form is hidden too.
  const quoted = `${KEY}"x`;
  const echoQuoted = (u) => [400, { error: { code: "bad_request", message: `echo ${quoted}` } }];
  const escaped = await call(await connect(stub(echoQuoted).fetch, quoted), "usage");
  assert.ok(!escaped.text.includes(JSON.stringify(quoted).slice(1, -1)), escaped.text);
  assert.ok(!escaped.body.message.includes(quoted), escaped.text);

  // A key a header cannot carry is refused by the client before any request, without echoing it.
  const bad = `${KEY}\nsecond_line`;
  const refused = await call(await connect(stub(echo).fetch, bad), "usage");
  assert.equal(refused.isError, true);
  assert.ok(!refused.text.includes("second_line"), refused.text);
});

test("a missing key, or a setting the editor left unfilled, is explained before any request is made", async () => {
  for (const key of [null, "", " ", "${ODDSRELAY_KEY}", "${env:ODDSRELAY_KEY}", "$ODDSRELAY_KEY"]) {
    const { fetch, calls } = stub(() => [500, {}]);
    const res = await call(await connect(fetch, key), "odds", oddsArgs);
    assert.equal(res.body.error, "missing_key", String(key));
    assert.equal(calls.length, 0);
  }
});

test("package.json, server.json and the server agree on name and version", () => {
  const pkg = read("../package.json");
  const reg = read("../server.json");
  assert.equal(VERSION, pkg.version);
  assert.equal(reg.version, pkg.version);
  assert.equal(reg.name, pkg.mcpName);
  const [npm] = reg.packages;
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version);
  assert.equal(npm.transport.type, "stdio");
  assert.deepEqual(
    npm.environmentVariables.map((v) => [v.name, v.isSecret]),
    [["ODDSRELAY_KEY", true]],
  );
});

test("the MCPB manifest matches package.json and the server's tools, and hands the key over as ODDSRELAY_KEY", async () => {
  const pkg = read("../package.json");
  const mcpb = read("../manifest.json");
  assert.equal(mcpb.version, pkg.version);
  assert.equal(mcpb.server.entry_point, pkg.bin["oddsrelay-mcp"]);
  const { tools } = await (await connect(stub(() => [500, {}]).fetch)).listTools();
  assert.deepEqual(mcpb.tools.map((t) => t.name).sort(), tools.map((t) => t.name).sort());
  assert.equal(mcpb.server.mcp_config.env.ODDSRELAY_KEY, "${user_config.api_key}");
  assert.equal(mcpb.user_config.api_key.sensitive, true);
  assert.equal(mcpb.user_config.api_key.required, true);
});

test("the Gemini CLI manifest matches package.json and asks for the key as ODDSRELAY_KEY, by name only", () => {
  const pkg = read("../package.json");
  const gem = read("../gemini-extension.json");
  assert.equal(gem.version, pkg.version);
  assert.deepEqual(gem.mcpServers, { oddsrelay: { command: "npx", args: ["-y", pkg.name] } });
  assert.deepEqual(gem.settings.map((s) => [s.envVar, s.sensitive]), [["ODDSRELAY_KEY", true]]);
});

test("the catalogues' one line fits the open registry, and the text they search holds the words builders type", () => {
  const lines = ["../server.json", "../package.json", "../gemini-extension.json", "../manifest.json"].map((f) => read(f).description);
  assert.equal(new Set(lines).size, 1);
  assert.ok(lines[0].length <= 100); // the registry refuses more
  for (const f of ["../plugin.json", "../.cursor-plugin/plugin.json", "../.antigravity-plugin/plugin.json", "../.claude-plugin/plugin.json", "../plugin/.claude-plugin/plugin.json"])
    assert.match(read(f).description, /sports betting odds/i, f);
  // GitHub's list, which VS Code shows, matches a search word for word against this line and the README
  const text = `${lines[0]} ${readFileSync(new URL("../README.md", import.meta.url), "utf8")}`.toLowerCase().replace(/\s+/g, " ");
  for (const w of ["sports betting", "sports odds", "betting odds", "odds api", "bookmaker", "sportsbook", "historical odds", "in-play", "odds comparison", "arbitrage", "matched betting", "football", "horse racing", "tennis", "nba"]) assert.ok(text.includes(w), w);
});

test("CHANGELOG.md has an entry for package.json's version, which the release notes are made from", () => {
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  assert.ok(changelog.split("\n").some((l) => l.startsWith(`## ${read("../package.json").version} `)));
});

test("every devDependency is kept out of the bundle by .mcpbignore", () => {
  const ignored = readFileSync(new URL("../.mcpbignore", import.meta.url), "utf8").split("\n").map((l) => l.trim());
  for (const dep of Object.keys(read("../package.json").devDependencies)) {
    const scope = dep.split("/")[0];
    assert.ok(ignored.includes(`node_modules/${dep}`) || ignored.includes(`node_modules/${scope}`), dep);
  }
});

test("the Claude Code plugin starts this version from npm and asks for the key as a sensitive setting", () => {
  const pkg = read("../package.json");
  const plugin = read("../.claude-plugin/plugin.json");
  assert.equal(plugin.version, pkg.version);
  assert.deepEqual(plugin.mcpServers, {
    oddsrelay: { command: "npx", args: ["-y", `${pkg.name}@${pkg.version}`], env: { ODDSRELAY_KEY: "${user_config.api_key}" } },
  });
  assert.equal(plugin.userConfig.api_key.sensitive, true);
  assert.equal(plugin.userConfig.api_key.required, true);
  const market = read("../.claude-plugin/marketplace.json");
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [[plugin.name, "./"]]);
});

test("the directory plugin in plugin/ is the skill alone, the same skill as the server's, at this version", () => {
  const pkg = read("../package.json");
  const plugin = read("../plugin/.claude-plugin/plugin.json");
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.mcpServers, undefined);
  assert.equal(plugin.userConfig, undefined);
  const skill = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  assert.equal(skill("../plugin/skills/oddsrelay/SKILL.md"), skill("../skills/oddsrelay/SKILL.md"));
});

// These editors may run the command in their copy of this repository. If it names this version, or none, npx mistakes that
// folder for the package and starts nothing. "latest" always comes from npm.
const FROM_NPM = ["-y", "oddsrelay-mcp@latest"];

test("the open plugin files and Cursor's start the server from npm and take the key by name only", () => {
  const pkg = read("../package.json");
  const open = read("../plugin.json");
  const cursor = read("../.cursor-plugin/plugin.json");
  const mcp = read("../mcp.json");
  assert.deepEqual([open.version, cursor.version], [pkg.version, pkg.version]);
  assert.equal(open.$schema.replace("/plugin.", "/mcp."), mcp.$schema, "both files name the same version of the format");
  assert.deepEqual(mcp.mcpServers, {
    oddsrelay: { type: "stdio", command: "npx", args: FROM_NPM, env: { ODDSRELAY_KEY: "${ODDSRELAY_KEY}" } },
  });
  // Cursor fills ${NAME} only when the manifest declares it.
  assert.deepEqual([Object.keys(cursor.variables.properties), cursor.variables.required], [["ODDSRELAY_KEY"], ["ODDSRELAY_KEY"]]);
  assert.ok(existsSync(new URL(`../${cursor.logo}`, import.meta.url)));
});

test("Antigravity's plugin files start the server from npm, ask for the key and hold what its marketplace wants", () => {
  const pkg = read("../package.json");
  const plugin = read("../.antigravity-plugin/plugin.json");
  assert.equal(plugin.version, pkg.version);
  // Its schema refuses any other field; its marketplace wants these filled: https://antigravity.google/docs/build-plugins
  const known = ["$schema", "name", "displayName", "description", "version", "disabled", "logo", "suggestedPrompts", "skills", "author", "homepage", "repository", "license", "keywords", "extensions"];
  assert.deepEqual(Object.keys(plugin).filter((k) => !known.includes(k)), []);
  for (const k of ["name", "displayName", "description", "logo", "author"]) assert.ok(plugin[k], k);
  assert.equal(plugin.suggestedPrompts.length, 3);
  assert.ok(existsSync(new URL(`../${plugin.logo}`, import.meta.url)));
  const { oddsrelay, ...others } = read("../mcp_config.json").mcpServers;
  assert.deepEqual(others, {});
  assert.deepEqual([oddsrelay.command, oddsrelay.args], ["npx", FROM_NPM]);
  assert.deepEqual(oddsrelay.env, { ODDSRELAY_KEY: "${ODDSRELAY_KEY}" });
  // It fills ${NAME} only when the server declares it.
  assert.deepEqual(oddsrelay.variables.map((v) => v.name), ["ODDSRELAY_KEY"]);
});

test("every skill's name is its folder's, and every file it links is there", () => {
  const root = new URL("../skills/", import.meta.url);
  const names = readdirSync(root);
  assert.deepEqual(names.sort(), ["build-with-oddsrelay", "oddsrelay"]);
  for (const name of names) {
    const text = readFileSync(new URL(`${name}/SKILL.md`, root), "utf8");
    assert.match(text, new RegExp(`^---\nname: ${name}\ndescription: .{1,1024}\n---\n`));
    for (const [, link] of text.matchAll(/\]\((?!https?:)([^)#]+)\)/g)) assert.ok(existsSync(new URL(`${name}/${link}`, root)), link);
  }
});
