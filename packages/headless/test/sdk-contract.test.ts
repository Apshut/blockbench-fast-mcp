/**
 * Checks the shared contract against the real MCP SDK (v2): every tool registers, tools/list keeps
 * the fixed order, metadata survives, inputs are validated by the SDK, handler errors become
 * isError results. Uses the in-memory transport (no process spawn).
 */
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { BbmcpError, TOOL_NAMES, registerTools, serverInstructions, toolErrorResult } from '@bbmcp/core';

async function connect() {
  const server = new McpServer({ name: 'test', version: '0.0.0' }, { instructions: serverInstructions('headless') });
  registerTools(
    server as never,
    {
      model_list: () => ({ content: [{ type: 'text', text: '0 models' }], structuredContent: { models: [] } }),
      model_inspect: () => {
        throw new BbmcpError('NOT_FOUND', 'No file "x.bbmodel".', { candidates: ['y.bbmodel'] });
      },
    },
    (name) => toolErrorResult(new BbmcpError('NOT_IMPLEMENTED', `${name} is not implemented yet.`)),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(b);
  return { server, client };
}

describe('contract x MCP SDK', () => {
  it('lists every tool in order with annotations, _meta and output schemas', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.model_edit!._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(byName.model_inspect!._meta?.['anthropic/maxResultSizeChars']).toBe(200000);
    expect(byName.model_render!.annotations?.readOnlyHint).toBe(true);
    expect(byName.model_edit!.annotations?.destructiveHint).toBe(true);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.outputSchema?.type).toBe('object');
      expect(t.title).toBeTruthy();
    }
    expect(client.getInstructions()).toContain('Efficient loop');
    expect(LATEST_PROTOCOL_VERSION).toBe('2025-11-25');
  });

  it('validates input, returns structured results and tool errors', async () => {
    const { client } = await connect();
    const ok = await client.callTool({ name: 'model_list', arguments: {} });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ models: [] });

    const err = await client.callTool({ name: 'model_inspect', arguments: { file: 'x.bbmodel' } });
    expect(err.isError).toBe(true);
    expect(JSON.stringify(err.content)).toContain('NOT_FOUND: No file');
    expect(JSON.stringify(err.content)).toContain('Candidates: y.bbmodel');

    const ni = await client.callTool({ name: 'model_edit', arguments: { file: 'a.bbmodel', ops: [{ op: 'delete', target: 'x' }] } });
    expect(ni.isError).toBe(true);
    expect(JSON.stringify(ni.content)).toContain('NOT_IMPLEMENTED');

    // Schema validation happens in the SDK before the handler runs.
    const bad = await client.callTool({ name: 'model_edit', arguments: { file: 'a.bbmodel', ops: [{ op: 'nope' }] } }).catch((e: unknown) => e);
    const text = JSON.stringify(bad instanceof Error ? bad.message : bad);
    expect(text.toLowerCase()).toMatch(/invalid|validation/);

    // Unknown keys fail before the handler, naming the key meant (D-STRICT-KEYS): the SDK used to
    // strip them, so "pivot" left the bone at [0,0,0] and "dryrun" made a real edit.
    const errorText = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: 'model_edit', arguments: { file: 'a.bbmodel', ...args } }).catch((e: unknown) => e);
      return r instanceof Error ? r.message : JSON.stringify((r as { content?: unknown }).content);
    };
    expect(await errorText({ ops: [{ op: 'add_tree', nodes: [{ group: 'wing', pivot: [3, 11, 0] }] }] })).toMatch(/ops\.0\.nodes\.0: Unknown key \\?"pivot\\?" \(did you mean \\?"origin\\?"\?\)/);
    expect(await errorText({ dryrun: true, ops: [{ op: 'delete', target: 'x' }] })).toMatch(/Unknown key \\?"dryrun\\?" \(did you mean \\?"dry_run\\?"\?\)/);
  });
});
