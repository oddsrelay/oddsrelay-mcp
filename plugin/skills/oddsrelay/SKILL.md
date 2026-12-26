---
name: oddsrelay
description: Read sports betting odds from bookmakers and exchanges through the OddsRelay API (raw prices per bookmaker for the UK & Ireland and 20 more regions, in-play included, UK and Irish matched boards that line up each bookmaker's back price with the exchange lay price and its liquidity, and historical odds). Use when the user asks for odds, prices, a bookmaker's margin, an each-way, extra-place, BOG, 2Up or dutching board, historical odds, an event's price history, a day's closing prices, which bookmakers carry a sport, or how many API tokens a call would cost. Needs an OddsRelay API key in ODDSRELAY_KEY.
---

# OddsRelay odds data

OddsRelay is an odds feed for bookmakers in the UK & Ireland and 20 more regions: every bookmaker's own prices (the
raw board) in every region, and, for the UK & Ireland, matched boards where each bookmaker back price sits beside the
best exchange lay price and the liquidity at that lay. The API
is documented at https://oddsrelay.io/docs and described by its OpenAPI file, https://api.oddsrelay.io/v2/openapi.json
(no key needed to read it). Read that file before using a parameter this skill does not name.

## Two ways in

1. **The MCP server** (preferred when the client supports MCP): `npx -y oddsrelay-mcp`, with `ODDSRELAY_KEY` set. Its
   tools (`sports`, `events`, `bookmakers`, `regions`, `coverage`, `odds`, `raw_odds`, `event_odds`, `history`,
   `usage`) price every call that spends tokens before it runs and refuse a call above a per-call cap. `odds` reads the
   matched boards (UK & Ireland only); `raw_odds`, `event_odds` and `history` read every region. See this repository's
   README. It does not wrap one event's price changes or the bulk history files: use HTTPS for those.
2. **HTTPS**: the key from `ODDSRELAY_KEY` as a bearer token in the `Authorization` header, base
   `https://api.oddsrelay.io`.
   Ask for `Accept-Encoding: gzip`. Never print the key, write it to a file or paste it into a message.

## Spend nothing by accident

- Discovery is free: `GET /v2/sports`, `GET /v2/events?sport=<key>`, `GET /v2/bookmakers`, `GET /v2/coverage`,
  `GET /v2/usage` (your plan, balance and key scope), `GET /v2/pricing` (the price table), `GET /v2/historical/files`
  (the list of bulk history files).
- Data routes spend tokens: `GET /v2/odds/raw`, `GET /v2/odds/event/{id}`, `GET /v2/odds/{type}` where `type` is one
  of the matched boards the coverage route lists (`standard`, `2up`, `dutching`, `each-way`, `extra-place`, `bog`).
- History routes spend tokens too: `GET /v2/historical/odds/raw` (the raw board as of a time you name; `date` and `sports`
  required, gzip only, paged by `cursor`), `GET /v2/historical/events/{id}/odds` (one event's price changes; `from`
  required), `GET /v2/historical/closing` (a day's closing lines; `date` as `YYYY-MM-DD` and `sports` required) and
  `GET /v2/historical/files/{tier}/{sport}/{file}` (one bulk file, gzip CSV bytes: save them as they come). Their prices
  are in `GET /v2/pricing` under `regions.<code>.historical`, for the region you ask.
- **Quote first.** Add `quote=true` to any data call: it returns `{cost, remaining, rate_card}` and spends nothing.
  Tell the user the cost and ask before any call that costs more than they have agreed to.
- Narrow every call: `sports` (a sport key or prefix such as `soccer` or `horse_racing`), `bookmakers` and `markets`. On
  the raw board, `standard` and `dutching`, naming bookmakers and markets costs a fraction of the whole board; the other
  matched boards cost the same whatever you name.
- Market names differ from board to board: the total is `over_under` on the raw board and in history, `totals` on
  `standard` and `dutching`. `GET /v2/coverage`, asked with no key, lists each board's. A name from another board can
  come back empty.
- For one competition, one day, what is in play or a few events, list them with `GET /v2/events` and ask the raw board
  for `eventIds` (up to 50, with `inPlay=include`). Look first that the list has ids in it: an empty one matches no event.
  A competition's key in `sports`, `commenceTimeFrom` with `commenceTimeTo`, and `inPlay=only` cut the reply but cost as
  much as the whole sport. One event is usually cheaper by its id too once you name its markets, because
  `/v2/odds/event/{id}` charges for all of them. A list of winners, such as a golf tournament's, may not be: quote both.
- A list filter sent empty never means everything: it matches nothing or is refused. To mean every value, leave it out.
- The raw board is paged: follow `meta.next_cursor` (pass it back as `cursor`) until it is absent. A cursor expires
  soon after it is issued (the OpenAPI file gives how soon), so page straight through.

## Reading the data

- Prices are decimal odds. A raw event lists `bookmakers`, each with its `markets` and their `outcomes`
  (`name`, `price`), named the way that bookmaker names them.
- A matched board's outcomes carry the bookmakers' back prices beside the exchange lay price and the liquidity at that
  lay, on the same fixture, market and line.
- Each response's `meta` carries when the board was produced (`processed_at`) and, on matched boards, each
  bookmaker's last read (`last_seen`): say how old the data is from those, never guess.
- A bookmaker's margin is the sum of 1/price over one whole set of its outcomes, minus 1: for a total, `over` and `under`
  at the same `point` and `unit` (goals, corners and cards are all `over_under`).

## Limits to tell the user

- Pre-match by default. In-play prices come with `inPlay=include` or `inPlay=only` on the raw board and on one
  event's prices, and with `inPlay=only` on the `standard` and `dutching` boards; the other matched boards are
  pre-match. No scores and no results.
- Historical odds (`/v2/historical/*`) take `region` as the live routes do. In the UK & Ireland they are recorded
  from 17 October 2026 and carry the exchanges beside the bookmakers (`bookmakersOnly=true` for the bookmakers alone).
  In each other region they are bookmakers only, from 16 November 2026 (an earlier date is 400 `date_out_of_range`).
  No starting prices. History is released a UTC day at a time, the night after the day, so today's prices come from
  the live routes.
- History's `sports` goes by each event's `sport_key`, and one league's games sit under several, beside other leagues'.
  List the day's games first, free, with `/v2/events/state?sports=<competition_key>&states=started,merged`,
  `commenceTimeFrom` and `commenceTimeTo` (at most 7 days apart, from 15 November 2026). The list holds other leagues'
  games too: take those whose `competition_key` is the league's, and look whether it has a second one, as the NBA had
  outside the UK & Ireland in December 2026: in `/v2/sports` two keys with one title can be one league. Ask for every
  `sport_key` they have in one call and keep the events whose `id` is one of theirs, or one of their `previous_ids`. For
  a snapshot, or a day before 15 November 2026, list week by week from the week before it to today, eight weeks on at
  most, with `states=scheduled,started,gone,merged`, then once with `states=scheduled` and no times for the games still
  to come. The MCP server's `history` does this by itself, and where the list shows what may be a second key, names it.
  Ask it for that one too only if a game is still missing, as each call is charged.
- Closing prices can hold a match twice under one `id`: on one day, once for each stay on the board, or on two days, when
  its start moved to the next one. Each entry has its own `commence_time` and prices. Give the later one that has a
  `close_price`, not the first in the list.
- Bulk files: an account whose scope narrows history, or whose plan names a bookmaker list, is 403
  `files_need_whole_scope`. Only so many downloads run at once, per account and in all: one more is 429
  `too_many_downloads`, so retry after its `Retry-After` seconds. A download is charged in full before its first byte,
  so one cut off keeps its charge.
- Pull only: no websocket, webhook or stream on the self-serve plans.
- Regions: `GET /v2/regions` lists the codes your key reads; a self-serve key reads every region, each at its own
  token price. Pass one `region` a call (left out, the API uses `uk`, or answers 400 `region_required` naming the
  code to send). The raw board alone also takes a comma list of
  international codes (`region=us,global`), priced as their sum; `uk` is always asked alone. Outside the UK & Ireland
  the feed serves raw prices, one event's prices and history: a matched board there is 403 `product_not_in_region`,
  and there are no exchange prices.
- The paid self-serve plans are for personal use: one person using the data for themselves. Any business, even one
  using the data only in-house, and any product that shows the data to other people runs on Enterprise
  (https://oddsrelay.io/pricing). A business can try the data first on Free, the plan a new account starts on.
- OddsRelay is a data supplier. It gives no tips and takes no bets: describe what the prices are, never what to bet.

## Get a key

Sign up at https://app.oddsrelay.io/signup and copy the key from the dashboard. Plans and token prices:
https://oddsrelay.io/pricing.
