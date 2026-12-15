import { appendFileSync } from 'node:fs';

// Keep full RPC frames (especially thinking, tool arguments and results) out of the UI channel.
export function recordActivity(file, frame) {
  let event;
  switch (frame.type) {
    case 'message_start':
    case 'auto_retry_start':
    case 'reset':
      if (frame.type === 'message_start' && frame.message?.role !== 'assistant') return;
      event = { type: 'reset' };
      break;
    case 'delta':
    case 'message_update': {
      const update = frame.assistantMessageEvent;
      const text = frame.type === 'delta' ? frame.text : update?.type === 'text_delta' ? update.delta : undefined;
      if (typeof text !== 'string' || !text) return;
      event = { type: 'delta', text: text.slice(-4096) };
      break;
    }
    case 'tool_execution_start': {
      if (!frame.toolCallId || typeof frame.toolName !== 'string') return;
      const args = frame.args ?? frame.toolArgs;
      const path = args?.path ?? args?.file_path;
      const label = typeof path === 'string' && !path.includes('://') ? path.slice(-160) : undefined;
      event = { type: 'start', id: frame.toolCallId, tool: frame.toolName.slice(0, 64), label };
      break;
    }
    case 'tool_execution_end':
      if (!frame.toolCallId) return;
      event = { type: 'end', id: frame.toolCallId, error: frame.isError === true };
      break;
    case 'advisor_catchup_start':
      event = { type: 'start', id: 'omp:advisor', tool: 'Advisor review' };
      break;
    case 'advisor_catchup_end':
      event = { type: 'end', id: 'omp:advisor', error: false };
      break;
    default:
      return;
  }
  appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}
