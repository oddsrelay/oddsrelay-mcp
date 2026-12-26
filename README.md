# oddsrelay-mcp

Sports betting odds for AI assistants and code editors. This MCP server gives an assistant read access to the OddsRelay
odds API: each bookmaker's own prices (a sportsbook's, in the US) and historical odds for the UK & Ireland and every
other region OddsRelay serves, in-play prices included, the UK & Ireland matched boards, the prices for one event, and
the sport, event, bookmaker, region and coverage lists behind them.

Ask it for sports odds in a chat, or let it look them up while your editor writes the code: an odds comparison screen,
an arbitrage finder, an oddsmatcher for matched betting, a horse racing board, or a model on past football, tennis or
NBA prices.

It is read-only, and every call that spends tokens is priced first and refused above a per-call cap (`max_tokens`). The
assistant is told to ask you before raising it.

It works with Claude Desktop, Claude Code, Cursor (now Grok Build), Kiro and any other client that starts MCP servers
over stdio, and it is built on the [`oddsrelay`](https://www.npmjs.com/package/oddsrelay) TypeScript client.

API docs: https://oddsrelay.io/docs

## Get a key

Sign up at [app.oddsrelay.io/signup](https://app.oddsrelay.io/signup) and copy your key from the dashboard.
Free gives you 50,000 tokens for 14 days from sign-up, with no card, then no tokens until you choose a plan, on the same key. [Plans and token prices](https://oddsrelay.io/pricing).
Paid plans are for personal use. Any business, even one using the data only in-house, and any product that serves
other people runs on Enterprise; a business can try the data on Free first.

## Set up

You need an OddsRelay API key (Get a key, above). The server reads the key from `ODDSRELAY_KEY`. The Claude Code
and Antigravity plugins, the bundle and the Gemini CLI extension ask you for it and set it; the other routes read it from
your MCP client's settings or from your own environment. Every route but the bundle needs Node 18 or later.

### Claude Code (plugin)

```
/plugin install oddsrelay --marketplace oddsrelay/oddsrelay-mcp
```

On older Claude Code, add the marketplace first with `/plugin marketplace add oddsrelay/oddsrelay-mcp`, then run
`/plugin install oddsrelay@oddsrelay`.

The plugin adds the server and the Agent Skills below. When you enable it, Claude Code asks for one setting, your API
key. The setting is marked sensitive, so Claude Code masks it, keeps it with its own credentials (the Keychain on a Mac,
`~/.claude/.credentials.json` elsewhere) and passes it to the server as `ODDSRELAY_KEY`. What the plugin runs: `npx -y oddsrelay-mcp@0.3.1`,
which downloads this server from npm and starts it on your machine. The server sends your key and your requests only to
`https://api.oddsrelay.io`. The plugin has no hooks and runs nothing else.

### Claude Desktop (one-click bundle)

Download `oddsrelay-mcp.mcpb` from the [latest release](https://github.com/oddsrelay/oddsrelay-mcp/releases/latest)
and double-click it to install it in Claude Desktop, which asks for one setting: your API key. The setting is marked
sensitive, so Claude Desktop masks it, and it passes the key to the server as `ODDSRELAY_KEY`. The bundle carries
everything the server needs and runs on the Node built into Claude Desktop, so you need no Node of your own.

### Claude Code (server only)

```sh
claude mcp add --transport stdio oddsrelay --env ODDSRELAY_KEY=your_key_here -- npx -y oddsrelay-mcp
```

### Claude Desktop (config file)

Settings, then under Desktop app: Manage beside Extensions, then Edit config opens `claude_desktop_config.json`. Add
the server, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "oddsrelay": {
      "command": "npx",
      "args": ["-y", "oddsrelay-mcp"],
      "env": { "ODDSRELAY_KEY": "your_key_here" }
    }
  }
}
```

The key sits in that file as plain text, so keep the file out of anything you commit.

### Cursor (now Grok Build)

Add the server to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project). This block takes the key from
your own environment variable `ODDSRELAY_KEY`, so the file holds no key. If the server then says that no key is set, your
version does not fill the variable in: write the key itself there and keep the file out of anything you commit.

```json
{
  "mcpServers": {
    "oddsrelay": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "oddsrelay-mcp"],
      "env": { "ODDSRELAY_KEY": "${env:ODDSRELAY_KEY}" }
    }
  }
}
```

This repository is also a plugin for it, with the server and both Agent Skills: `.cursor-plugin/plugin.json`. A team admin
can import the repository as a team marketplace (Dashboard, Plugins & MCPs, New marketplace) and set the key there with
Configure variables. On your own, the block above is the simplest.

### Kiro

Powers, Add Custom Power, Import power from a repository URL (Import power from GitHub before Kiro 1.4.236), then paste
`https://github.com/oddsrelay/oddsrelay-mcp`. The power adds the server and both Agent Skills. It reads the key from your
environment variable `ODDSRELAY_KEY`: Kiro asks you to approve that variable the first time.

### Antigravity

```sh
agy plugin install https://github.com/oddsrelay/oddsrelay-mcp
```

The plugin adds the server and both Agent Skills. It stays off until it has your key: open `/plugin` in the command line
tool, or Plugins, Installed in the app, turn it on and paste the key when it asks. It runs `npx -y oddsrelay-mcp@latest`,
which takes the newest server from npm and starts it. The server calls only `https://api.oddsrelay.io`. The plugin has no
hooks and runs nothing else.

### Other editors

`plugin.json`, `mcp.json` and `skills/` at the root of this repository follow the open
[Agent Plugins](https://agent-plugins.org) format, so an editor that reads it can load this repository. If the server then
says that no key is set, your editor passes `${ODDSRELAY_KEY}` on as it is written: add the server with the block under
Cursor instead, with the key itself in it, and keep that file out of anything you commit.

### Gemini CLI

```sh
gemini extensions install https://github.com/oddsrelay/oddsrelay-mcp
```

Gemini CLI installs the extension from the latest release, then asks for your API key, keeps it in your system
keychain and passes it to the server as `ODDSRELAY_KEY`. The extension also loads the Agent Skills below.

## First questions

Ask your assistant:

> Using OddsRelay, which bookmakers carry tennis on the standard board?

That calls `coverage`, which costs no tokens. Then:

> Show the OddsRelay standard board for soccer at Ladbrokes and William Hill, match odds only, first five events.

The assistant finds the bookmaker keys with `bookmakers`, then calls `odds`, which is priced before it runs.

For a region outside the UK & Ireland, ask for raw prices:

> Using OddsRelay, show the raw basketball prices in the US region, first five events, h2h only.

The assistant finds the region code with `regions`, then calls `raw_odds`, priced first in the same way. And for
historical odds:

> Using OddsRelay, show the closing prices of three days ago for soccer in the US region, first five events.

That calls `history`. And when you are building something of your own:

> Using OddsRelay, build me a page that shows each bookmaker's match odds for tomorrow's Premier League games, best price
> first.

## Agent Skills

Two Agent Skills, for assistants that load them. Each works with this server or with plain HTTPS, and the plugins, the
Kiro power and the Gemini CLI extension load both.

- [`oddsrelay`](skills/oddsrelay/SKILL.md), for reading odds: when to reach for OddsRelay, how to quote a call before it
  spends tokens, and how to read the boards.
- [`build-with-oddsrelay`](skills/build-with-oddsrelay/SKILL.md), for writing code on the API: which call to make, how to
  poll and what it costs, how to compare one bet across bookmakers, how old a price is and what each refusal means. It
  carries [`follow-raw.mjs`](skills/build-with-oddsrelay/assets/follow-raw.mjs), which keeps the raw board in memory and
  pays a tenth to a fifth of its price for each update.

## Tools

| Tool | What it reads | Regions | Tokens |
|---|---|---|---|
| `sports` | Sport and competition keys, found by name | every region | none |
| `events` | The events of one sport, with their ids, paged | every region | none |
| `bookmakers` | The bookmaker and exchange keys of one region | every region | none |
| `regions` | The region codes your key reads | | none |
| `coverage` | Which bookmakers carry which sports on one product, and the product's market keys | `raw` in every region; the matched products in the UK & Ireland | none |
| `odds` | A matched board (`standard`, `2up`, `dutching`, `each-way`, `extra-place` or `bog`) for one sport at the bookmakers you name | UK & Ireland only | priced first, capped |
| `raw_odds` | The raw board for one sport, or for the events whose `ids` you name: each bookmaker's own prices, in play too with `in_play`, paged | every region; several international codes in one call | priced first, capped |
| `event_odds` | One event's prices at each bookmaker and exchange carrying it, narrowed to the bookmakers and markets you name | every region | priced first, capped |
| `history` | Historical odds for one sport: the raw board as it stood at a time you name (`snapshot`), or a day's opening and closing prices (`closing`), paged | every region | priced first, capped |
| `usage` | Your plan, token balance, reset time, key scope and regions | | none |

## Regions

`regions` lists the codes your key reads: `uk` is the UK & Ireland, and every other code is an international region.
Each tool takes one `region` code a call. `raw_odds` alone also takes several international codes joined by commas
(`us,global`), read as one board and priced as their sum; `uk` is always asked alone. Leave `region` out and the API
uses `uk`, or refuses with `region_required` and names the code to send.

The matched boards (`odds`) and exchange prices are for the UK & Ireland only: in any other region `odds` is refused
with `product_not_in_region`, and `raw_odds`, `event_odds` and `history` are the tools to use.

`history` reads the UK & Ireland from 17 October 2026, with exchange prices beside the bookmakers' (`bookmakers_only`
leaves them out), and each other region, bookmakers only, from 16 November 2026. A date before a region's first day is
refused with `date_out_of_range` and the earliest date it holds. A day is added the night after it ends, so today's
prices come from `raw_odds`. The server does not wrap one event's price changes or the bulk history files: the
[docs](https://oddsrelay.io/docs) cover those.

Bookmakers file one league under several names, some of them shared with other leagues, and past prices go by those. Ask
for a competition by the key `sports` gives: `history` finds the names its events go by, reads them all in one call and
shows that competition's events first. Other leagues' events that came with them follow if you read on, each with its own
`competition_key`, and an event filed under none has null there. The API's filing can be wrong, and a competition can
have two keys, so a note says whose the others are, and which competitions the API lists then under names that were not
read. From 15 November 2026 on, where the API's list of past events begins, a closing day on which the competition has no
event is not bought, if that list has a game of it from the week before to eight weeks after.

## The token cap

`odds`, `raw_odds`, `event_odds` and `history` take a `max_tokens` argument with a small default. Before each call the server asks the
API what the call would cost (a quote, which spends nothing). If it would cost more than `max_tokens`, the server
makes no call, spends nothing and tells the assistant the price, so the assistant can narrow the filters or ask you
before it tries again with a higher `max_tokens`.

Each call takes one sport or the events you name, so it stays narrow. On `raw_odds`, `event_odds` and the `standard` and
`dutching` boards a call that names no market pays for every market, and naming markets and bookmakers usually brings the
price down. The other matched boards cost the same whatever you name. Showing fewer rows does not lower a price, except
on `raw_odds`, whose page is `limit` events long. One competition, one day or what is in play costs least on `raw_odds`
by the `ids` of its events, which `events` lists at no cost: asked for by a competition's key, a time window or
`in_play`, each costs as much as the whole sport.
`history` always asks for the largest page the API has, because a page of past prices costs the same whatever it holds.

What a call paid for and could not show in one reply is kept in memory for five minutes, so going on with `next_cursor`
costs nothing. After that the cursor is refused, at no cost: the board has moved on, so ask again without it. Past prices
do not move, so a page of `history` stays there to read, and the same question asked again within five minutes, as by an
assistant that stopped waiting for a slow answer, is not paid for twice. The server keeps about 100 MB, what was read last:
naming the markets and bookmakers keeps a page of past prices short, at the same price. `next_page` is the cursor to the
page after a long one. The API takes it for five minutes only, so an assistant that wants both pages asks for it first,
and then reads both to their end for what the two cost.
Every reply from these four tools carries `tokens`: what the call cost and, when it bought something, what is left.

All four only read, but their MCP annotations mark them as calls with a cost rather than read-only, so a client
that asks before such calls will ask you each time. `event_odds` reads the raw board, so it needs a key that can read raw odds.

## Replies

Replies are compact JSON. Long lists are cut to `limit` rows (each tool has its own default) and to a size an
assistant can read in one go, with a `more` note saying how many rows of the page just read were left out. `next_cursor`,
passed back as `cursor` with the same other arguments, goes on from the first row not shown; with others it is refused, at
no cost. A single event or bookmaker too long for one reply comes in parts, each with the next of its bookmakers or
markets and a `part` such as `1 of 3`. Naming the bookmakers and markets you want keeps an event whole.

Errors come back as tool errors with the API's error `code` and, where the API sends them, the values it accepts:
ask for an unknown bookmaker and the error lists the keys it accepts.

## Your key

The server reads the key only from `ODDSRELAY_KEY` and sends it only to `https://api.oddsrelay.io`, in the
`Authorization` header. It never puts the key in a tool reply or an error: if an error ever echoed it, it would be
replaced with `[hidden]`. The server logs nothing. A value that starts with `$`, a setting your editor left unfilled,
counts as no key. The API's own [privacy policy](https://oddsrelay.io/privacy) and [terms](https://oddsrelay.io/terms)
cover what it is asked.

## What it does not do

No tool writes anything, reads or writes files, or calls any host but the OddsRelay API.

## Develop

```sh
npm ci
npm test
```

The tests run the server against a stubbed `fetch` and make no network calls. `npm run bundle` builds
`oddsrelay-mcp.mcpb` from `dist` and the installed dependencies: `manifest.json` describes the bundle, and
`.mcpbignore` keeps sources, tests and development packages out of it. To try the built server by hand,
`npx @modelcontextprotocol/inspector node dist/cli.js` opens it in the MCP Inspector.

## More from OddsRelay

- [oddsrelay-python](https://github.com/oddsrelay/oddsrelay-python): the Python client, `pip install oddsrelay`
- [oddsrelay-js](https://github.com/oddsrelay/oddsrelay-js): the JavaScript and TypeScript client, `npm install oddsrelay`
- [oddsrelay-r](https://github.com/oddsrelay/oddsrelay-r): the R client
- [oddsrelay-sheets](https://github.com/oddsrelay/oddsrelay-sheets): formulas and a template spreadsheet for Google Sheets
- [examples](https://github.com/oddsrelay/examples): short programs to copy, one folder each
- [Libraries and tools](https://oddsrelay.io/docs/libraries), the [docs](https://oddsrelay.io/docs), the [API reference](https://oddsrelay.io/docs/reference) and the [OpenAPI file](https://api.oddsrelay.io/v2/openapi.json)
- Contact: hello@oddsrelay.io

## License

MIT
