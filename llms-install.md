# Installing Presscart MCP Server

Presscart MCP is a hosted remote MCP server using Streamable HTTP and OAuth 2.1. No local installation, dependencies, or build step is required.

## Setup

1. Add the `presscart` server entry to your `cline_mcp_settings.json` file (inside the `mcpServers` object):

```json
{
  "mcpServers": {
    "presscart": {
      "url": "https://mcp.presscart.com/mcp",
      "type": "streamableHttp"
    }
  }
}
```

   Use camelCase `"type": "streamableHttp"` so Cline connects over Streamable HTTP instead of falling back to SSE.

2. Authentication uses OAuth 2.1 browser sign-in — no manual API key header is required. When your client connects, complete sign-in with your Presscart account in the browser window that opens.

3. Full setup guide and client documentation: https://docs.presscart.com/ai/mcp-server
