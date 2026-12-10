import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENV } from '../env';
import {
  fetchSyncMessages,
  getSyncFileUrl,
  getSyncMe,
  searchSyncGroups,
} from '../utils/syncClient';

// ----------------------------------------------------------------------

// Read-only exploration of the Sync API — no DB access.
//
//   npm run explorar                 → /me + groups matching SYNC_GROUP_NAME
//   npm run explorar -- 30           → + messages of the last 30 days into out/
//   npm run explorar -- 30 --fotos   → + downloads the images into out/fotos/
//
// Use it to learn the group's pattern (who posts, photo only or with text,
// start vs end) before writing the parser.

const OUT_DIR = join(__dirname, '..', '..', 'out');

// ----------------------------------------------------------------------

const main = async () => {
  const days = Number(process.argv[2] ?? 0);
  const downloadPhotos = process.argv.includes('--fotos');

  console.info('== GET /me');
  console.dir(await getSyncMe(), { depth: null });

  console.info(`\n== GET /whatsapp/groups?search=${ENV.SYNC_GROUP_NAME}`);
  const groups = await searchSyncGroups(ENV.SYNC_GROUP_NAME);
  console.table(
    groups.map((g) => ({
      conversation_id: g.conversation_id,
      name: g.name,
      channel: g.channel?.name,
      last_message_at: g.last_message_at,
    })),
  );

  if (!days) return;
  if (groups.length !== 1) {
    console.warn(
      `Expected 1 group, found ${groups.length}. Narrow SYNC_GROUP_NAME.`,
    );
    return;
  }

  const since = new Date(Date.now() - days * 24 * 60 * 60_000);
  const messages = await fetchSyncMessages(groups[0].conversation_id, since);

  mkdirSync(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `mensagens-${days}d.json`);
  writeFileSync(file, JSON.stringify(messages, null, 2));
  console.info(
    `\n== ${messages.length} messages since ${since.toISOString()} → ${file}`,
  );

  console.table(
    messages.map((m) => ({
      sent_at: m.created_at,
      sender: m.sender?.name ?? m.sender?.phone_number,
      type: m.content_type,
      text: m.text?.slice(0, 60),
      file: m.media?.file_id ? 'yes' : '',
    })),
  );

  if (!downloadPhotos) return;

  const photosDir = join(OUT_DIR, 'fotos');
  mkdirSync(photosDir, { recursive: true });
  for (const message of messages) {
    const fileId = message.media?.file_id;
    if (!fileId || !message.media?.mime_type?.startsWith('image/')) continue;

    const { url } = await getSyncFileUrl(fileId);
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) {
      console.warn(`Could not download ${fileId}: HTTP ${res.status}`);
      continue;
    }
    const name = `${message.created_at.replace(/[:.]/g, '-')}-${fileId}.jpg`;
    writeFileSync(join(photosDir, name), Buffer.from(await res.arrayBuffer()));
  }
  console.info(`\n== photos → ${photosDir}`);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
