import { ENV } from './env';
import { processMessages } from './services/process-messages';
import { sendLabor } from './services/send-labor';
import { syncMessages } from './services/sync-messages';
import { createLoopExecutor } from './utils/loopExecutor';

// ----------------------------------------------------------------------

// prefix all console methods with a timestamp
(['log', 'info', 'warn', 'error'] as const).forEach((method) => {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) =>
    original(`[${new Date().toISOString()}]`, ...args);
});

//

console.info('[Fluxu] Starting BOT API');
console.info(`[Fluxu] TZ: ${ENV.TZ}`);

// ----------------------------------------------------------------------

// one executor per source: runs never overlap, errors are logged by the executor
const messagesSync = createLoopExecutor({
  id: 'sync-messages',
  fn: syncMessages,
  timeoutMs: 10 * 60_000,
  intervalMs: 2 * 60_000,
});

// reads only group_message: does not wait for the sync, the next run catches up
const messagesProcess = createLoopExecutor({
  id: 'process-messages',
  fn: processMessages,
  timeoutMs: 10 * 60_000,
  intervalMs: 2 * 60_000,
});

// phase 3: does nothing while PROTHEUS_ENABLED=false
const laborSend = createLoopExecutor({
  id: 'send-labor',
  fn: sendLabor,
  timeoutMs: 10 * 60_000,
  intervalMs: 2 * 60_000,
});

// ----------------------------------------------------------------------

// waits for the running execution so a run is not cut halfway
const shutdown = async (signal: string) => {
  console.info(`[Fluxu] ${signal} received, shutting down...`);
  await Promise.all([
    messagesSync.stop(),
    messagesProcess.stop(),
    laborSend.stop(),
  ]);
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
