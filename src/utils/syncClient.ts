import { z } from 'zod';
import { ENV } from '../env';
import { FluxuError } from './error';
import { httpJson } from './http';

// ----------------------------------------------------------------------

// Sync public API (chat da Ibor). Reference: docs/sync-public-api.md
// Every answer comes wrapped in { data, meta, timestamp, correlation_id }.

// safety net: a paging bug must never become an infinite loop
const MAX_PAGES = 50;
const PAGE_SIZE = 100;

// ----------------------------------------------------------------------

const SyncGroupSchema = z.object({
  conversation_id: z.uuid(),
  name: z.string(),
  group_jid: z.string().nullish(),
  channel: z.object({ id: z.string(), name: z.string() }).nullish(),
  last_message_at: z.string().nullish(),
});
export type SyncGroup = z.infer<typeof SyncGroupSchema>;

const SyncMessageSchema = z.object({
  id: z.uuid(),
  conversation_id: z.uuid(),
  external_id: z.string().nullish(),
  direction: z.string(),
  content_type: z.string(),
  text: z.string().nullish(),
  sender: z
    .object({
      user_id: z.string().nullish(),
      name: z.string().nullish(),
      phone_number: z.string().nullish(),
      participant: z.string().nullish(),
    })
    .nullish(),
  media: z
    .object({
      file_id: z.string().nullish(),
      mime_type: z.string().nullish(),
      size_bytes: z.number().nullish(),
    })
    .nullish(),
  reply_to_external_id: z.string().nullish(),
  created_at: z.iso.datetime({ offset: true }),
  is_edited: z.boolean().nullish(),
  is_deleted: z.boolean().nullish(),
});
export type SyncMessage = z.infer<typeof SyncMessageSchema>;

const SignedUrlSchema = z.object({
  file_id: z.string(),
  filename: z.string().nullish(),
  mime_type: z.string().nullish(),
  url: z.url(),
});

const envelope = <T extends z.ZodType>(data: T) =>
  z.object({
    data,
    meta: z.object({ next_cursor: z.string().nullish() }).nullish(),
  });

// ----------------------------------------------------------------------

const syncGet = async (path: string, params: Record<string, string> = {}) => {
  const url = new URL(`${ENV.SYNC_API_URL}${path}`);
  Object.entries(params).forEach(([key, value]) =>
    url.searchParams.set(key, value),
  );
  // never "Authorization: Bearer" — Sync rejects it for API keys
  return httpJson({
    url: url.toString(),
    headers: { 'x-api-key': ENV.SYNC_API_KEY },
  });
};

// ----------------------------------------------------------------------

/** Workspace, effective scopes and who the key acts as. */
export const getSyncMe = async (): Promise<unknown> =>
  envelope(z.unknown()).parse(await syncGet('/me')).data;

export const searchSyncGroups = async (search: string): Promise<SyncGroup[]> =>
  envelope(z.array(SyncGroupSchema)).parse(
    await syncGet('/whatsapp/groups', { search, limit: '200' }),
  ).data;

/**
 * Resolves the group by name. Ambiguity is an error on purpose: reading the
 * wrong group would point O.S. of another unit.
 */
export const findSyncGroup = async (name: string): Promise<SyncGroup> => {
  const groups = await searchSyncGroups(name);
  const exact = groups.filter(
    (group) => normalize(group.name) === normalize(name),
  );
  const candidates = exact.length > 0 ? exact : groups;

  if (candidates.length !== 1) {
    throw new FluxuError({
      status: 500,
      message: `(findSyncGroup) Expected 1 group for "${name}", found ${candidates.length}: ${candidates.map((g) => g.name).join(' | ') || '-'}`,
    });
  }
  return candidates[0];
};

/**
 * Messages created after `since`, oldest first. The API pages backwards in
 * time (newest first), so the pages are reversed at the end.
 */
export const fetchSyncMessages = async (
  conversationId: string,
  since: Date,
): Promise<SyncMessage[]> => {
  const messages: SyncMessage[] = [];
  let cursor: string | null | undefined;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const params: Record<string, string> = {
      limit: String(PAGE_SIZE),
      since: since.toISOString(),
    };
    if (cursor) params.cursor = cursor;

    const body = envelope(z.array(SyncMessageSchema)).parse(
      await syncGet(
        `/whatsapp/conversations/${conversationId}/messages`,
        params,
      ),
    );
    messages.push(...body.data);

    cursor = body.meta?.next_cursor;
    if (!cursor) return messages.reverse();
  }

  throw new FluxuError({
    status: 500,
    message: `(fetchSyncMessages) More than ${MAX_PAGES} pages, aborting.`,
  });
};

/** Short-lived URL to download an attachment. Never store it: store file_id. */
export const getSyncFileUrl = async (fileId: string, expiresIn = 600) =>
  envelope(SignedUrlSchema).parse(
    await syncGet(`/files/${fileId}/signed-url`, {
      expires_in: String(expiresIn),
    }),
  ).data;

// ----------------------------------------------------------------------

const normalize = (value: string) =>
  value.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
