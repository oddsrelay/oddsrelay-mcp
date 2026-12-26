import { createHash, randomUUID } from "node:crypto";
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

/** How long a live board's rows can be read on: as long as the API's own cursors live. */
const KEEP_MS = 5 * 60_000;

/** How much is kept, in characters of JSON, and one page more. With every market in it, a page of past prices can be 70 million. */
const KEEP_CHARS = 100_000_000;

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
  odds: "On standard and dutching, name the markets you want, or fewer bookmakers; the other boards cost the same whatever you name.",
  raw_odds: "Pass the ids of the events you want instead of a sport, and name the markets and bookmakers you want.",
  event_odds: "Name the markets you want, or fewer bookmakers.",
  history: "A page costs the same whatever you name: narrower filters shorten the reply, not the price.",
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

  // What calls bought, each under a name of its own, which its cursors carry. The one read last comes last.
  const kept = new Map<string, Kept>();

  /**
   * What a call bought, from the cursor's row on. Going on from rows that are still kept buys nothing. Once they are gone
   * the cursor is refused: a live board has moved on, so the same place in a new one could pass over events. A first call
   * buys anew, but not in the past, which does not change: there the same question has the same answer.
   */
  async function sell(
    tool: string,
    args: { cursor?: string; limit: number; max_tokens: number },
    noun: string,
    buy: (apiCursor: string | undefined, pageBefore: Bought | undefined) => Promise<Bought>,
  ): Promise<Record<string, unknown>> {
    const { cursor, limit, max_tokens: _cap, ...filters } = args;
    const past = tool === "history";
    const question = questionOf(tool, filters);
    const { of, skip, api } = readCursor(cursor, question);
    const inTime = (k: Kept) => Date.now() < k.until;
    // What there is no need to buy again: the same page after the same one, or an answer of the past that stands.
    const inHand = (api: string | undefined, of: string): Kept | undefined =>
      [...kept.values()].find((k) => k.question === question && k.api === api && ((!!api && k.of === of && (past || inTime(k))) || (past && stands(k))));
    // The way on from it is open, or the pages after it are here to the last.
    const stands = (k: Kept): boolean => {
      const on = inTime(k) || !k.next ? undefined : inHand(k.next, k.id);
      return inTime(k) || (!!on && stands(on));
    };
    const from = kept.get(of);
    // A cursor to more of a page we hold, or one to the API's next page.
    const more = of !== "" && !api;
    if (more && !(from && (past || inTime(from)))) {
      throw new Error(
        "the rows this cursor goes on from are gone: a live board's are kept five minutes, and of long lists only those " +
          "read last. Nothing was spent. Call again without cursor, at a price of its own, and name the markets and " +
          "bookmakers you want: that keeps a list short",
      );
    }
    const held = more ? from : inHand(api, of);
    const sold: Kept = held ?? {
      id: randomUUID().slice(0, 8),
      question,
      of,
      api,
      until: Date.now() + KEEP_MS,
      size: 0,
      got: (async () => pack(await buy(api, await from?.got)))(),
    };
    kept.set(sold.id, sold);
    let got: Packed;
    try {
      got = await sold.got;
    } catch (err) {
      kept.delete(sold.id);
      // It was another call's purchase, refused by that call's cap: this one has its own.
      if (held) return sell(tool, args, noun, buy);
      throw err;
    }
    const { about, rows, own, next } = got;
    // Read last, so it comes last, also when others came in while it was under way.
    kept.delete(sold.id);
    kept.set(sold.id, sold);
    sold.size = rows.reduce((n, row) => n + row.length, 0);
    sold.next = next;
    // Nothing found is nothing bought, and it may be there the next time. The past does not change, but the API's cursor
    // to a next page dies, so a first page that has one is worth buying again by then; so is one that was never sorted.
    if (!rows.length) kept.delete(sold.id);
    else if (past && !next && !got.unsorted) sold.until = Infinity;
    let room = KEEP_CHARS;
    for (const k of [...kept.values()].reverse()) {
      // One still under way has no size yet, and stays.
      if (room < 0 && k.size) kept.delete(k.id);
      room -= k.size;
    }

    // What was asked for comes first. What else was on the page is there for a call that goes on past it.
    const end = skip + fit(rows.slice(skip, more && skip >= own ? undefined : own), limit);
    const out: Record<string, unknown> = { [noun]: rows.slice(skip, end).map((row) => JSON.parse(row)) };
    const paidFor = next ? inHand(next, sold.id) : undefined;
    const nextPage = next && (paidFor || inTime(sold)) ? cursorTo(question, { of: sold.id, api: next }) : undefined;
    const say: string[] = [];
    if (end < rows.length) {
      const pieces = rows.some((row) => row.startsWith('{"part"')) ? ", or parts of one," : "";
      const what = end < own ? `${own - end} more ${noun}${pieces}` : `${rows.length - end} ${noun}${pieces} of other competitions`;
      say.push(
        `${what}${next ? " of this page" : ""} not shown: pass next_cursor back as cursor.`,
        `They are paid for, and kept ${past ? "here to read" : "five minutes from when they were asked for"}.`,
      );
      out.next_cursor = cursorTo(question, { of: sold.id, skip: end });
      if (nextPage) {
        say.push(
          "next_page is the cursor to the page after this one, " +
            (paidFor
              ? "which is paid for too."
              : "at a price of its own, and dies five minutes after this one was bought: if that page is wanted too, pass it " +
                "first and read both afterwards."),
        );
        out.next_page = nextPage;
      }
    } else if (nextPage) out.next_cursor = nextPage;
    if (next && !nextPage) {
      say.push("There is a page after this one, and the API's cursor to it has died: to reach it, ask again without cursor, at a price of its own.");
    }
    if (say.length) out.more = say.join(" ");
    return { ...(rows.length ? {} : { note: NOTHING }), ...about, ...out, tokens: held ? { cost: 0 } : got.tokens };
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
        const { cursor, limit, ...filters } = a;
        const question = questionOf("events", filters);
        const { skip, api } = readCursor(cursor, question);
        const { meta, data } = body(await c.events({
          sport: a.sport,
          region: a.region,
          commenceTimeFrom: a.commence_from,
          commenceTimeTo: a.commence_to,
          cursor: api,
        }));
        const end = skip + fit(data.slice(skip), limit);
        const next = meta.next_cursor;
        const more = `${data.length - end} more events${next ? " of this page" : ""} not shown: pass next_cursor back as cursor`;
        return {
          events: data.slice(skip, end),
          ...(end < data.length ? { more, next_cursor: cursorTo(question, { skip: end, api }) } : next ? { next_cursor: cursorTo(question, { api: next }) } : {}),
        };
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
        markets: keys(20).optional().describe("Market keys such as h2h, or totals; coverage lists each board's own. Left out, every market, which costs far more on standard and dutching"),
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
        sell("odds", a, "events", async () => {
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
        markets: keys(20).optional().describe("Only these market keys, such as h2h or over_under; coverage lists product raw's keys. Left out, every market, which costs far more"),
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
        "raw_odds. Spends tokens: priced first, and refused when it would cost more than max_tokens. Name the markets " +
        "and bookmakers you want: the price is the same, and the reply far shorter. Paged: each page holds up to 250 " +
        "events of a snapshot or 50 of a closing day at one price, whatever limit is, and going on inside a page " +
        "already bought costs nothing: pass next_cursor back as cursor. " +
        "next_page is the cursor to the page after it, and dies in five minutes: pass it before reading a long page to " +
        "its end. A game can come twice: under an id it had before and under the one it has now, or on a closing day " +
        "under one id, with a commence_time and prices for each stay on the board. A game whose start moved to the next " +
        "day can be on both days. Of two stays, the later one with a close_price is the one to give.",
      inputSchema: {
        kind: z.enum(["snapshot", "closing"]).describe("snapshot: the board at one time. closing: one day's opening and closing prices"),
        date: z.string().describe("snapshot: a time, ISO 8601, such as 2026-11-16T12:00:00Z. closing: a UTC day, YYYY-MM-DD"),
        sport: key.describe(
          "Which sport: soccer, or a competition key from the sports tool; one marked shared only when there is no other, " +
            "as it can bring several competitions. The other keys its events are filed under are read with it, and a note names them. " +
            "Two keys with one title can be one league: ask for one first, as the other's events can come with it (a note counts " +
            "them), and for the other only if a game is still missing",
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
        sell("history", a, "events", async (apiCursor, pageBefore) => {
          // The API's cursor is a place in one list, so the next page is asked for under the same names as the one before.
          const asked = pageBefore?.asked ?? (await pastKeys(c, a.kind, a.sport === "football" ? "soccer" : a.sport, a.region, a.date));
          if (!asked.sports.length) return { about: { note: asked.note }, rows: [], next: null, tokens: { cost: 0, remaining: undefined } };
          const params = {
            date: a.date,
            sports: asked.sports,
            region: a.region,
            bookmakers: a.bookmakers,
            exchanges: a.exchanges,
            markets: a.markets,
            bookmakersOnly: a.bookmakers_only,
            limit: HISTORY_PAGE[a.kind],
            cursor: apiCursor,
          };
          const price = { maxTokens: a.max_tokens };
          const got = { asked, ...(a.kind === "closing" ? bought(await c.closing(params, price)) : bought(await c.historyRaw(params, price))) };
          const say = (...said: (string | undefined)[]) => ({ ...got.about, note: said.filter(Boolean).join(" ") || undefined });
          if (!got.rows.length) return { ...got, about: say(asked.note, NOTHING, "A day is added the night after it ends.") };
          if (!asked.competition) return { ...got, about: say(asked.note) };
          const { note, ...sorted } = await ownFirst(c, asked.competition, a.region, got.rows as RawEvent[]);
          return { ...got, ...sorted, about: say(asked.note, note) };
        }),
      CHEAPER.history),
  );

  server.registerTool(
    "event_odds",
    {
      title: "Event odds",
      description:
        "Reads one event's prices (id from events or odds) at each bookmaker and exchange carrying it, before kick-off " +
        "or in play. Name the markets, and the bookmakers when you know them: each usually lowers the price. Serves every " +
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
        sell("event_odds", a, "bookmakers", async () => {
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
  /** How many rows, from the first, are of the competition asked for: all of them, when left out. */
  own?: number;
  /** The rows could not be told apart when they were bought. */
  unsorted?: true;
  /** The names a page of past prices was asked for under. */
  asked?: Past;
}

/** What was bought as it is kept: each row as text, and none longer than a reply can hold. */
interface Packed extends Bought {
  rows: string[];
  own: number;
}

/** A purchase, from the moment it is made. */
interface Kept {
  id: string;
  question: string;
  /** The purchase of the page before it, and the API's cursor from there: none for a first page. */
  of: string;
  api: string | undefined;
  /** The API's cursor to the page after it. */
  next?: string | null;
  /** When its rows (a live board's) or its answer (the past's) are too old to give again. */
  until: number;
  size: number;
  got: Promise<Packed>;
}

function pack(b: Bought): Packed {
  const text = (rows: unknown[]) => rows.flatMap(parts).map((row) => JSON.stringify(row));
  const first = text(b.rows.slice(0, b.own));
  return { ...b, rows: [...first, ...(b.own === undefined ? [] : text(b.rows.slice(b.own)))], own: first.length };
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
const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** A past event as the API lists it. The client's types have no competition_key yet. */
type Listed = EventState & { competition_key?: string | null };

/** What to ask the archive for, and what to say about it. */
interface Past {
  /** None when the list shows that there is nothing to buy. */
  sports: string[];
  /** The one whose events are wanted: none for a whole sport, or for a name several competitions share. */
  competition?: string;
  note?: string;
}

/**
 * Past prices go by sport_key alone, and one competition's events are filed under several. The free list of events says
 * which. For a closing day, that day's own games name all it takes. A board holds games in play and games months away, so
 * for a snapshot the list is read from the week before it on, and then for all that is still to come. A whole sport is no
 * event's competition, so it is read as asked.
 */
async function pastKeys(c: OddsRelay, kind: "snapshot" | "closing", sport: string, region: string | undefined, date: string): Promise<Past> {
  const found = new Map<string, Listed>();
  const listed = () => [...found.values()];
  const own = () => listed().filter((e) => e.competition_key === sport);
  // Whose games stand under the very name that was asked for.
  const named = () => byCount(listed().flatMap((e) => (e.sport_key === sport && e.competition_key) || []));
  // Where a competition has two keys, the games of the other can stand under names that were not read.
  const notRead = (read: string[]) => {
    const then = listed().filter((e) => near(e) && !e.merged_into && e.competition_key !== sport && !read.some((k) => e.sport_key?.startsWith(k)));
    const whose = byCount(then.flatMap((e) => e.competition_key ?? []));
    const when = kind === "closing" ? "that day" : "from 4 hours before then to 24 after";
    return whose.length ? `Not read here, and listed ${when} under names this competition goes by: ${names(whose)}. One competition can have two keys: if one of these is it, ask for it too.` : "";
  };
  // With no zone the API reads a time as UTC, and JavaScript as this computer's own. A bad date is the API's to refuse.
  const at = Date.parse(/T[\d:.]+$/.test(date) ? `${date}Z` : date);
  // On the closing day, or for a snapshot under way at that time or within a day of it.
  const near = (e: Listed) => {
    const after = Date.parse(String(e.commence_time)) - at;
    return after < DAY && after >= (kind === "closing" ? 0 : -DAY / 6);
  };
  const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
  const day = kind === "closing" && at >= LISTED_FROM;
  const spans: ([number, number] | undefined)[] = day ? [[at, at + DAY]] : [];
  const start = Math.max(at - WEEK, LISTED_FROM);
  for (let from = start; from < Math.min(start + 9 * WEEK, Date.now()); from += WEEK) spans.push([from, from + WEEK]);
  spans.push(undefined);
  try {
    reading: for (const [i, span] of spans.entries()) {
      const which = span
        ? { states: ["scheduled", "started", "gone", "merged"], commenceTimeFrom: iso(span[0]), commenceTimeTo: iso(span[1] - 1000) }
        : { states: ["scheduled"] };
      let cursor: string | undefined;
      do {
        const { meta, data } = body(await c.eventsState({ sports: sport, region, ...which, cursor }));
        for (const e of data) found.set(e.id, e);
        cursor = meta.next_cursor ?? undefined;
        // A page full of others' events: by the very name, it says whose that is. By names that begin with it, it is a whole sport.
        if (cursor && !own().length) {
          if (named().length) break reading;
          // A name of two words can be a guess at a competition too, so it says what is read.
          const guess = sport.includes("_") ? `Read as given: all that is filed under a key that begins with ${sport}.` : undefined;
          if (data.some((e) => e.sport_key?.startsWith(sport))) return { sports: [sport], note: guess };
        }
      } while (cursor);
      if (day && i === 0 && own().length) break;
    }
  } catch (err) {
    // The archive can hold a key the list has never known. Any other refusal ends the call, before anything is bought.
    if (!(err instanceof OddsRelayError && err.code === "unknown_sport")) throw err;
  }

  if (!own().length) {
    const whose = named();
    if (whose[0] && whose.length === 1) {
      const [name] = whose[0];
      const past = await pastKeys(c, kind, name, region, date);
      return { ...past, note: `${sport} is one of the names of ${name}, so this is that competition. ${past.note ?? ""}`.trim() };
    }
    const what = whose.length ? `a name ${whose.length} competitions share: ${names(whose)}` : "not the key of a competition with events around that time";
    return {
      sports: [sport],
      note: `${sport} is ${what}, so this is all that is filed under a key that begins with it. The sports tool finds the keys of the competitions on the boards now.`,
    };
  }

  // Where the list has none of its games in those weeks, it may not reach back that far: the archive is asked.
  if (day && !own().some(near) && own().some((e) => Date.parse(String(e.commence_time)) < start + 9 * WEEK)) {
    return { sports: [], competition: sport, note: `The API lists no event of ${sport} on that day, so nothing was bought. ${notRead([])}`.trim() };
  }

  // A key that begins with another is read with it. A call takes 20, so the ones with the most events go first.
  const keys = byCount(own().flatMap((e) => e.sport_key ?? [])).map(([k]) => k);
  const others = keys.filter((k) => k !== sport && ![sport, ...keys].some((o) => o !== k && k.startsWith(o)));
  const read = others.slice(0, 19).sort();
  const missing = others.slice(19);
  const note = [
    others.length > 0 && `Past prices go by each event's sport_key, and this competition's events are filed under ${read.join(", ")} too: those were read with it.`,
    missing.length > 0 && `It has ${others.length} other keys and a call takes 19, so events filed under ${missing.join(", ")} are missing.`,
    notRead([sport, ...read]),
  ];
  return { sports: [sport, ...read], competition: sport, note: note.filter(Boolean).join(" ") || undefined };
}

/** A page of past prices, the competition's own events first and the others' after them, and what to say of it. */
async function ownFirst(
  c: OddsRelay,
  competition: string,
  region: string | undefined,
  page: RawEvent[],
): Promise<Pick<Bought, "rows" | "own" | "unsorted"> & { note: string }> {
  const listed = new Map<string, Listed>();
  try {
    for (let i = 0; i < page.length; i += 50) {
      const eventIds = page.slice(i, i + 50).map((e) => e.id);
      for (const e of body(await c.eventsState({ region, eventIds })).data) listed.set(e.id, e);
    }
  } catch {
    return {
      rows: page,
      unsorted: true,
      note: "The free list that tells competitions apart could not be read after this was bought, so other competitions' events can be among these: check the teams.",
    };
  }
  const mine: object[] = [];
  const others: (object & { competition_key: string })[] = [];
  let unfiled = false;
  let merged = false;
  for (const e of page) {
    const { merged_into, competition_key } = listed.get(e.id) ?? {};
    const filed = [competition_key, listed.get(merged_into ?? "")?.competition_key, (e as { competition_key?: string | null }).competition_key].flatMap((k) => k ?? []);
    const row = { ...(merged_into ? { merged_into } : {}), ...e };
    if (filed[0] && !filed.includes(competition)) {
      others.push({ ...row, competition_key: filed[0] });
      continue;
    }
    mine.push({ ...row, competition_key: filed[0] ? competition : null });
    unfiled ||= !filed[0];
    merged ||= !!merged_into;
  }
  const n = others.length;
  const whose = names(byCount(others.map((e) => e.competition_key)));
  const note = [
    n > 0 &&
      (mine.length
        ? `${n} event${n > 1 ? "s" : ""} of this page ${n > 1 ? "are" : "is"} filed under other competitions, and can be read after this one's own: ${whose}.`
        : `No event of this page is filed under ${competition}. All ${n} are under other competitions: ${whose}.`) +
        " One competition can have two keys: if one of these is it, pass next_cursor back as cursor to read them.",
    unfiled &&
      "competition_key null: the API files that event under no competition, or its list, which begins on 15 November 2026, does not hold it. It can be another competition's, or a game that was moved.",
    merged && "merged_into: the id the API has joined that event with. It should be the same game twice, unless the teams differ.",
    "The API's filing can be wrong: check the teams.",
  ];
  return { rows: [...mine, ...others], own: mine.length, note: note.filter(Boolean).join(" ") };
}

type Counted = [value: string, count: number][];

/** The different values of a list with how often each is in it, the most frequent first. */
function byCount(list: string[]): Counted {
  const count = new Map<string, number>();
  for (const v of list) count.set(v, (count.get(v) ?? 0) + 1);
  return [...count].sort((x, y) => y[1] - x[1]);
}

/** The first five of them, as text. */
const names = (list: Counted) => list.slice(0, 5).map(([v, n]) => `${v} (${n})`).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");

/** How many of the first `limit` rows, as objects or as text, fit in `room` characters: at least one when there are any. */
function fit(rows: unknown[], limit: number, room = REPLY_BUDGET): number {
  let n = 0;
  for (let size = 0; n < Math.min(limit, rows.length); n++) {
    const row = rows[n];
    size += (typeof row === "string" ? row : JSON.stringify(row)).length;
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

/** What a question is known by in its cursors: the same tool with the same filters, whatever the limits. */
const questionOf = (tool: string, filters: object) => createHash("sha256").update(JSON.stringify([tool, filters])).digest("hex").slice(0, 10);

/**
 * Our cursors: "<question>:<purchase>:<rows shown>:<the API's own cursor>". The API takes any cursor with any question, and
 * passes over events without a word, so a cursor says which question it goes on with.
 */
const cursorTo = (question: string, { of = "", skip = 0, api = "" }) => [question, of, skip, api].join(":");

function readCursor(cursor: string | undefined, question: string): { of: string; skip: number; api: string | undefined } {
  if (!cursor) return { of: "", skip: 0, api: undefined };
  const [, whose, of = "", skip, api] = cursor.match(/^(\w+):(\w*):(\d+):(.*)$/s) ?? [];
  if (whose !== question) {
    throw new Error("this cursor belongs to another call: pass next_cursor back exactly as it was given, with the same other arguments as that call. Nothing was spent");
  }
  return { of, skip: Number(skip), api: api || undefined };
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
