// The board follower the building skill hands out: skills/build-with-oddsrelay/assets/follow-raw.mjs. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { walk } from "../skills/build-with-oddsrelay/assets/follow-raw.mjs";

const book = (key, price, markets = ["h2h"]) => ({ key, markets: markets.map((m) => ({ key: m, outcomes: [{ name: "Home", price }] })) });
const event = (id, ...bookmakers) => ({ id, home_team: `Home ${id}`, bookmakers });
const page = (data, meta = {}, cost = 10) => ({ data: { meta: { processed_at: "t1", next_cursor: null, ...meta }, data }, tokens: { cost } });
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
      processed_at: "t2",
      removed_since: "2026-12-26T12:00:25Z",
      removed: {
        events: [{ id: "b", reason: "in_play" }],
        bookmakers: [{ event_id: "a", bookmaker: "z" }, { event_id: "gone", bookmaker: "x" }],
        markets: [{ event_id: "a", bookmaker: "y", market: "btts" }],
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
  assert.deepEqual(shape(second.board), { a: ["y h2h 3", "x h2h 2.5"], c: ["x h2h 5"], d: ["x h2h 6"] });
  assert.equal(second.cost, 1);
});

test("the board is read whole again when something can have left it unseen", async (t) => {
  const clock = Date.now;
  t.after(() => (Date.now = clock));
  let now = Date.parse("2026-12-26T12:00:40Z");
  Date.now = () => now;
  const full = () => page([event("a", book("x", 2))]);

  // The record of removals starts later than the walk asked for.
  const short = client(full(), page([], { processed_at: "t2", removed_since: "2026-12-26T12:01:00Z" }, 1), page([event("b", book("x", 3))], { processed_at: "t2" }));
  let last = await walk({}, undefined, short);
  now += 30_000;
  last = await walk({}, last, short);
  assert.deepEqual([[...last.board.keys()], last.cost, short.asked.at(-1).updatedSince], [["b"], 11, undefined]);

  // The board's own time stood still for 30 seconds, then moved: one whole read once it moves, none while it stands.
  const still = client(full(), page([], { removed_since: "2026-12-26T12:00:00Z" }, 1), page([], { processed_at: "t3", removed_since: "2026-12-26T12:00:00Z" }, 1), page([event("c", book("x", 4))], { processed_at: "t3" }));
  last = await walk({}, undefined, still);
  now += 30_000;
  last = await walk({}, last, still);
  assert.deepEqual([[...last.board.keys()], still.asked.length], [["a"], 2]);
  now += 30_000;
  last = await walk({}, last, still);
  assert.deepEqual([[...last.board.keys()], still.asked.length], [["c"], 4]);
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

  // This computer runs 90 seconds slow: the reply's Date says so.
  const dated = (reply) => ({ ...reply, headers: new Headers({ date: new Date(now + 90_000).toUTCString() }) });
  now = Date.parse("2026-12-26T12:00:00Z");
  const slow = client(dated(full(1)), dated(page([], { removed_since: "2026-12-26T12:00:00Z" }, 1)));
  last = await walk({}, undefined, slow);
  now += 30_000;
  await walk({}, last, slow);
  assert.equal(slow.asked[1].updatedSince, "2026-12-26T12:01:15Z", "15 seconds before the first walk began, by the API's clock");
});

test("an empty list of ids is refused: the API would read it as every event", async () => {
  const c = client(page([]));
  await assert.rejects(walk({ eventIds: [] }, undefined, c), /eventIds is empty/);
  assert.equal(c.asked.length, 0);
});
