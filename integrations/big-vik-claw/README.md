# Big Vik Claw MCP integration

Connect a local MCP client to your own running Big Vik Claw installation. This package contains the connector only, not the BVC engine or internal plugins.

## Requirements
- Big Vik Claw from https://github.com/FizzNetwork/bigvik-claw-public/releases/latest, running locally on port 8477.
- Node.js 18 or newer. Windows is the tested target.
- The local BVC bridge must be configured and authorized by the user.

## Claude Code
Run `/plugin marketplace add FizzNetwork/bigvik-claw-public` then `/plugin install big-vik-claw@fizznetwork-bvc`.

## Other MCP clients
The existing npm package is https://www.npmjs.com/package/@fizznetwork/vik-mcp-server. Use a stdio MCP configuration with command `npx` and arguments `-y @fizznetwork/vik-mcp-server@1.1.1`.

## Security and privacy
The connector communicates with 127.0.0.1:8477 and reads its local bridge credential from the installed application's configuration at runtime. No credentials or user files are bundled. It discovers the tools made available by the user's installed BVC plugins, which may include file writes, command execution, messaging, and other consequential actions. Review each tool and its permissions before allowing it. The connector does not itself send requests to a hosted FizzNetwork MCP endpoint. Downstream BVC integrations and AI clients have their own data handling. Do not expose the loopback bridge to the internet.

## Verification
Node syntax check and MCP initialize handshake; local tools/list smoke test. Directory approval is separate from repository availability.

Support: https://github.com/FizzNetwork/bigvik-claw-public/issues
License: MIT (connector).
