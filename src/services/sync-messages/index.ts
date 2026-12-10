import { ENV } from '../../env';
import { FluxuError } from '../../utils/error';
import {
  fetchSyncMessages,
  findSyncGroup,
  SyncGroup,
} from '../../utils/syncClient';
import { saveSyncJobs } from '../common';
import { getSinceDate, parseMessage, upsertMessages } from './utils';

// ----------------------------------------------------------------------

// the group id does not change: resolve the name once per process
let cachedGroup: SyncGroup | null = null;

// ----------------------------------------------------------------------

/**
 * One execution: resolve the group → fetch new messages from Sync → upsert
 * into os_manutencao.group_message → sync_job.
 *
 * Next phases (plate extraction, O.S. lookup, Protheus WS) read from
 * group_message — they do not call Sync for the message list.
 */
export const syncMessages = async () => {
  const jobStartedAt = new Date();
  console.info('[Fluxu] (syncMessages) Starting...');

  try {
    cachedGroup ??= await findSyncGroup(ENV.SYNC_GROUP_NAME);
    const group = cachedGroup;

    const since = await getSinceDate(group.conversation_id);
    const raw = await fetchSyncMessages(group.conversation_id, since);
    const messages = raw.map(parseMessage);

    console.info(
      `[Fluxu] (syncMessages) "${group.name}" since ${since.toISOString()}: ${messages.length} messages`,
    );

    await upsertMessages(messages);

    await saveSyncJobs([
      {
        type: 'sync-messages',
        error: null,
        started_at: jobStartedAt,
        ended_at: new Date(),
      },
    ]);
  } catch (error) {
    console.error('[Fluxu] (syncMessages) Error syncing:', error);
    await saveSyncJobs([
      {
        type: 'sync-messages',
        error: new FluxuError({
          status: 500,
          message: '(syncMessages) Error syncing.',
          error,
        }),
        started_at: jobStartedAt,
        ended_at: new Date(),
      },
    ]).catch((saveError) =>
      console.error('[Fluxu] (syncMessages) Could not save job:', saveError),
    );
  }

  console.info('[Fluxu] (syncMessages) Finished');
};
