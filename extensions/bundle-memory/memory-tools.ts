/**
 * The agent's memory tools (memory--search, read, overview and timeline), answered by the Host itself: there is no
 * connector process behind them. The timeline (timeline-read.ts) is the bound strategy's, and is answered by the module that adds this one. A list, and under `gitPublication` a page, needs no OKFy. A search asks OKFy, which is started
 * for it (okfy-process.ts). An OKFy that died, hangs or cannot be started costs a search, never the tools.
 *
 * The recipe's `mcpServers.memory` says how OKFy is started and which tools the agent gets; the framework connects no
 * server for it. Below, a read is called by the OKFy tool that allows it (okfy_query, okfy_show, okfy_overview); a call of the
 * agent by that name, as its older conversation shows them, is answered too.
 */
import type { EventResponse, McplServerConfig, Module, ToolCall, ToolDefinition, ToolResult } from '@animalabs/agent-framework';
import type { FactsOption } from './facts-read.js';
import { askFacts, FACTS_TOOL, FACTS_TOOL_NAME } from './facts-tool.js';
import { askRules, RULES_TOOL, RULES_TOOL_NAME } from './rules-read.js';
import { MainReads } from './main-reads.js';
import { calledTool } from './agent-tool-names.js';
import { factsOnDisk, FactsKept, NotesReadRefusedError, ordinaryTool, refuse, scopedRead, SearchFailedError, scopedSearch, shownPart, type OkfyQuery } from './notes-scope.js';
import { OkfyNoAnswerError, OkfyProcess } from './okfy-process.js';
import { V1_TIMELINE_TOOL, V1_TIMELINE_TOOL_NAME } from './timeline-read.js';

/** A turn waits for a search. Its start has a limit of the framework's own. */
const SEARCH_DEADLINE_MS = 50_000;

/** What isolateMemoryTools makes of the recipe's memory server for the agent. */
export interface MemoryReads {
  /** How OKFy is started. */
  server: McplServerConfig;
  root: string;
  /** gitPublication: every read is answered from the commit the checked-out branch names (main-reads.ts), and none from the working tree. */
  readMain: boolean;
  /** By OKFy's names (agent-tool-names.ts), in the order they are offered. */
  tools: readonly string[];
  /** The memory writes no timeline records (with-summaries.ts): the tools don't speak of them. */
  noTimeline?: boolean;
  /** The `facts` option: a search says what holds now of what it names (facts-read.ts), and memory--facts answers exact questions. */
  facts?: FactsOption;
}

export class MemoryToolsModule implements Module {
  readonly name = 'memory';
  private readonly okfy: OkfyProcess;
  private readonly main: MainReads | null;
  private readonly facts: FactsKept | undefined;
  private readonly definitions: ToolDefinition[];

  /** `timeline`: answers the timeline tool, which is offered with it only (nativeReview.v1TimelineTool). */
  constructor(private readonly reads: MemoryReads, idleMs?: number, private readonly timeline?: (call: ToolCall) => ToolResult) {
    this.okfy = new OkfyProcess({ ...reads.server, requestTimeoutMs: SEARCH_DEADLINE_MS }, {}, idleMs);
    this.main = reads.readMain ? new MainReads(reads.root, reads.facts) : null;
    this.facts = reads.facts && new FactsKept(reads.facts);
    this.definitions = [
      ...reads.tools.map(name => ordinaryTool({ name }, reads.readMain, timeline !== undefined, reads.noTimeline) as unknown as ToolDefinition),
      ...(timeline ? [V1_TIMELINE_TOOL] : []),
      ...(reads.facts ? [FACTS_TOOL] : []),
      ...(reads.facts?.rules ? [RULES_TOOL] : []),
    ];
  }

  async start(): Promise<void> {}
  /** Resolves once OKFy is confirmed exited. */
  stop(): Promise<void> { return this.okfy.close(); }
  getTools(): ToolDefinition[] { return this.definitions; }
  async onProcess(): Promise<EventResponse> { return {}; }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    const { input } = call;
    if (this.timeline && call.name === V1_TIMELINE_TOOL_NAME) return this.timeline(call);
    const name = calledTool(call.name);
    const failed = (error: string): ToolResult => ({ success: false, isError: true, error });
    try {
      if (!this.reads.tools.includes(name) && !(name === FACTS_TOOL_NAME && this.facts) && !(name === RULES_TOOL_NAME && this.facts?.option.rules)) refuse('tool is not available in ordinary turns');
      if (!input || typeof input !== 'object' || Array.isArray(input)) refuse('expected object arguments');
      const { text, isError } = await this.answer(name, input as Record<string, unknown>);
      return isError ? failed(text) : { success: true, data: text };
    } catch (error) {
      return failed(error instanceof NotesReadRefusedError || error instanceof SearchFailedError ? error.message
        : error instanceof OkfyNoAnswerError ? `Bundle memory: the note was not read (${error.message}); this does not say that it is absent. Try again later.`
          : 'Bundle memory: scoped read refused; no bundle operation was dispatched');
    }
  }

  private async answer(name: string, input: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    if (this.main) return this.main.call(name, input, this.search, this.timeline !== undefined);
    const { root } = this.reads;
    if ((name === FACTS_TOOL_NAME || name === RULES_TOOL_NAME) && this.facts) {
      const answer = (name === RULES_TOOL_NAME ? askRules : askFacts)(factsOnDisk(root, this.facts), input, Date.now());
      return typeof answer === 'string' ? { text: `${name}: ${answer}`, isError: true } : { text: JSON.stringify(answer), isError: false };
    }
    const answer = name === 'okfy_query' ? await scopedSearch(root, input, this.search, this.timeline !== undefined, this.facts) : scopedRead(root, name, input, this.facts !== undefined);
    if (answer !== undefined) return { text: JSON.stringify(answer), isError: false };
    const { section, outline, ...page } = input;
    const { isError, content } = await this.okfy.read('okfy_show', { ...page, ...shownPart({ section, outline }) });
    return { text: textOf(content), isError: isError === true };
  }

  private readonly search: OkfyQuery = async input => {
    let answered: Awaited<ReturnType<OkfyProcess['read']>>;
    try {
      answered = await this.okfy.read('okfy_query', input);
    } catch (err) {
      throw new SearchFailedError(err instanceof Error ? err.message : String(err));
    }
    const text = textOf(answered.content);
    let answer: Record<string, unknown> | null = null;
    try { answer = answered.isError ? null : JSON.parse(text) as Record<string, unknown>; } catch { /* no usable answer */ }
    if (!answer || typeof answer !== 'object' || answer.error) {
      throw new SearchFailedError(`OKFy: ${String(answer?.message ?? (text || 'no usable answer')).slice(0, 300)}`);
    }
    return answer;
  };
}

const textOf = (content: ReadonlyArray<{ type: string; text?: unknown }> | undefined): string =>
  content?.[0]?.type === 'text' ? String(content[0].text) : '';
