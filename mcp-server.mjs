#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';

const SESSION_FILE = path.join(os.homedir(), '.devin', 'devin-ssh', 'session.json');
const API_TIMEOUT_MS = 15_000;

function session() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    throw new Error(
      'Devin SSH extension API is not running. Open the Devin window and run "Devin SSH: Open Console" or "Devin SSH: Connect..." first.',
    );
  }
}

async function apiGet(route, timeoutMs = API_TIMEOUT_MS) {
  const info = session();
  const response = await fetch(`http://127.0.0.1:${info.port}${route}`, {
    headers: { authorization: `Bearer ${info.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return unwrap(response);
}

async function apiPost(route, body = {}, timeoutMs = API_TIMEOUT_MS) {
  const info = session();
  const response = await fetch(`http://127.0.0.1:${info.port}${route}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${info.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return unwrap(response);
}

async function unwrap(response) {
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Devin SSH API returned non-JSON response (${response.status}): ${text.slice(0, 500)}`);
  }
  if (!response.ok || !payload.ok) {
    throw new Error(payload.error || `Devin SSH API HTTP ${response.status}`);
  }
  return payload.result;
}

function text(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function ok(value) {
  return { content: [{ type: 'text', text: text(value) }] };
}

function fail(error) {
  const message = error?.message || String(error);
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function execText(result) {
  const parts = [
    `exitCode: ${result.exitCode}`,
    result.signal ? `signal: ${result.signal}` : undefined,
    result.timedOut ? 'timedOut: true' : undefined,
    result.truncated ? 'truncated: true' : undefined,
    '',
    '--- stdout ---',
    result.stdout || '',
    '',
    '--- stderr ---',
    result.stderr || '',
  ].filter((line) => line !== undefined);
  return parts.join('\n');
}

function fileText(result) {
  const header = [
    `path: ${result.path}`,
    `size: ${result.size}`,
    `bytesRead: ${result.bytesRead}`,
    `truncated: ${result.truncated}`,
    '',
  ].join('\n');
  return `${header}${result.content}`;
}

const server = new McpServer({
  name: 'devin-ssh',
  version: '0.1.0',
});

server.registerTool('ssh_status', {
  title: 'SSH status',
  description: 'Return persistent SSH connection status from the Devin SSH extension.',
  inputSchema: {},
}, async () => {
  try {
    return ok(await apiGet('/status'));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_open_console', {
  title: 'Open SSH console',
  description: 'Open the visible Devin SSH terminal in the IDE.',
  inputSchema: {},
}, async () => {
  try {
    return ok(await apiPost('/open'));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_connect', {
  title: 'Connect SSH',
  description: 'Start or reuse a persistent SSH connection. Authentication is completed by the user in the IDE; do not ask for passwords in chat.',
  inputSchema: {
    host: z.string().min(1).describe('SSH hostname or IP'),
    port: z.number().int().min(1).max(65535).optional().describe('SSH port, default 22'),
    username: z.string().min(1).describe('SSH username'),
    authMethod: z.enum(['interactive', 'agent', 'key', 'password']).optional()
      .describe('interactive asks the user; agent/key/password prompt only for missing secrets'),
    keyPath: z.string().optional().describe('Local private key path when authMethod=key'),
    agentPath: z.string().optional().describe('Agent socket/pipe path or pageant'),
    force: z.boolean().optional().describe('Disconnect an existing connection before connecting'),
  },
}, async (args) => {
  try {
    return ok(await apiPost('/connect', args, 5 * 60_000));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_disconnect', {
  title: 'Disconnect SSH',
  description: 'Close the persistent SSH connection.',
  inputSchema: {},
}, async () => {
  try {
    return ok(await apiPost('/disconnect'));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_exec', {
  title: 'Execute SSH command',
  description: 'Run a command on the persistent SSH connection and return bounded stdout/stderr.',
  inputSchema: {
    command: z.string().min(1).describe('Remote shell command'),
    timeoutMs: z.number().int().min(1).max(30 * 60_000).optional()
      .describe('Channel wait limit, default 120000 ms'),
    pty: z.boolean().optional().describe('Allocate a remote PTY for interactive commands'),
    stdin: z.string().optional().describe('Optional stdin sent once, then EOF'),
  },
}, async (args) => {
  try {
    const timeoutMs = (args.timeoutMs || 120_000) + API_TIMEOUT_MS;
    return ok(execText(await apiPost('/exec', args, timeoutMs)));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_console', {
  title: 'Read SSH console',
  description: 'Read recent output rendered in the Devin SSH terminal (PTY stream tail).',
  inputSchema: {
    chars: z.number().int().min(1).max(300_000).optional()
      .describe('Tail size in chars, default 20000'),
    plain: z.boolean().optional().describe('Strip ANSI escape sequences for readability'),
  },
}, async (args) => {
  try {
    const query = new URLSearchParams();
    if (args?.chars) query.set('chars', String(args.chars));
    if (args?.plain) query.set('plain', '1');
    const suffix = query.size ? `?${query}` : '';
    const result = await apiGet(`/transcript${suffix}`);
    return ok(result?.text ?? result);
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_agent_log', {
  title: 'Read agent activity log',
  description: 'Read the agent-side activity log (exec/sftp/session markers), separate from the user console.',
  inputSchema: {
    chars: z.number().int().min(1).max(300_000).optional()
      .describe('Tail size in chars, default 20000'),
    plain: z.boolean().optional().describe('Strip ANSI escape sequences'),
  },
}, async (args) => {
  try {
    const query = new URLSearchParams();
    if (args?.chars) query.set('chars', String(args.chars));
    if (args?.plain) query.set('plain', '1');
    const suffix = query.size ? `?${query}` : '';
    const result = await apiGet(`/agent-log${suffix}`);
    return ok(result?.text ?? result);
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_shell_input', {
  title: 'Type into SSH console',
  description: 'Send raw input to the interactive shell shown in the Devin SSH terminal.',
  inputSchema: {
    data: z.string().describe('Raw input for the user shell, e.g. "ls\\n"'),
  },
}, async ({ data }) => {
  try {
    return ok(await apiPost('/shell-input', { data }));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_input', {
  title: 'Send SSH input',
  description: 'Send raw input to the most recently started active SSH exec channel.',
  inputSchema: {
    data: z.string().describe('Raw input to write to the active remote channel'),
  },
}, async ({ data }) => {
  try {
    return ok(await apiPost('/input', { data }));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_read_file', {
  title: 'Read remote file',
  description: 'Read a remote UTF-8 file over SFTP, bounded by maxBytes.',
  inputSchema: {
    path: z.string().min(1).describe('Remote file path'),
    maxBytes: z.number().int().min(1).max(2 * 1024 * 1024).optional()
      .describe('Maximum bytes to read, default and max 2 MiB'),
  },
}, async (args) => {
  try {
    return ok(fileText(await apiPost('/read', args, 120_000)));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_write_file', {
  title: 'Write remote file',
  description: 'Write UTF-8 content to a remote file over SFTP.',
  inputSchema: {
    path: z.string().min(1).describe('Remote file path'),
    content: z.string().describe('UTF-8 file content'),
    append: z.boolean().optional().describe('Append instead of overwrite'),
  },
}, async (args) => {
  try {
    const body = {
      path: args.path,
      contentBase64: Buffer.from(args.content, 'utf8').toString('base64'),
      append: Boolean(args.append),
    };
    return ok(await apiPost('/write', body, 120_000));
  } catch (error) {
    return fail(error);
  }
});

server.registerTool('ssh_list_dir', {
  title: 'List remote directory',
  description: 'List remote directory entries over SFTP.',
  inputSchema: {
    path: z.string().min(1).optional().describe('Remote directory path, default .'),
  },
}, async (args) => {
  try {
    return ok(await apiPost('/list', args || {}, 120_000));
  } catch (error) {
    return fail(error);
  }
});

async function main() {
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
