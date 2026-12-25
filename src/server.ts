import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InsufficientTokensError, OddsRelay, OddsRelayError, OverBudgetError } from "oddsrelay";
import type { EventState, FetchLike, Page, RawEvent, Result, Sport, Tokens } from "oddsrelay";
import { z } from "zod";

/** This package's version. package.json, server.json and manifest.json carry it too; tests keep them equal. */
export const VERSION = "0.3.0";

/** The most tokens a call may spend when the assistant passes no max_tokens. */
const DEFAULT_MAX_TOKENS = 500;

/** Characters of rows per reply, roughly 10k tokens of JSON: under the size where MCP clients start to warn. */
const REPLY_BUDGET = 30_000;

/** How long the rows a call paid for and did not show are kept: as long as the API's own cursors live. */
const KEEP_MS = 5 * 60_000;
const KEEP_CALLS = 10;

const INSTRUCTIONS =
  "Read-only tools for the OddsRelay odds API. sports, events, bookmakers, regions, coverage and usage cost no " +
  "tokens. odds, raw_odds, event_odds and history spend tokens from the user's account: each asks the API for a " +
  "price first and refuses when that price is above max_tokens, so nothing is spent past that limit. Rows a call " +
  "paid for and did not show cost nothing more: pass its next_cursor back as cursor within five minutes. Market " +
  "names differ from board to board: coverage lists each product's own. Regions: " +
  "raw_odds, event_odds, history and the lists serve every region the regions tool names; odds (the matched " +
  "boards) and exchange prices are for the UK & Ireland (region uk) only, so outside uk read prices with " +
  "raw_odds. Look up keys with sports and bookmakers in the same region before calling, name the markets and " +
  "bookmakers you want, and ask the user before calling again with a higher max_tokens.";

const NO_KEY = {
  error: "missing_key",
  message:
    "ODDSRELAY_KEY is not set, so nothing was asked. The user puts their key where their editor or assistant keeps " +
    "this server's settings, or in the ODDSRELAY_KEY environment variable, then restarts the server: never in the " +
    "chat. A new key: https://app.oddsrelay.io/signup",
};

/** Said with an empty reply: a market name that belongs to another board is no error to the API, it only finds nothing. */
const NOTHING =
  "No events with these filters, so nothing was spent. Market names differ from board to board: the total is over_under " +
  "on raw and in history, totals on standard and dutching. coverage lists each product's own.";

/** What brings each tool's price down, for a call refused over max_tokens. */
const CHEAPER = {
  odds: "On standard and dutching, name fewer bookmakers or markets; the other boards cost the same whatever you name.",
  raw_odds: "Pass the ids of the events you want instead of a sport, or name fewer bookmakers and markets.",
  event_odds: "Name fewer markets or bookmakers.",
  history: "A page costs the same whatever you name, so narrower filters do not help.",
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };
// Not read-only to a client: each call spends the user's tokens, so clients that confirm such calls will ask first.
const SPENDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const BOARDS = ["standard", "2up", "dutching", "each-way", "extra-place", "bog"] as const;

/** Each history route's largest page. A page costs the same whatever it holds, so the largest is always asked for. */
const HISTORY_PAGE = { snapshot: 250, closing: 50 } as const;

// Every key the API hands out (sports, venues, markets) fits this, soccer_süper_lig too; a comma never does, so one
// value stays one value. No \p{L} here: a client in another language may not be able to read the pattern.
const key = z.string().regex(/^[^\s,A-Z]+$/, "a lowercase key such as soccer or william_hill");
const keys = (max: number) => z.array(key).min(1).max(max);
const region = key
  .optional()
  .describe(
    "One region code from the regions tool, such as uk or us. Left out, the API uses uk, or refuses with " +
      "region_required and names the code to send.",
  );
const regionList = z
  .string()
  .regex(/^[a-z0-9_-]+(,[a-z0-9_-]+)*$/, "one lowercase region code, or codes joined by commas with no spaces, such as us,global")
  .optional()
  .describe(
    "One region code, or several international codes joined by commas (us,global), read as one board and priced " +
      "as their sum. uk is always asked alone. Left out, the API uses uk, or refuses with region_required and " +
      "names the code to send.",
  );
const inPlay = z
  .enum(["exclude", "include", "only"])
  .optional()
  .describe(
    "exclude (the default for a sport): pre-match events only. include (the default for ids): in-play events too. " +
      "only: in-play events alone.",
  );
const time = z.string().optional();
const latest = time
  .describe("Latest start time, ISO 8601. A date alone means the end of that day (UTC)")
  .transform((t) => (t && /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T23:59:59Z` : t));
const cursor = z.string().optional().describe("next_cursor from the previous reply, with the same other arguments");
const limit = (rows: string, byDefault: number, rest = "next_cursor reaches the rest") =>
  z.number().int().min(1).max(100).default(byDefault).describe(`Most ${rows} to return; ${rest}`);
const maxTokens = z
  .number()
  .int()
  .min(0)
  .default(DEFAULT_MAX_TOKENS)
  .describe("Refuse the call when its quoted price is above this many tokens. Ask the user before raising it.");

export interface ServerOptions {
  /** A fetch to use instead of the global one. Tests pass a stub. */
  fetch?: FetchLike;
}

/** The OddsRelay MCP server: read-only tools over the OddsRelay client, keyed from ODDSRELAY_KEY. */
export function createServer(options: ServerOptions = {}): McpServer {
  const given = process.env.ODDSRELAY_KEY?.trim();
  // An editor that fills in no variables hands over the text of its settings file, such as ${ODDSRELAY_KEY}.
  const apiKey = given?.startsWith("$") ? undefined : given;
  // The key as it would appear raw and inside a JSON string; neither form may reach a tool's output.
  const secrets = apiKey ? [apiKey, JSON.stringify(apiKey).slice(1, -1)] : [];
  const hide = (text: string) => secrets.reduce((out, s) => out.replaceAll(s, "[hidden]"), text);
  const reply = (body: unknown, isError = false): CallToolResult => ({
    content: [{ type: "text", text: hide(JSON.stringify(body)) }],
    ...(isError ? { isError } : {}),
  });

  // A fresh client per call, so no ETag is sent and a repeat call never comes back as a 304 without data.
  // keyed false sends no key at all (an empty apiKey makes the client keyless).
  async function run(work: (client: OddsRelay) => Promise<unknown>, cheaper = "", keyed = true): Promise<CallToolResult> {
    if (keyed && !apiKey) return reply(NO_KEY, true);
    try {
      return reply(await work(new OddsRelay({ apiKey: keyed ? apiKey : "", fetch: options.fetch })));
    } catch (err) {
      return reply(explain(err, cheaper), true);
    }
  }

  // What the last few calls bought, by what was asked: the promise of it, so a call still under way counts.
  const kept = new Map<string, { until: number; got: Promise<Bought> }>();

  /**
   * What a call bought, from the cursor's row on. While its rows are kept, going on from them buys nothing. Once they
   * are gone, our cursor is refused: the board has moved on, so the same place in a new one could pass over events. A
   * first call buys anew, but not in the past, which does not change: there the same question has the same answer.
   */
  async function sell(
    tool: string,
    { cursor, limit, max_tokens: _cap, ...filters }: { cursor?: string; limit: number; max_tokens: number },
    noun: string,
    buy: (apiCursor: string | undefined) => Promise<Bought>,
  ): Promise<Record<string, unknown>> {
    const at = unpack(cursor);
    const past = tool === "history";
    const id = JSON.stringify([tool, filters, at.api]);
    const held = cursor || past ? kept.get(id) : undefined;
    const left = held && (Date.now() < held.until || (past && at.skip > 0)) ? held : undefined;
    if (at.skip > 0 && !left) {
      throw new Error(
        "the rows this cursor goes on from are gone: they are kept five minutes, for the same other arguments. Nothing " +
          "was spent. Call again without cursor to read the board as it is now, at a price of its own",
      );
    }
    const sold = left ?? { until: Date.now() + KEEP_MS, got: buy(at.api).then((b) => ({ ...b, rows: b.rows.flatMap(parts) })) };
    kept.delete(id);
    kept.set(id, sold);
    for (const oldest of kept.keys()) if (kept.size > KEEP_CALLS) kept.delete(oldest);
    const drop = () => void (kept.get(id) === sold && kept.delete(id));
    const got = await sold.got.catch((err) => {
      drop();
      throw err;
    });
    const out = page(got.rows, got.next, at, limit, noun);
    if (out.more) out.more += ". They are paid for, and kept five minutes from when they were asked for";
    else if (!cursor && !past) drop();
    // The API's cursor to a next page dies in five minutes, so a first page that has one is worth buying again by then.
    if (past && !got.next) sold.until = Infinity;
    return { ...(got.rows.length ? {} : { note: NOTHING }), ...got.about, ...out, tokens: left ? { cost: 0 } : got.tokens };
  }

  const server = new McpServer({ name: "oddsrelay", version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "sports",
    {
      title: "Sports",
      description:
        "Finds the sport and competition keys that odds, raw_odds, history and events take as sport. Without search " +
        "it lists every sport's own key. With words, such as premier league or nba, it lists the competitions whose " +
        "name has them all; with a sport's name, that sport's competitions. shared marks a name several competitions " +
        "use: tell their events apart by the teams. Serves every region, one region code a call. Costs no tokens.",
      inputSchema: {
        search: z.string().optional().describe("Words from a sport's or a competition's name, such as england championship"),
        region,
        limit: limit("competitions", 100, "a note counts the rest"),
      },
      annotations: READ_ONLY,
    },
    (a) =>
      run(async (c) => {
        const rows: Sport[] = [];
        let next: string | undefined;
        do {
          const part = body(await c.sports({ region: a.region, cursor: next }));
          rows.push(...part.data);
          next = part.meta.next_cursor ?? undefined;
        } while (next);
        return findSports(rows, a.search ?? "", a.limit);
      }),
  );

  server.registerTool(
    "events",
    {
      title: "Events",
      description:
        "Lists the events of one sport with their ids, for event_odds and raw_odds; status started marks those in " +
        "play. Serves every region, one region code a call. Costs no tokens. Paged: pass next_cursor back as cursor.",
      inputSchema: {
        sport: key.describe("Which sport: tennis, or a competition key from the sports tool"),
        region,
        commence_from: time.describe("Earliest start time, ISO 8601"),
        commence_to: latest,
        cursor,
        limit: limit("events", 25),
      },
      annotations: READ_ONLY,
    },
    (a) =>
      run(async (c) => {
        const at = unpack(a.cursor);
        const { meta, data } = body(await c.events({
          sport: a.sport,
          region: a.region,
          commenceTimeFrom: a.commence_from,
          commenceTimeTo: a.commence_to,
          cursor: at.api,
        }));
        return page(data, meta.next_cursor, at, a.limit, "events");
      }),
  );

  server.registerTool(
    "bookmakers",
    {
      title: "Bookmakers",
      description:
        "Lists the bookmaker and exchange keys of one region, the values odds, raw_odds, event_odds, history and " +
        "coverage take. Serves every region, one region code a call; the exchanges are in the UK & Ireland (uk) " +
        "only. Costs no tokens.",
      inputSchema: { region },
      annotations: READ_ONLY,
    },
    (a) => run(async (c) => ({ venues: body(await c.bookmakers({ region: a.region })).data })),
  );

  server.registerTool(
    "regions",
    {
      title: "Regions",
      description:
        "Lists the region codes this key reads, with each region's name and whether it has matched boards and " +
        "exchanges (the UK & Ireland, uk, only). Costs no tokens.",
      annotations: READ_ONLY,
    },
    () => run(async (c) => body(await c.regions())),
  );

  server.registerTool(
    "coverage",
    {
      title: "Coverage",
      description:
        "Shows which bookmakers carry which sports on one product, and that product's market keys (the values " +
        "odds and raw_odds take as markets). Filter by bookmaker or sport. Product raw is served in every region; " +
        "the six matched products in the UK & Ireland (region uk) only. Costs no tokens and sends no key.",
      inputSchema: {
        product: key.default("standard").describe("standard, 2up, dutching, each-way, extra-place, bog or raw"),
        bookmaker: key.optional().describe("Only this bookmaker or exchange key"),
        sport: key.optional().describe("Only this sport, such as soccer"),
        region,
        limit: limit("rows", 50, "a note counts the rest"),
      },
      annotations: READ_ONLY,
    },
    (a) =>
      // Read without a key: only that view lists each product's market keys.
      run(async (c) => {
        const cov = body(await c.coverage({ region: a.region }));
        if (!("markets" in cov)) throw new Error("coverage came back without market keys");
        const all = cov.products[a.product];
        if (!all) throw new Error(`no product "${a.product}" in coverage; products: ${Object.keys(cov.products).join(", ")}`);
        const rows = all.filter((r) => (!a.bookmaker || r.bookmaker === a.bookmaker) && (!a.sport || r.sport === a.sport));
        const shown = rows.slice(0, fit(rows, a.limit));
        const more = `${rows.length - shown.length} more rows not shown: raise limit (up to 100) or narrow the filters`;
        return {
          region: cov.region,
          generated_at: cov.generated_at,
          product: a.product,
          markets: cov.markets[a.product],
          rows: shown,
          ...(shown.length < rows.length ? { more } : {}),
        };
      }, "", false),
  );

  server.registerTool(
    "odds",
    {
      title: "Odds",
      description:
        "Reads a matched board (bookmaker back prices with exchange lay prices) for one sport at the bookmakers " +
        "you name. The matched boards are for the UK & Ireland (region uk) only: any other region is refused with " +
        "product_not_in_region, so read prices there with raw_odds. Spends tokens: priced first, and refused when " +
        "it would cost more than max_tokens. One price buys every event the filters keep: pass next_cursor back as " +
        "cursor within five minutes for those not shown, at no cost.",
      inputSchema: {
        type: z.enum(BOARDS).describe("Which matched board"),
        sport: key.describe("Which sport: soccer, or a competition key from the sports tool such as soccer_english_premier_league"),
        bookmakers: keys(40).describe("Bookmaker keys from the bookmakers tool"),
        exchanges: keys(4).optional().describe("Exchange keys; left out, every exchange on the board"),
        markets: keys(20).optional().describe("Market keys such as h2h, or totals; coverage lists each board's own. Left out, every market"),
        commence_from: time.describe("Earliest start time, ISO 8601"),
        commence_to: latest,
        region,
        cursor,
        limit: limit("events", 100),
        max_tokens: maxTokens,
      },
      annotations: SPENDS,
    },
    (a) =>
      run((c) =>
        sell("odds", a, "events", async (apiCursor) => {
          // The board comes whole, so only our own cursors go on from it.
          if (apiCursor) throw new Error("cursor not recognised: pass next_cursor exactly as the previous reply gave it");
          const params = {
            region: a.region,
            sports: a.sport,
            bookmakers: a.bookmakers,
            exchanges: a.exchanges,
            markets: a.markets,
            commenceTimeFrom: a.commence_from,
            commenceTimeTo: a.commence_to,
          };
          return bought(await c.odds(a.type, params, { maxTokens: a.max_tokens }));
        }),
      CHEAPER.odds),
  );

  server.registerTool(
    "raw_odds",
    {
      title: "Raw odds",
      description:
        "Reads the raw board: each bookmaker's own prices for the events of one sport, or for the events whose ids " +
        "you pass. For one competition, one day, what is in play or a few events, pass ids, listed at no cost by " +
        "events: a competition's key, a time window or in_play alone costs as much as the whole sport. Serves every " +
        "region: region takes one code, or several international " +
        "codes joined by commas (us,global) read as one board; uk is asked alone, and exchange prices are in uk " +
        "only. Name markets and bookmakers to keep the price down and the reply short. Spends tokens: priced first, " +
        "and refused when it would cost more than max_tokens. Paged: pass next_cursor back as cursor within five " +
        "minutes; each page of limit events is priced by the prices it holds, and going on inside a page already " +
        "read costs nothing.",
      inputSchema: {
        sport: key.optional().describe("Which sport: soccer, or a competition key from the sports tool. Or pass ids"),
        ids: keys(50).optional().describe("Event ids from the events tool, instead of sport"),
        region: regionList,
        bookmakers: keys(40).optional().describe("Only these bookmaker or exchange keys, from the bookmakers tool for the region"),
        markets: keys(20).optional().describe("Only these market keys, such as h2h or over_under; coverage lists product raw's keys"),
        in_play: inPlay,
        commence_from: time.describe("Earliest start time, ISO 8601"),
        commence_to: latest,
        cursor,
        limit: limit("events", 10),
        max_tokens: maxTokens,
      },
      annotations: SPENDS,
    },
    (a) =>
      run((c) =>
        sell("raw_odds", a, "events", async (apiCursor) => {
          if (!a.sport === !a.ids) throw new Error("pass sport, or ids from the events tool: one of the two");
          const params = {
            region: a.region,
            sports: a.sport,
            eventIds: a.ids,
            bookmakers: a.bookmakers,
            markets: a.markets,
            // An event asked for by id is wanted whether or not it has kicked off since it was listed.
            inPlay: a.in_play ?? (a.ids ? "include" : undefined),
            commenceTimeFrom: a.commence_from,
            commenceTimeTo: a.commence_to,
            limit: a.limit,
            cursor: apiCursor,
          };
          return bought(await c.raw(params, { maxTokens: a.max_tokens }));
        }),
      CHEAPER.raw_odds),
  );

  server.registerTool(
    "history",
    {
      title: "Historical odds",
      description:
        "Reads historical odds for one sport: the raw board as it stood at a time you name (kind snapshot), or a UTC " +
        "day's opening and closing prices (kind closing). Serves every region, one region code a call: the UK & " +
        "Ireland (uk) from 17 October 2026, with exchange prices beside the bookmakers'; each other region from " +
        "16 November 2026, bookmakers only. A date outside the archive is refused with date_out_of_range and the " +
        "earliest or latest date it holds. A day is added the night after it ends, so read today's prices with " +
        "raw_odds. Spends tokens: priced first, and refused when it would cost more than max_tokens. Paged: each " +
        "page holds up to 250 events of a snapshot or 50 of a closing day at one price, whatever you name and " +
        "whatever limit is, and going on inside a page already read costs nothing: pass next_cursor back as cursor " +
        "within five minutes. A game can come twice, under an id it had before and under the one it has now.",
      inputSchema: {
        kind: z.enum(["snapshot", "closing"]).describe("snapshot: the board at one time. closing: one day's opening and closing prices"),
        date: z.string().describe("snapshot: a time, ISO 8601, such as 2026-11-16T12:00:00Z. closing: a UTC day, YYYY-MM-DD"),
        sport: key.describe(
          "Which sport: soccer, or a competition key from the sports tool, not one marked shared. The other keys its " +
            "events are filed under are read with it, and a note names them",
        ),
        region,
        bookmakers: keys(40).optional().describe("Only these bookmaker keys"),
        exchanges: keys(4).optional().describe("Only these exchange keys (region uk)"),
        markets: keys(20).optional().describe("Only these market keys, such as h2h"),
        bookmakers_only: z.boolean().optional().describe("true: leave the exchanges out"),
        cursor,
        limit: limit("events", 100),
        max_tokens: maxTokens,
      },
      annotations: SPENDS,
    },
    (a) =>
      run((c) =>
        sell("history", a, "events", async (apiCursor) => {
          const { others, pick, note } = await pastEvents(c, a.sport, a.region, a.date);
          const params = {
            date: a.date,
            sports: [a.sport, ...others],
            region: a.region,
            bookmakers: a.bookmakers,
            exchanges: a.exchanges,
            markets: a.markets,
            bookmakersOnly: a.bookmakers_only,
            limit: HISTORY_PAGE[a.kind],
            cursor: apiCursor,
          };
          const price = { maxTokens: a.max_tokens };
          const got = a.kind === "closing" ? bought(await c.closing(params, price)) : bought(await c.historyRaw(params, price));
          if (!got.rows.length) return { ...got, about: { ...got.about, note: `${NOTHING} A day is added the night after it ends.` } };
          return { ...got, about: { ...got.about, note }, rows: pick(got.rows as RawEvent[]) };
        }),
      CHEAPER.history),
  );

  server.registerTool(
    "event_odds",
    {
      title: "Event odds",
      description:
        "Reads one event's prices (id from events or odds) at each bookmaker and exchange carrying it, before kick-off " +
        "or in play. Name the markets, and the bookmakers when you know them: the price falls with each. Serves every " +
        "region, one region code a call. Needs a key that can read raw odds. Spends tokens: priced first, and " +
        "refused when it would cost more than max_tokens. Pass next_cursor back as cursor within five minutes for " +
        "the bookmakers not shown, at no cost.",
      inputSchema: {
        id: key.describe("An event id such as or_evt_da71d5873e85"),
        bookmakers: keys(40).optional().describe("Only these bookmaker or exchange keys"),
        markets: keys(20).optional().describe("Only these market keys, such as h2h"),
        region,
        cursor,
        limit: limit("bookmakers", 100),
        max_tokens: maxTokens,
      },
      annotations: SPENDS,
    },
    (a) =>
      run((c) =>
        sell("event_odds", a, "bookmakers", async (apiCursor) => {
          if (apiCursor) throw new Error("cursor not recognised: pass next_cursor exactly as the previous reply gave it");
          // Read from the raw board by id: the event route charges for every bookmaker and market, whatever is named.
          const params = { region: a.region, eventIds: a.id, bookmakers: a.bookmakers, markets: a.markets, inPlay: "include" as const };
          const { about, rows, tokens } = bought(await c.raw(params, { maxTokens: a.max_tokens }));
          const [event] = rows as RawEvent[];
          if (!event) {
            const note =
              "No prices for this event with these filters now: it may be over, off the board or without these markets. " +
              "Nothing was spent.";
            return { about: { ...about, note }, rows: [], next: null, tokens };
          }
          const { bookmakers, ...rest } = event;
          return { about: { ...about, ...rest }, rows: bookmakers, next: null, tokens };
        }),
      CHEAPER.event_odds),
  );

  server.registerTool(
    "usage",
    {
      title: "Usage",
      description: "Shows this key's plan, token balance, reset time, scope and the regions it reads. Costs no tokens.",
      annotations: READ_ONLY,
    },
    () => run(async (c) => body(await c.usage())),
  );

  return server;
}

/** The reply's data. The server's clients send no ETag, so a 304 cannot happen; this only narrows the type. */
function body<T>(res: Result<T>): T {
  if (res.notModified) throw new Error("unexpected 304 Not Modified");
  return res.data;
}

/** One priced call's rows, what they are about (the API's meta), the API's cursor for the next page, and the cost. */
interface Bought {
  about: Record<string, unknown>;
  rows: unknown[];
  next: string | null;
  tokens: { cost: number | undefined; remaining: Tokens["remaining"] };
}

function bought<T>(res: Result<Page<T>>): Bought {
  const { meta, data } = body(res);
  const { next_cursor: next, ...rest } = meta;
  return { about: { meta: rest }, rows: data, next, tokens: { cost: res.tokens.cost, remaining: res.tokens.remaining } };
}

/** The client's types have no competition_key yet: null where a name belongs to several competitions. */
type Competition = Sport & { competition_key?: string | null };

/** A sport's own key, from the group its competitions are listed in: Ice Hockey is ice_hockey. */
const sportOf = (row: Sport) => row.group.toLowerCase().replace(/[^a-z0-9]+/g, "_");

const wordsIn = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The sports list, searched. A competition goes by several names, and its competition key reads them all, so that key
 * stands for them. First the competitions whose own name has the words, then those found by another of their names,
 * then the names several competitions share.
 */
function findSports(rows: Competition[], search: string, limit: number): Record<string, unknown> {
  const sports = new Set(rows.map(sportOf));
  const words = wordsIn(search);
  if (!words.length) return { sports: [...sports].sort(), note: "Each key reads the whole sport. Search to find a competition's key." };
  const typed = words.join("_");
  const sport = [typed === "football" ? "soccer" : typed].find((s) => sports.has(s));
  const hit = (row: Competition) => {
    if (sport) return sportOf(row) === sport;
    const name = wordsIn(`${row.key} ${row.title}`);
    // One or two letters are a word of their own (serie a); longer ones may be the start of one.
    const has = (word: string) => name.some((n) => (word.length < 3 ? n === word : n.startsWith(word)));
    return words.every((w) => has(w) || (w === "football" && has("soccer")));
  };
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const found = new Map<string, { rank: number; row: { key: string; title: string; shared?: true } }>();
  const boards = new Set<string>();
  for (const row of rows.filter(hit)) {
    const own = byKey.get(row.competition_key ?? row.key) ?? row;
    const shared = !row.competition_key;
    found.set(own.key, { rank: shared ? 2 : hit(own) ? 0 : 1, row: { key: own.key, title: own.title, ...(shared ? { shared } : {}) } });
    row.markets.forEach((m) => boards.add(m));
  }
  const list = [...found.values()].sort((x, y) => x.rank - y.rank).map((f) => f.row);
  const shown = list.slice(0, fit(list, limit));
  return {
    ...(sport ? { sport } : {}),
    competitions: shown,
    ...(shown.length < list.length ? { more: `${list.length - shown.length} more not shown: add a word, such as the country` } : {}),
    ...(list.length ? {} : { note: "No competition's name has all these words: try fewer, or leave search out for the sports." }),
    // Empty abroad, where there is no matched board.
    ...(boards.size ? { matched_markets: [...boards].sort() } : {}),
  };
}

/** The first whole day on the API's list of past events. The archive itself is four weeks older in the UK & Ireland. */
const LISTED_FROM = Date.UTC(2026, 10, 15);

/** A past event as the API lists it. The client's types have no competition_key yet. */
type Listed = EventState & { competition_key?: string | null };

/** The keys to ask for besides the competition's own, its own rows out of a page of past prices, and what to say. */
interface Past {
  others: string[];
  pick: (page: RawEvent[]) => object[];
  note?: string;
}

/**
 * Past prices go by sport_key alone: one competition's events are filed under several, and other competitions' events
 * under the same ones. The free list of events in the week from `date` says whose each is. A whole sport is no event's
 * competition, so it is read as asked.
 */
async function pastEvents(c: OddsRelay, sport: string, region: string | undefined, date: string): Promise<Past> {
  const alone: Past = { others: [], pick: (page) => page };
  try {
    // With no zone the API reads a time as UTC, and JavaScript as this computer's own.
    const start = Math.max(Date.parse(/T[\d:.]+$/.test(date) ? `${date}Z` : date), LISTED_FROM);
    const iso = (at: number) => `${new Date(at).toISOString().slice(0, 19)}Z`;
    const [commenceTimeFrom, commenceTimeTo] = [iso(start), iso(start + 7 * 86_400_000 - 1000)];
    const states = ["scheduled", "started", "gone", "merged"];
    const listed = new Map<string, Listed>();
    let mine: Listed[];
    let cursor: string | undefined;
    do {
      const { meta, data } = body(await c.eventsState({ sports: sport, region, states, commenceTimeFrom, commenceTimeTo, cursor }));
      for (const e of data) listed.set(e.id, e);
      mine = [...listed.values()].filter((e) => e.competition_key === sport);
      if (!mine.length) return alone;
      cursor = meta.next_cursor ?? undefined;
    } while (cursor);
    const others = [...new Set(mine.flatMap((e) => e.sport_key ?? []))].filter((k) => !k.startsWith(sport)).sort();
    if (others.length > 19) throw new Error("more keys than one call takes");
    return {
      others,
      pick: (page) =>
        page.flatMap((e) => {
          // An event merged into another goes by that one: by its competition, and once where the page holds both.
          const first = listed.get(e.id);
          const now = listed.get(first?.merged_into ?? "") ?? first;
          const merged_into = now && now.id !== e.id ? now.id : undefined;
          if (merged_into && page.some((other) => other.id === merged_into)) return [];
          const whose = now?.competition_key ?? (e as { competition_key?: string | null }).competition_key;
          const at = String(e.commence_time);
          const unlisted = at < commenceTimeFrom || at > commenceTimeTo;
          const own = whose ? whose === sport : e.sport_key.startsWith(sport) || unlisted;
          return own ? [merged_into ? { merged_into, ...e } : e] : [];
        }),
      note:
        "Past prices go by each event's sport_key. " +
        (others.length ? `This competition's events are filed under ${others.join(", ")} too, so those were read with it. ` : "") +
        "Other competitions' events were left out. One that starts more than a week after the date, or before 15 November " +
        "2026, can be another competition's: check its teams. merged_into is the id an event has now: where that id is " +
        "here too, it is one game twice.",
    };
  } catch {
    const note =
      `The free list that tells competitions apart could not be used, so this is what is filed under ${sport} alone. For a ` +
      "competition, some of its events can be missing and others' among these: check the teams.";
    return { ...alone, note };
  }
}

/** How many of the first `limit` rows fit in `room` characters: always at least one when there are any. */
function fit(rows: unknown[], limit: number, room = REPLY_BUDGET): number {
  let n = 0;
  for (let size = 0; n < Math.min(limit, rows.length); n++) {
    size += JSON.stringify(rows[n]).length;
    if (n > 0 && size > room) break;
  }
  return n;
}

const PARTS = ["bookmakers", "markets", "outcomes", "back"];

/** A row longer than `room`, as several: the same one again, each with the next of its bookmakers, markets or outcomes. */
function split(row: unknown, room: number): object[] {
  const { ...rest } = row as Record<string, unknown>;
  const part = PARTS.find((p) => Array.isArray(rest[p]));
  if (!part || JSON.stringify(row).length <= room) return [rest];
  const left = room - JSON.stringify({ ...rest, [part]: [] }).length;
  const pieces = (rest[part] as unknown[]).flatMap((r) => split(r, left));
  const rows = [];
  for (let n; pieces.length; pieces.splice(0, n)) {
    n = fit(pieces, pieces.length, left);
    rows.push({ ...rest, [part]: pieces.slice(0, n) });
  }
  return rows;
}

/** A row as it is, or in the parts a reply can hold, each saying which it is. */
function parts(row: unknown): object[] {
  const rows = split(row, REPLY_BUDGET);
  return rows.length > 1 ? rows.map((r, i) => ({ part: `${i + 1} of ${rows.length}`, ...r })) : rows;
}

interface At {
  /** Rows already shown of what the last call read. */
  skip: number;
  /** The API's own cursor for that page; none on the first page. */
  api: string | undefined;
}

/** Our cursor is "<skip>:<the API's cursor>", so a page cut short resumes at its first row not shown. */
function unpack(cursor: string | undefined): At {
  const m = cursor?.match(/^(\d+):(.*)$/);
  return m ? { skip: Number(m[1]), api: m[2] || undefined } : { skip: 0, api: cursor || undefined };
}

/** What was read, from row `skip`, cut to fit. next_cursor goes on from the first row not shown, then with the API's own. */
function page(all: unknown[], next: string | null, at: At, limit: number, noun: string): Record<string, unknown> {
  const rows = all.slice(at.skip);
  const n = fit(rows, limit);
  const shown = { [noun]: rows.slice(0, n) };
  if (n === rows.length) return { ...shown, ...(next ? { next_cursor: next } : {}) };
  const pieces = rows.some((r) => (r as { part?: string }).part) ? ", or parts of one," : "";
  const more = `${rows.length - n} more ${noun}${pieces}${next ? " of this page" : ""} not shown: pass next_cursor back as cursor`;
  return { ...shown, more, next_cursor: `${at.skip + n}:${at.api ?? ""}` };
}

function explain(err: unknown, cheaper: string): Record<string, unknown> {
  if (err instanceof OverBudgetError) {
    return {
      error: "over_max_tokens",
      message:
        `This call is priced at ${err.quote.cost} tokens, above max_tokens ${err.maxTokens}, so it was not made and ` +
        `nothing was spent. ${cheaper} Ask the user before calling again with a higher max_tokens.`,
      cost: err.quote.cost,
      max_tokens: err.maxTokens,
      remaining: err.quote.remaining,
    };
  }
  if (err instanceof InsufficientTokensError) {
    const { code, message, cost, remaining, resetsAt, requestId } = err;
    return { error: code, message, cost, remaining, resets_at: resetsAt, request_id: requestId };
  }
  if (err instanceof OddsRelayError) {
    const { code, status, message, body, requestId } = err;
    return { error: code, status, message, valid: body?.valid, earliest: body?.earliest, latest: body?.latest, request_id: requestId };
  }
  return { error: "client_error", message: err instanceof Error ? err.message : String(err) };
}
