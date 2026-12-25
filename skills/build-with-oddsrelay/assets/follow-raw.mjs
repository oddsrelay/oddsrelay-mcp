// Keeps OddsRelay's raw board in memory: one full walk, then only what changed, for a tenth to a fifth of the price.
// Copy it into your project. Needs Node 18, `npm install oddsrelay` and ODDSRELAY_KEY in the environment.
//
//   import { walk } from "./follow-raw.mjs";
//   const filters = { region: "uk", sports: "soccer", markets: "h2h", bookmakers: ["bet365", "ladbrokes"] };
//   let last;
//   for (;;) {
//     last = await walk(filters, last); // last.board: Map of event id -> event. last.cost: tokens this walk took
//     await new Promise((done) => setTimeout(done, 30_000));
//   }
//
// Follow within 90 seconds of the last walk: a later one, or one with other filters, is a full walk again. A walk that
// throws can be run again with the same `last`. Stop on 401, 402 and 403, which trying again does not mend.
import { OddsRelay } from "oddsrelay";

/** Each walk uses a client of its own: a kept one remembers ETags, and can be answered 304 with no data. */
export async function walk(filters, last, client = new OddsRelay()) {
  if (filters.eventIds?.length === 0) throw new RangeError("eventIds is empty: the API would read that as every event");
  const start = Date.now();
  const asked = JSON.stringify(filters);
  // More than 120 seconds back a follow-up costs more than a full walk, and other filters are another board.
  if (last?.asked !== asked || start - last.start > 90_000) last = undefined;
  // Changes since 15 seconds before the last walk began: one can reach the board a little after its own time stamp.
  const updatedSince = last && `${new Date(last.began - 15_000).toISOString().slice(0, 19)}Z`;
  const board = last?.board ?? new Map();
  let cost = 0;
  let cursor;
  let first;
  let began = start;
  do {
    const res = await client.raw({ ...filters, limit: 250, updatedSince, cursor });
    const { meta, data } = res.data;
    cost += res.tokens.cost ?? 0;
    if (!first) {
      first = meta;
      // By the API's clock, not this computer's: a clock that runs fast would ask for too little and miss changes.
      began += Date.parse(res.headers?.get("date")) - Date.now() || 0;
    }
    if (last && !cursor && missed(last, meta)) {
      const whole = await walk(filters, undefined, client);
      return { ...whole, cost: whole.cost + cost };
    }
    apply(board, meta.removed, data);
    cursor = meta.next_cursor;
  } while (cursor);
  const moved = first.processed_at === last?.processed_at ? last.moved : began;
  return { board, cost, asked, start, began, processed_at: first.processed_at, moved };
}

/** Whether something can have left unseen: removals are not kept that far back, or the board stood still for 30 seconds. */
function missed(last, meta) {
  const gap = Date.parse(meta.removed_since) > last.began - 14_000;
  return gap || (meta.processed_at !== last.processed_at && last.began - last.moved >= 30_000);
}

/** One page: first what left the board (on the first page only), then the events, each with the bookmakers that changed. */
export function apply(board, removed, events) {
  for (const e of removed?.events ?? []) board.delete(e.id);
  for (const { event_id, bookmaker } of removed?.bookmakers ?? []) {
    const event = board.get(event_id);
    if (event) event.bookmakers = event.bookmakers.filter((b) => b.key !== bookmaker);
  }
  for (const { event_id, bookmaker, market } of removed?.markets ?? []) {
    const book = board.get(event_id)?.bookmakers.find((b) => b.key === bookmaker);
    if (book) book.markets = book.markets.filter((m) => m.key !== market);
  }
  for (const event of events) {
    const changed = new Set(event.bookmakers.map((b) => b.key));
    const rest = (board.get(event.id)?.bookmakers ?? []).filter((b) => !changed.has(b.key));
    board.set(event.id, { ...event, bookmakers: [...rest, ...event.bookmakers] });
  }
}
