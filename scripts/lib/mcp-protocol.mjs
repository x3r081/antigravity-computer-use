/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 server transport.
 *
 * Supports standard MCP newline-delimited JSON messages as well as
 * Content-Length framed messages (responding in the client's framing format).
 */

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export class McpStdioServer {
  constructor({ name, version, instructions = '', tools = [], resources = [], onClose = null }) {
    this.serverInfo = { name, version };
    this.instructions = instructions;
    this.tools = new Map();
    this.resources = new Map();
    this.onClose = onClose;
    this.framing = 'ndjson';
    this.buffer = Buffer.alloc(0);
    this.closed = false;

    for (const tool of tools) {
      this.registerTool(tool);
    }
    for (const resource of resources) {
      this.registerResource(resource);
    }
  }

  registerTool(tool) {
    this.tools.set(tool.name, tool);
  }

  registerResource(resource) {
    this.resources.set(resource.uri, resource);
  }

  start(input = process.stdin, output = process.stdout) {
    this.input = input;
    this.output = output;

    this.input.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (this.buffer.length + buf.length > 32 * 1024 * 1024) {
        this.buffer = Buffer.alloc(0);
        this.#send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Message exceeds maximum 32 MB buffer size.' },
        });
        return;
      }
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.#drainBuffer();
    });

    this.input.on('end', () => this.#shutdown());
    this.input.on('close', () => this.#shutdown());
    this.input.on('error', () => this.#shutdown());
  }

  async #shutdown() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) {
      try {
        await this.onClose();
      } catch (err) {
        process.stderr.write(`[computer-use] shutdown error: ${err?.message ?? err}\n`);
      }
    }
  }

  #drainBuffer() {
    while (this.buffer.length > 0) {
      // Skip leading CR/LF whitespace between messages.
      let start = 0;
      while (start < this.buffer.length && (this.buffer[start] === 0x0d || this.buffer[start] === 0x0a)) {
        start++;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
      }
      if (this.buffer.length === 0) return;

      // Detect Content-Length or Content-Type header framing (LSP/MCP style).
      const prefix = this.buffer.subarray(0, Math.min(48, this.buffer.length)).toString('ascii');
      if (/^Content-(?:Length|Type):/i.test(prefix)) {
        this.framing = 'content-length';
        const sepIdx = this.buffer.indexOf('\r\n\r\n');
        const altSepIdx = sepIdx === -1 ? this.buffer.indexOf('\n\n') : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : altSepIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) return;

        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + sepLen;
        if (this.buffer.length < bodyStart + contentLen) return;

        const raw = this.buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        this.buffer = this.buffer.subarray(bodyStart + contentLen);
        this.#dispatchRaw(raw);
        continue;
      }

      // Standard MCP newline-delimited JSON.
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = this.buffer.subarray(0, nlIdx).toString('utf8').trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (line.length > 0) {
        this.#dispatchRaw(line);
      }
    }
  }

  #dispatchRaw(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.#send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      });
      return;
    }

    this.#handleMessage(msg).catch((err) => {
      process.stderr.write(`[computer-use] unhandled error: ${err?.stack ?? err}\n`);
      if (msg && msg.id !== undefined) {
        this.#send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: err?.message ?? 'Internal server error' },
        });
      }
    });
  }

  async #handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;

    // Notifications have no id and expect no response.
    if (id === undefined) {
      return;
    }

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-03-26';
      this.#send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            ...(this.resources.size > 0 ? { resources: { listChanged: false } } : {}),
          },
          serverInfo: this.serverInfo,
          ...(this.instructions ? { instructions: this.instructions } : {}),
        },
      });
      return;
    }

    if (method === 'ping') {
      this.#send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      const list = [];
      for (const tool of this.tools.values()) {
        list.push({
          name: tool.name,
          ...(tool.title ? { title: tool.title } : {}),
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          ...(tool._meta ? { _meta: tool._meta } : {}),
        });
      }
      this.#send({ jsonrpc: '2.0', id, result: { tools: list } });
      return;
    }

    if (method === 'resources/list') {
      const list = [];
      for (const res of this.resources.values()) {
        list.push({
          uri: res.uri,
          name: res.name,
          ...(res.description ? { description: res.description } : {}),
          mimeType: res.mimeType,
          ...(res._meta ? { _meta: res._meta } : {}),
        });
      }
      this.#send({ jsonrpc: '2.0', id, result: { resources: list } });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      const resource = uri ? this.resources.get(uri) : null;
      if (!resource) {
        this.#send({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        });
        return;
      }
      try {
        const text = typeof resource.read === 'function' ? await resource.read() : String(resource.text || '');
        this.#send({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: resource.uri,
                mimeType: resource.mimeType,
                text,
                ...(resource._meta ? { _meta: resource._meta } : {}),
              },
            ],
          },
        });
      } catch (err) {
        this.#send({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err?.message || String(err) },
        });
      }
      return;
    }

    if (method === 'prompts/list') {
      this.#send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments ?? {};
      const tool = this.tools.get(toolName);
      if (!tool) {
        this.#send({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        });
        return;
      }

      try {
        const result = await tool.handler(args);
        this.#send({ jsonrpc: '2.0', id, result });
      } catch (err) {
        const errorObj = {
          ok: false,
          error: err?.code || err?.name || 'TOOL_ERROR',
          message: err?.message || String(err),
          ...(err?.details ? { details: err.details } : {}),
        };
        this.#send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(errorObj, null, 2) }],
          },
        });
      }
      return;
    }

    this.#send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  #send(payload) {
    if (!this.output || this.output.writableEnded) return;
    const json = JSON.stringify(payload);
    if (this.framing === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      this.output.write(`Content-Length: ${bytes}\r\n\r\n${json}`, 'utf8');
    } else {
      this.output.write(`${json}\n`, 'utf8');
    }
  }
}

export function textResult(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text', text }],
  };
}

export function appResult(structuredContent, textSummary = null) {
  const text =
    typeof textSummary === 'string'
      ? textSummary
      : JSON.stringify(structuredContent, null, 2);
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

export function errorResult(code, message, details = null) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, error: code, message, ...(details ? { details } : {}) }, null, 2),
      },
    ],
  };
}
