/**
 * Live log of MCP tool calls for the activity panel: tool, one-line summary, duration, ok/error.
 * In memory only, capped; the panel subscribes to updates.
 */
import type { ToolResultLike } from '@bbmcp/core';

export interface ActivityEntry {
  /** Monotonic id (for UI keys). */
  id: number;
  /** ISO time the call finished. */
  time: string;
  tool: string;
  /** First line of the result text (or the error), at most 160 chars. */
  summary: string;
  durationMs: number;
  ok: boolean;
}

const MAX_SUMMARY = 160;

export class ActivityLog {
  private readonly items: ActivityEntry[] = [];
  private readonly listeners = new Set<(entries: readonly ActivityEntry[]) => void>();
  private nextId = 1;

  constructor(private readonly capacity = 200) {}

  /** Entries, newest first. */
  entries(): readonly ActivityEntry[] {
    return this.items;
  }

  /** Records a finished call. */
  record(tool: string, result: ToolResultLike, durationMs: number, now: Date = new Date()): ActivityEntry {
    const entry: ActivityEntry = {
      id: this.nextId++,
      time: now.toISOString(),
      tool,
      summary: summarize(result),
      durationMs: Math.round(durationMs),
      ok: result.isError !== true,
    };
    this.items.unshift(entry);
    if (this.items.length > this.capacity) this.items.length = this.capacity;
    for (const l of this.listeners) l(this.items);
    return entry;
  }

  clear(): void {
    this.items.length = 0;
    for (const l of this.listeners) l(this.items);
  }

  subscribe(listener: (entries: readonly ActivityEntry[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function summarize(result: ToolResultLike): string {
  const text = result.content.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text ?? '';
  const line = text.split('\n', 1)[0]!.trim() || (result.isError ? 'error' : 'ok');
  return line.length > MAX_SUMMARY ? line.slice(0, MAX_SUMMARY - 1) + '…' : line;
}
