import { storedInjectionMarkOf } from '@animalabs/agent-framework';
import { speakerOf } from './speaker.js';

export interface TerminalLine { role: 'you' | 'assistant' | 'other'; text: string }

/** Project only visible text. No raw metadata, tool arguments, reasoning or injected blocks. */
export function terminalHistory(agent: string, messages: readonly {
  participant: string; metadata?: unknown; content: readonly {type: string; text?: unknown}[];
}[]): TerminalLine[] {
  const lines: TerminalLine[] = [];
  let remaining = 128 * 1024;
  for (const message of messages.slice(-50).reverse()) {
    if (storedInjectionMarkOf(message.metadata)) continue;
    if (message.participant !== 'user' && message.participant !== 'assistant' && message.participant !== agent) continue;
    const speaker = speakerOf(message.participant, message.metadata);
    const assistant = message.participant === 'assistant' || message.participant === agent;
    if (!assistant && speaker.kind === 'host') continue;
    const prefix = assistant ? '' : speaker.kind === 'you' ? 'You: ' : speaker.label + ': ';
    const text = message.content.flatMap(block =>
      block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n').trim();
    if (!text) continue;
    const value = (prefix + text).slice(0, Math.min(8192, remaining));
    lines.push({ role: assistant ? 'assistant' : speaker.kind === 'you' ? 'you' : 'other', text: value });
    remaining -= value.length;
    if (remaining <= 0) break;
  }
  return lines.reverse();
}
