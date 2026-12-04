# OddsRelay for Claude

This plugin adds the OddsRelay Agent Skill. It teaches Claude when to reach for OddsRelay and how to read bookmaker
odds from the OddsRelay API: each bookmaker's own prices for the UK & Ireland and every other region OddsRelay serves,
the UK & Ireland matched boards and historical odds. It also teaches Claude to price a call before it spends tokens
and to read the replies.

API docs: https://oddsrelay.io/docs

## What it runs and sends

The plugin runs nothing by itself and holds no key. When you ask for odds, Claude follows the skill: it uses the
OddsRelay MCP server if you have added it, or calls `https://api.oddsrelay.io` over HTTPS with the OddsRelay API key
you have set as `ODDSRELAY_KEY`. Your key and your requests go only to `api.oddsrelay.io`.

## Get a key

Sign up at [app.oddsrelay.io/signup](https://app.oddsrelay.io/signup) and copy your key from the dashboard.
Free gives you 50,000 tokens for 14 days from sign-up, with no card, then no tokens until you choose a plan, on the same key. [Plans and token prices](https://oddsrelay.io/pricing).
Paid plans are for personal use. Any business, even one using the data only in-house, and any product that serves
other people runs on Enterprise; a business can try the data on Free first.

## Add the MCP server

The skill works best beside the OddsRelay MCP server, which prices every call that spends tokens and refuses one above
a cap. In Claude Code:

```sh
claude mcp add --transport stdio oddsrelay --env ODDSRELAY_KEY=your_key_here -- npx -y oddsrelay-mcp
```

Other clients, and the server's source: https://github.com/oddsrelay/oddsrelay-mcp

## License

MIT
