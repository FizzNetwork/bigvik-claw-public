# BigVik Claw (BVC)

Desktop AI command centre for Solana / FizzNetwork — Electron shell that unifies
Claude, GPT, Ollama, and OpenRouter behind one interface with a plugin system.

## Install

Grab the latest signed installer from the **[Releases](https://github.com/FizzNetwork/bigvik-claw-public/releases/latest)** page.

## Plugins

The public build ships **without plugins**. All plugins — Warroom, Social Vik,
Fizznet Nexa Cascade, Sim Link, MCP Client, and more — install at runtime
through the **[VIKZBITZ Chip Store](https://vikzbitz.viktim.xyz/)**.

Open BVC → Vik panel → chip store, or Ctrl+Shift+Z.

## Ports

- `localhost:8477` — Bridge HTTP API (`/bridge/health`, `/bridge/ask`, `/bridge/tool`, `/bus/events`)

## Requirements

- Windows 10/11 x64
- Node 20+ (for building from source)

## Build from source

```
npm install
npm start                 # dev
npm run dist              # build installer
```

## License

See [LICENSE](./LICENSE).

## Support

Issues: https://github.com/FizzNetwork/bigvik-claw-public/issues
Website: https://claw.viktim.xyz
