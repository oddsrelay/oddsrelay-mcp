---
name: build-with-oddsrelay
description: Build software on the OddsRelay sports betting odds API, such as an odds comparison screen, an oddsmatcher, an arbitrage finder, a price alert, a racing board or a price history for a model. Use when writing, fixing or reviewing code that reads bookmaker or exchange odds from OddsRelay (api.oddsrelay.io, or the oddsrelay packages for JavaScript and Python), and when deciding which call to make, how often to poll, what a loop will cost in tokens, how to compare one bet across bookmakers, how old a price is, or why a call was refused.
---

# Build with OddsRelay

One keyed REST API at `https://api.oddsrelay.io`. Every route is `GET` and answers JSON. It serves bookmakers' own prices
in the UK & Ireland (`uk`) and 20 more regions, exchange prices and matched boards in `uk`, in-play prices and past
prices. The contract is https://oddsrelay.io/openapi.json, a long file: search it for any parameter this skill does not
name, because a misspelt one can be refused or ignored.

If the OddsRelay MCP tools are connected, use them to look while you write: `sports` finds a key, `coverage` lists the
markets, `raw_odds` with a small `limit` shows real rows. The software you build calls the API itself.

## Before you write code

1. **The key stays on a server**, read from `ODDSRELAY_KEY`: never in a browser, an app, a URL, a log or git, and never
   pasted into this chat. Sign up at https://app.oddsrelay.io/signup. Free gives you 50,000 tokens for 14 days from
   sign-up, with no card, then no tokens until you choose a plan, on the same key.
2. **Ask who will use it.** Paid self-serve plans are for one person's own use. A business, or anything that shows the
   data to other people, runs on Enterprise (https://oddsrelay.io/enterprise). Tell the user before you build it.
3. **Price the loop first.** Add `quote=true` to any data call and it answers `{cost, remaining, rate_card}`, free. Quote
   the call the loop repeats, with `updatedSince` for a raw follow-up, and add up its pages. Every 30 seconds is 86,400
   calls in 30 days. Plans: https://oddsrelay.io/pricing.

## Start from the client

`npm install oddsrelay` (Node 18 or later) or `pip install oddsrelay` (Python 3.9 or later). Both read the key, ask for
gzip, keep ETags, wait out a 429 and raise typed errors. `maxTokens` (`max_tokens`) quotes first and refuses a call above it.

```js
import { OddsRelay } from "oddsrelay";

const client = new OddsRelay();
const soon = new Date(Date.now() + 3 * 86_400_000);
const list = await client.events({ region: "uk", sport: "soccer_english_premier_league", commenceTimeTo: soon.toISOString() });
const eventIds = list.data.data.filter((e) => e.home_team).map((e) => e.id).slice(0, 50);
if (eventIds.length) {
  const res = await client.raw({ region: "uk", eventIds, markets: "h2h", inPlay: "include", limit: 50 }, { maxTokens: 500 });
  for (const event of res.data.data) console.log(event.home_team, "v", event.away_team, event.bookmakers.length);
}
```

```python
from datetime import datetime, timedelta, timezone
from oddsrelay import OddsRelay

client = OddsRelay()
soon = datetime.now(timezone.utc) + timedelta(days=3)
listed = client.events("soccer_english_premier_league", region="uk", commence_time_to=soon).data["data"]
ids = [e["id"] for e in listed if e["home_team"]][:50]
if ids:
    res = client.raw(region="uk", event_ids=ids, markets="h2h", in_play="include", limit=50, max_tokens=500)
    for event in res.data["data"]:
        print(event["home_team"], "v", event["away_team"], len(event["bookmakers"]))
```

Keep the check on the list. With no ids there is nothing to ask for, and the clients throw on an empty list. Sent empty to
the API, a list filter never means everything: `eventIds` and `leagues` then match no event, and `sports` and `bookmakers`
are refused. To mean every value, leave the filter out.

Without a client, send `Authorization: Bearer <key>` and `Accept-Encoding: gzip`: the large boards refuse a call that
turns gzip down, as Python's `urllib` does unless told otherwise.

## Pick the call

| To build | Call |
|---|---|
| Every bookmaker's price on each event, side by side | `/v2/odds/raw`, any region |
| An oddsmatcher: each back price beside the exchange lay price | `/v2/odds/standard`, `uk` only. Also `2up`, `bog`, `each-way`, `extra-place` |
| An arbitrage finder | `/v2/odds/dutching`, `uk` only: each market's best set of back prices, already put together. In another region, work it out from raw |
| One competition, one day, what is in play, or the events you pick | `/v2/events?sport=<key>`, free (`status` is `started` in play), then `/v2/odds/raw?eventIds=` with up to 50 ids and `inPlay=include`. A competition's key in `sports`, a time window or `inPlay=only` costs as much as the whole sport |
| One event's prices | The same, with one id. `/v2/odds/event/<id>` charges for every market and bookmaker |
| Whether an event is still on | `/v2/events/state`, then `/v2/events/changes?since=`, both free |
| Past prices | `/v2/historical/odds/raw` (the board at one moment), `/v2/historical/closing` (a day's opening and closing prices), `/v2/historical/events/<id>/odds` (one event's changes), `/v2/historical/files` (whole days as CSV) |
| Which bookmakers, sports, markets and regions there are | `/v2/coverage` (no key needed), `/v2/bookmakers`, `/v2/sports`, `/v2/regions`, free |

## One poller, your own store

One process reads the API and writes to your store; every user reads the store. Never call the API from a page view: the
key would be exposed or the bill would grow with visitors. Name the sports, markets and bookmakers you use: on raw,
`standard` and `dutching` that makes the call cheaper, and one that names no market pays for every market. One call names
at most 40 bookmakers and 20 markets.

- **Matched boards** come whole in one reply. Poll with `format=bare`: the reply is the list of events itself (`res.data`,
  not `res.data.data`), its ETag moves only when your events do, and an unchanged board is a free 304 (`res.notModified`,
  or `res.not_modified` in Python), so keep the last one. Without `format=bare` you pay for every call.
- **Raw** is paged, 250 events at most. Copy [`assets/follow-raw.mjs`](assets/follow-raw.mjs), or port it as it stands:
  one full walk, then walks with `updatedSince`, which cost a tenth to a fifth of it. An event in such a reply carries
  only the bookmakers that changed, and `meta.removed` says what has left. More than 120 seconds back, a follow-up costs
  more than a full walk: walk again instead, as the file does.

## Compare the same bet

- The same bet at two bookmakers has the same event `id`, market `key`, `side`, `point` and `unit`, plus `team` on one
  team's own market and `description` (the player) on a player's. `unit` is what the line counts: `over_under` and
  `handicap` hold goals, corners and cards, so without it under 2.5 goals meets under 2.5 cards, and an arbitrage shows
  that is not there. `side` is `home`, `away`, `draw`, `over` or `under`, read against this event's `home_team` and
  `away_team`. An outcome's `name` is each bookmaker's own wording, so use it only where there is no `side`, as on a race
  winner or a correct score. Totals of corners and cards come as `corners_over_under` and `cards_over_under` from some
  bookmakers and as `over_under` from others; `unit` says which they are, so read those keys as one:

  ```js
  const bet = (event, market, o) =>
    [event.id, market.key.replace(/(corners|cards)_over/, "over"), o.team, o.description, o.side ?? o.name, o.point, o.unit].join("|");
  ```

  Before the start, at a .5 line `asian_over_under` and `asian_handicap` are the same bets as `over_under` and
  `handicap`. In play most bookmakers settle an Asian handicap on the goals after the bet: keep it apart there.

- An exchange on raw (`betfair_exchange`, `smarkets`, `matchbook`) has its back price under the market's key and its lay
  price under the same key with `_lay`, such as `h2h_lay`: an outcome there has `lay_price`, no `price`, and the stake
  waiting in `available`. A lay price is not a price to back: keep `_lay` out of a best price. Exchange prices are before
  commission.
- Before you add up 1/price, check the set is whole and of one kind: `over` and `under` at one `point` and `unit`; for a
  result, `home` and `away`, with `draw` where any bookmaker prices it. Count each outcome the market lists, one with no
  `side` too: `first_team_to_score` has a third, No Goal.
- A race has a `venue` and no teams, an outright an `event_name`: `home_team` can be null. Show `venue` and
  `commence_time`, or `event_name`. A race's winner market sold each-way carries `places`, `place_fraction` and
  `extra_place`.
- Football is `soccer`. `sports` takes a sport or a competition's key from `/v2/sports`; past prices work otherwise (below).
- On raw and in past prices the moneyline is `h2h`, the spread `handicap`, the total `over_under`, and player props the
  keys that start `player_`. The matched boards have names of their own: on `standard` and `dutching` the total is
  `totals`. `/v2/coverage`, asked with no key, lists each board's. A name from another board can come back empty instead
  of refused.
- Prices are decimal; raw also takes `oddsFormat=american`.

## How old a price is

- Raw's `last_update` is when a market last changed, not when it was last read: a quiet market's is old and its price
  still stands. Add `includeReadTimes=true` for `last_read` on each bookmaker, and `card_read` for its deeper markets where
  it reads those separately.
- On a matched board, `meta.last_seen` gives each bookmaker's last read by sport. `format=bare` leaves it out.
- A price missing from the board is gone. Take it down; do not go on showing the last one.
- Events in play are left out unless you ask: `inPlay=include` or `only` on raw and one event, `only` on `standard` and
  `dutching`. An event keeps its `id` across kick-off.

## Past prices

- They start on 17 October 2026 in `uk` and 16 November 2026 in the other regions. A day is added the night after it ends.
- They go by each event's `sport_key`, never by a competition's key, and one league's games sit under several, beside
  other leagues' games: on 19 December 2026 La Liga's were under `soccer_la_liga` and `soccer_spain_la_liga`, two days
  later under `soccer_laliga`, on 12 December the Premier League's under `soccer_england_premier_league` and
  `soccer_premier_league`, a name that leagues elsewhere share. So for a closing day list the league's games of that day
  first, free, with its competition key:
  `/v2/events/state?sports=soccer_esp_la_liga_primera&states=started,merged&commenceTimeFrom=<from>&commenceTimeTo=<to>`,
  from 15 November 2026, at most 7 days a call, following `meta.next_cursor`. That list holds other leagues' games too:
  keep those whose `competition_key` is the league's. Look at the other competition keys in it as well: a league can
  have two, as the NBA had outside the UK & Ireland in December 2026 (`basketball_usa_nba_competition` on some days,
  `basketball_usa_nba` on others): in `/v2/sports` two keys with one title can be one league. Ask for every `sport_key`
  they have in one call (up to 20, for one price), and keep the rows whose `id` is one of theirs, or one of their
  `previous_ids`: a game can come under an old id, or under both. Compare the teams before you join two rows as one
  game, as a few are joined by mistake. The list can hold a moved game under its old day too: the prices are under the
  day it was played.
- A snapshot holds the games in play at that time and some that are months away. So list week by week from the week before
  it to today, eight weeks on at most, with `states=scheduled,started,gone,merged`, then once with `states=scheduled` and no
  times, which lists all that is still to come. For a day before 15 November 2026 do the same from 15 November on, and
  tell the games apart by their teams.
- An outcome has its `name`, as that bookmaker writes it, and no `side`, `point`, `team` or `unit`.
- On `/v2/historical/closing`, `open_price` is the price at 00:00 UTC on the day, or when first seen after that. Where
  `close_price` is null the price was first seen after the start, so its `open_price` is an in-play one: leave it out. A
  price taken down before the start still has a `close_price`: compare `last_seen` with `commence_time`. An exchange's
  `_lay` market has its prices in `open_lay_price` and `close_lay_price`, and null in the other two.
- Closing prices can hold a match twice under one `id`: on one day, once for each stay on the board, or on two days, when
  its start moved to the next one. Each entry has its own `commence_time` and prices. Most are tennis, listed first with a
  provisional start. So never key rows on `id` alone: add the earliest `first_seen` of the outcomes, as two stays can have
  the same start. For one row a match, keep the later entry that has a `close_price`, not the first you read.
- An unknown sport or bookmaker is refused. A league's key or a market that nothing matches is not: the reply is empty and
  costs nothing.
- A call your program gives up on is still charged, so let it finish: `OddsRelay(timeout=120)` in Python. The slowest is a
  whole day of one busy event's price changes: ask for the hours you need.

## When a call is refused

Branch on `error.code`, never on the message. A refusal costs nothing, and so does a reply with no events.

| Reply | Do |
|---|---|
| 400 `unknown_sport`, `unknown_market`, `unknown_bookmaker` | Pick from the keys in `error.valid` |
| 400 `region_required` | Send `region` |
| 401 | The key is missing or wrong: stop |
| 402 `insufficient_tokens` | Stop polling. Narrow the filters or change plan; trying again does not help |
| 403 `product_not_in_region` | A matched board outside `uk`: use raw |
| 403, any other | The account's own limits: stop, and show the code |
| 410 `since_expired` | Take a new `/v2/events/state` snapshot |
| 429 | Wait `Retry-After` seconds. The body can be empty |
| 5xx | Back off, and mark the board you hold as old |

## Not in the feed

No scores, results or settlement, no starting prices, no websocket or webhook (you poll), no placing of bets. OddsRelay
supplies data: it gives no tips.

## Read more

Plain-text guides, under `https://oddsrelay.io/docs/guides/`: `walking-raw.md`, `polling-cheaply.md`,
`matched-board-filters.md`, `event-ids.md`, `event-state.md`, `freshness.md`, `in-play.md`, `historical-odds.md`,
`regions.md`, `filters-and-tokens.md`. Programs to copy: https://github.com/oddsrelay/examples.
