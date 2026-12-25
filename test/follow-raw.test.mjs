// The board follower the building skill hands out: skills/build-with-oddsrelay/assets/follow-raw.mjs. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { walk } from "../skills/build-with-oddsrelay/assets/follow-raw.mjs";

const book = (key, price, markets = ["h2h"]) => ({ key, markets: markets.map((m) => ({ key: m, outcomes: [{ name: "Home", price }] })) });
const event = (id, ...bookmakers) => ({ id, home_team: `Home ${id}`, bookmakers });
/** One reply. Its board was published as it was asked for, unless meta says when. */
const page = (data, meta = {}, cost = 10) => ({ data: { meta: { processed_at: new Date(Date.now()).toISOString(), next_cursor: null, ...meta }, data }, tokens: { cost } });
const shape = (board) => Object.fromEntries([...board].map(([id, e]) => [id, e.bookmakers.map((b) => `${b.key} ${b.markets.map((m) => m.key)} ${b.markets[0]?.outcomes[0].price}`)]));

/** A client whose raw() answers from a list, one reply a call, and keeps what it was asked. Its replies carry no Date header. */
function client(...replies) {
  const asked = [];
  return { asked, raw: async (params) => (asked.push(params), replies.shift()) };
}

test("a full walk, then only what changed: removals first, other bookmakers and markets kept", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = Date.parse("2026-12-26T12:00:40.500Z");
  Date.now = () => now;

  const c = client(
    page([event("a", book("x", 2), book("y", 3, ["h2h", "btts"]), book("z", 9))], { next_cursor: "P2" }),
    page([event("b", book("x", 4)), event("c", book("x", 5))]),
    page([event("a", book("x", 2.5)), event("d", book("x", 6))], {
      removed_since: "2026-12-26T12:00:25Z",
      removed: {
        events: [{ id: "b", reason: "in_play" }],
        bookmakers: [{ event_id: "a", bookmaker: "z" }, { event_id: "gone", bookmaker: "x" }],
        markets: [{ event_id: "a", bookmaker: "y", market: "btts" }, { event_id: "c", bookmaker: "x", market: "h2h" }],
      },
    }, 1),
  );
  const filters = { region: "uk", sports: "soccer" };
  const first = await walk(filters, undefined, c);
  assert.deepEqual([first.cost, first.board.size], [20, 3]);
  assert.deepEqual(c.asked.map((q) => [q.region, q.limit, q.updatedSince, q.cursor]), [["uk", 250, undefined, undefined], ["uk", 250, undefined, "P2"]]);

  now += 30_000;
  const second = await walk(filters, first, c);
  assert.equal(c.asked.at(-1).updatedSince, "2026-12-26T12:00:25Z", "15 seconds before the last walk began");
  assert.deepEqual(shape(second.board), { a: ["y h2h 3", "x h2h 2.5"], d: ["x h2h 6"] }, "c lost its last market, so it is no longer on the board");
  assert.equal(second.cost, 1);
});

test("the board is read whole again when the record of what left it does not reach back far enough", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = Date.parse("2026-12-26T12:00:40Z");
  Date.now = () => now;
  const c = client(page([event("a", book("x", 2))]), page([], { removed_since: "2026-12-26T12:01:00Z" }, 1), page([event("b", book("x", 3))]));
  let last = await walk({}, undefined, c);
  now += 30_000;
  last = await walk({}, last, c);
  assert.deepEqual([[...last.board.keys()], last.cost, c.asked.at(-1).updatedSince], [["b"], 11, undefined]);
});

test("a board that stands still is followed from when it was published, so nothing that lands when it moves is missed", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = Date.parse("2026-12-26T12:00:50Z");
  Date.now = () => now;
  const old = { processed_at: "2026-12-26T12:00:00.500Z" };
  const changes = (data, meta) => page(data, { removed_since: "2026-12-26T11:59:45Z", ...meta }, 1);

  // Read 50 seconds after it was published. Prices stamped since then reach the next board all at once.
  const c = client(page([event("a", book("x", 2))], old), changes([event("a", book("x", 3))]));
  let last = await walk({}, undefined, c);
  now += 25_000;
  last = await walk({}, last, c);
  assert.deepEqual([c.asked[1].updatedSince, shape(last.board).a], ["2026-12-26T11:59:45Z", ["x h2h 3"]], "15 seconds before that board, not before that walk");

  // Still for minutes: asked no further back than a tenth of the price reaches, then read whole once it moves.
  const still = client(page([event("a", book("x", 2))], old), changes([], old), changes([], old), changes([], { removed_since: "2026-12-26T12:01:05Z" }), page([event("a", book("x", 4))]));
  now = Date.parse("2026-12-26T12:00:50Z");
  last = await walk({}, undefined, still);
  for (let i = 0; i < 3; i++) {
    now += 45_000;
    last = await walk({}, last, still);
  }
  const back = still.asked.slice(1, 4).map((q, i) => (Date.parse("2026-12-26T12:00:50Z") + (i + 1) * 45_000 - Date.parse(q.updatedSince)) / 1000);
  assert.deepEqual([back, still.asked.length, shape(last.board).a], [[110, 115, 115], 5, ["x h2h 4"]]);
});

test("a follow-up too late, or for other filters, is a full walk, and the API's clock counts, not this computer's", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = Date.parse("2026-12-26T12:00:00Z");
  Date.now = () => now;
  const full = (n) => page([event(`e${n}`, book("x", n))]);
  const c = client(full(1), full(2), full(3));
  let last = await walk({ sports: "soccer" }, undefined, c);
  now += 91_000;
  last = await walk({ sports: "soccer" }, last, c);
  assert.deepEqual([[...last.board.keys()], c.asked.at(-1).updatedSince], [["e2"], undefined], "91 seconds later");
  now += 10_000;
  last = await walk({ sports: "tennis" }, last, c);
  assert.deepEqual([[...last.board.keys()], c.asked.at(-1).updatedSince], [["e3"], undefined], "another question");

  // This computer runs 90 seconds fast: the reply's Date says so.
  const api = () => new Date(now - 90_000);
  const dated = (data, meta, cost) => ({ ...page(data, { processed_at: api().toISOString(), ...meta }, cost), headers: new Headers({ date: api().toUTCString() }) });
  now = Date.parse("2026-12-26T12:01:30Z");
  const replies = [];
  const fast = { asked: [], raw: async (params) => (fast.asked.push(params), dated(...replies.shift())) };
  replies.push([[event("e1", book("x", 1))]], [[], { removed_since: "2026-12-26T11:59:45Z" }, 1]);
  last = await walk({}, undefined, fast);
  now += 30_000;
  await walk({}, last, fast);
  assert.deepEqual(fast.asked.map((q) => q.updatedSince), [undefined, "2026-12-26T11:59:45Z"], "15 seconds before the first board, by the API's clock");
});

test("filters that would go wrong without a word are refused before anything is asked", async () => {
  const c = client(page([]));
  await assert.rejects(walk({ eventIds: [] }, undefined, c), /eventIds is empty/);
  await assert.rejects(walk({ requireBookmakers: ["bet365"] }, undefined, c), /requireBookmakers/);
  await assert.rejects(walk({ dateFormat: "unix" }, undefined, c), /dateFormat/);
  assert.equal(c.asked.length, 0);
});
