# Changelog

## 0.3.1 (2026-12-26)

Your assistant is told to name the markets it wants, which usually costs less. The plugins for Cursor, Kiro and
Antigravity start the server from any folder.

- The plugin files for Cursor, Kiro and Antigravity start the newest server, `oddsrelay-mcp@latest`. With a version named,
  the server did not start where an editor runs it in the plugin's own folder.
- Both skills say what the API does with an empty list since 25 December 2026: it matches nothing or is refused, and is no
  longer read as every event. The check on the list stays.
- `history` and both skills say that a closing day can list a match twice, once for each stay on the board, and which of
  the two to give. They say it too of a match whose start moved to the next day, as it can be on both days.
- The builder's skill says that past prices refuse an unknown sport, and that a call a program gives up on is still charged.
- `odds` and `raw_odds` say that leaving `markets` out costs far more, and a refusal over `max_tokens` asks for the markets
  by name. The builder's skill says it too, and that a `format=bare` reply is the list of events itself.

## 0.3.0 (2026-12-25)

Past prices cost far less, a long reply can be read on at no cost, and this repository installs in more code editors.

- `history` asks for the API's largest page: 250 events of a snapshot, 50 of a closing day. A page of past prices costs
  the same whatever it holds, so 250 events of a snapshot cost 1,000 tokens, where 0.2.0 paid that for every ten.
- What a call bought and could not show in one reply is kept in memory for five minutes, and `next_cursor` goes on from
  it at no cost. 0.2.0 bought a long page of `raw_odds` or `history` again each time. A page of `history` can be read on
  for longer, and the same question asked again within five minutes, as after a timeout, is not paid for twice.
  `next_page` gives the cursor to the page after it from the first reply, as the API takes that cursor for five minutes
  only.
- A cursor goes on only with the question it was given for, and from what that call bought. Any other, and one whose rows
  are gone, is refused at no cost.
- `odds` and `event_odds` take `cursor`, so every event of a board and every bookmaker of one event can be reached. Before,
  one long race hid the races after it.
- `event_odds` pays only for the `bookmakers` and `markets` you name. One match at match odds went from 292 tokens to 27.
  A list of winners, such as a golf tournament's, can cost more with its market named than without. A bookmaker or market
  that the event's region does not have is refused by name, at no cost, and an event that is not on the board gives a
  note, not an error. It now always answers for an event in play, and `in_play` is gone.
- `raw_odds` takes `ids`, the events you want, in place of a sport. A competition's key, a time window or `in_play` alone
  costs as much as the whole sport; the Premier League's match odds by the ids of its events cost about an eighth of that.
- `sports` takes `search` and finds a competition by the words of its name. Without it, the tool lists the sports. It
  marks a name that several competitions share.
- `history` finds a competition's events under the keys bookmakers file them under and reads them in one call, the
  competition's own first, then the others that came with them. La Liga's games sit under a key that is not the league's
  own. An event filed under no competition has `competition_key` null, and one joined with another has `merged_into`. From
  15 November 2026 on, where the free list of past events begins, a closing day without a game of the competition is not
  bought, if that list has a game of it from the week before to eight weeks after. A key that list cannot place is read
  as given. A note says so each time, and names a second key where that list shows one.
- One event or bookmaker too long for a reply comes in parts, each saying which it is, so all that a call paid for can be
  read.
- An empty reply says that market names differ from board to board, and a refusal over `max_tokens` says what lowers that
  tool's price.
- Every key `sports` gives is taken: 0.2.0 refused those with an accent, such as `soccer_süper_lig`.
- `commence_to` with a date alone means the end of that day (UTC).
- A key setting your editor left unfilled, such as `${ODDSRELAY_KEY}`, counts as no key, and the reply says where a key goes.
- A second Agent Skill, `skills/build-with-oddsrelay`: writing code on the API, with `follow-raw.mjs`, which keeps the raw
  board in memory and pays for what changed.
- Plugins, all read from this repository: Claude Code (`.claude-plugin/`), Cursor, now named Grok Build
  (`.cursor-plugin/`), Antigravity (`.antigravity-plugin/` and `mcp_config.json`), and the open Agent Plugins format that
  Kiro reads (`plugin.json` and `mcp.json`). Each adds this server and both Agent Skills. The README says what they run
  and where your key goes.
- `plugin/`: the reading skill alone, for Anthropic's plugin directory.
- The reading skill gave `totals` as a market key without saying where: it is the total on `standard` and `dutching`, and
  `over_under` on the raw board and in history.
- Built on `oddsrelay` 0.2.0.

## 0.2.0 (2026-11-18)

Three new tools, so an assistant can read every region OddsRelay serves, and the Agent Skill and README brought up to
date.

- `raw_odds`: the raw board for one sport, each bookmaker's own prices. `region` takes one code, or several
  international codes joined by commas (`us,global`), read as one board; `uk` is asked alone. `in_play` adds in-play
  events or reads them alone. Paged, priced first and refused above `max_tokens`.
- `history`: historical odds for one sport and one region, as the raw board at a time you name (`snapshot`) or a day's
  opening and closing prices (`closing`). Paged, priced first and refused above `max_tokens`. A date before a region's
  first day comes back with the earliest date the archive holds.
- `regions`: the region codes your key reads. Costs no tokens.
- `bookmakers` takes `region`, and `event_odds` takes `in_play`.
- Every tool's description says which regions it serves: the matched boards (`odds`) are for the UK & Ireland only,
  and the lists, `raw_odds`, `event_odds` and `history` serve every region.
- The README has a Regions section and first questions for a region outside the UK & Ireland.
- The Agent Skill, `skills/oddsrelay/SKILL.md`, describes the feed as it is now: raw prices for the UK & Ireland and
  20 more regions, with the matched boards and exchange prices for the UK & Ireland only (a matched board in another
  region is 403 `product_not_in_region`).
- Regions in the Agent Skill: a self-serve key reads every region, each at its own token price; one `region` a call,
  except that the raw board takes a comma list of international codes (`region=us,global`), priced as their sum, and
  `uk` is always asked alone.
- In-play in the Agent Skill: `inPlay=include` or `inPlay=only` on the raw board and on one event's prices, and
  `inPlay=only` on the `standard` and `dutching` boards.
- Historical odds in the Agent Skill: `region` as on the live routes, the exchanges beside the bookmakers in the UK &
  Ireland, bookmakers only from 16 November 2026 in each other region, and prices under `regions.<code>.historical`.
- The Agent Skill names the new tools.

## 0.1.2 (2026-10-29)

A Gemini CLI extension, an Agent Skill and new README text: the code is the same as 0.1.1, apart from the version it
reports.

- `gemini-extension.json`: `gemini extensions install https://github.com/oddsrelay/oddsrelay-mcp` installs the server
  as a Gemini CLI extension, asks for your API key, keeps it in your system keychain and passes it to the server as
  `ODDSRELAY_KEY`.
- Each release now carries the Gemini CLI extension beside `oddsrelay-mcp.mcpb`, as `darwin.oddsrelay.tar.gz`,
  `linux.oddsrelay.tar.gz` and `win32.oddsrelay.tar.gz`: one archive under the names Gemini CLI looks for, so it no
  longer takes the Claude Desktop bundle for the extension. The release workflow builds and attaches all four files.
- An Agent Skill, `skills/oddsrelay/SKILL.md`, for assistants that load skills: when to use OddsRelay, how to price a
  call before it spends tokens, how to read the boards, and historical odds. The Gemini CLI extension loads it too.
- The README and the Agent Skill say the paid plans are for personal use; any business, and any product that serves
  other people, runs on Enterprise.

## 0.1.1 (2026-10-12)

README, package page and bundle text only: the code is the same as 0.1.0, apart from the version it reports.

- A "Get a key" section: where to sign up, and what the Free plan gives you.
- Links to the OddsRelay clients, the Google Sheets template, the examples and the docs.
- The README and the bundle's description say `max_tokens` caps each call, and that the assistant is told to ask
  you before raising it.

## 0.1.0 (2026-10-09)

First version, built on the `oddsrelay` client and the OddsRelay API's OpenAPI document `2026-07-08`.

- Seven tools over stdio, none of which writes anything: `sports`, `events`, `bookmakers`, `coverage`, `odds`, `event_odds`, `usage`.
- `odds` and `event_odds` ask for a quote first and refuse a call priced above `max_tokens`, spending nothing.
  They only read, but their annotations mark them as calls with a cost rather than read-only, so clients that
  confirm such calls ask first.
- `odds` takes one sport and the bookmakers you name.
- Replies cut to `limit` rows and to a readable size, with a note counting the rest. On paged tools, `next_cursor`
  goes on from the first row not shown.
- `coverage` returns one product as flat rows, filtered by bookmaker or sport, with that product's market keys. It
  sends no key.
- API errors returned as tool errors with the error code and, where sent, the accepted values.
- The key read from `ODDSRELAY_KEY` only, and hidden from every reply and error.
- `server.json` for the MCP registry, as `io.github.oddsrelay/oddsrelay-mcp`.
- `manifest.json` for an MCP Bundle, and `npm run bundle` to build `oddsrelay-mcp.mcpb`: a one-click install in
  Claude Desktop that asks for the key in a masked field.
