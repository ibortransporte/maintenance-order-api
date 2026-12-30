import { z } from 'zod';
import * as dotenv from 'dotenv';
import { normalizePhone } from './utils/phone';

dotenv.config();

// ----------------------------------------------------------------------

/** "phone:codfunc,..." → Map(normalized phone → codfunc). Fails on startup if malformed. */
const parseSenderEmployees = (value: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const item of value.split(',').map((part) => part.trim())) {
    if (!item) continue;
    const [phone, codfunc, ...rest] = item
      .split(':')
      .map((part) => part.trim());
    const normalized = normalizePhone(phone ?? '');
    if (!normalized || !codfunc || rest.length > 0) {
      throw new Error(`Invalid SENDER_EMPLOYEES item: "${item}"`);
    }
    map.set(normalized, codfunc);
  }
  return map;
};

// ----------------------------------------------------------------------

const envs = z
  .object({
    NODE_ENV: z.enum(['production']),
    TZ: z.enum(['America/Sao_Paulo']),
    BOT_SAVE_JOBS: z.enum(['true', 'false']).default('true'),
    //
    MSSQL_HOST: z.string().nonempty(),
    MSSQL_PORT: z.coerce.number(),
    MSSQL_USER: z.string().nonempty(),
    MSSQL_PASSWORD: z.string().nonempty(),
    //
    SYNC_API_URL: z.url(),
    SYNC_API_KEY: z.string().regex(/^sync_(live|test)_/, 'Invalid Sync key'),
    SYNC_GROUP_NAME: z.string().nonempty(),
    SYNC_BACKFILL_DAYS: z.coerce.number().int().positive().default(7),
    //
    PROCESS_DRY_RUN: z.enum(['true', 'false']).default('false'),
    // empty in .env = not set
    PROCESS_FROM: z.preprocess(
      (value) => value || undefined,
      z.iso.datetime({ offset: true }).optional(),
    ),
    // phone that sends the start/end photos → employee (TL_CODIGO), "phone:codfunc,..."
    // An event of a phone out of this list goes to review, never to another employee.
    SENDER_EMPLOYEES: z.string().default(
      '553195033842:1002,553284312328:1002,553291425396:1003', // Posto Remoto, Ian, Diego
    ),
    // phones whose photos are never events: "Liberado" of the JF supervisor is
    // the truck released to run, not a labor
    IGNORED_SENDERS: z.string().default('553299503924'),
    OS_SERVICE: z.string().nonempty().default('PV0001'),
    LABOR_CODFUNC: z.string().nonempty().default('1002'),
    OS_WAIT_HOURS: z.coerce.number().positive().default(24),
    //
    PLATE_READER_URL: z.url().default('http://plate-reader:8000'),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_MODEL: z.string().nonempty().default('gpt-5.4-mini'),
    //
    // phase 3: send the labor entries to the Protheus WS (MNTAPIMO)
    PROTHEUS_ENABLED: z.enum(['true', 'false']).default('false'),
    PROTHEUS_REST_URL: z.url().default('http://192.168.2.45:8101/rest'),
    PROTHEUS_REST_USER: z.string().optional(),
    PROTHEUS_REST_PASSWORD: z.string().optional(),
    PROTHEUS_TENANT_ID: z.string().nonempty().default('01,0101'),
    // the service name (mntapimo) comes before the PATH of the WSMETHOD
    PROTHEUS_LABOR_PATH: z
      .string()
      .nonempty()
      .default('mntapimo/api/custom/mnt/v1/apontamentos-mo'),
    // true = "finalizado" closes the whole O.S. (encerrarOS), not only the labor
    PROTHEUS_CLOSE_ORDER: z.enum(['true', 'false']).default('false'),
    // refusals of the WS before the entry goes to "error"
    SEND_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
    LABOR_NOTE: z.string().default('Apontado via bot WhatsApp'),
  })
  .refine(
    (env) =>
      env.PROTHEUS_ENABLED === 'false' ||
      (env.PROTHEUS_REST_USER && env.PROTHEUS_REST_PASSWORD),
    'PROTHEUS_ENABLED=true needs PROTHEUS_REST_USER and PROTHEUS_REST_PASSWORD',
  )
  .parse(process.env);

export const ENV = {
  NODE_ENV: envs.NODE_ENV,
  TZ: envs.TZ,
  BOT_SAVE_JOBS: envs.BOT_SAVE_JOBS === 'true',
  //
  MSSQL_HOST: envs.MSSQL_HOST,
  MSSQL_PORT: envs.MSSQL_PORT,
  MSSQL_USER: envs.MSSQL_USER,
  MSSQL_PASSWORD: envs.MSSQL_PASSWORD,
  //
  SYNC_API_URL: envs.SYNC_API_URL.replace(/\/+$/, ''),
  SYNC_API_KEY: envs.SYNC_API_KEY,
  SYNC_GROUP_NAME: envs.SYNC_GROUP_NAME,
  SYNC_BACKFILL_DAYS: envs.SYNC_BACKFILL_DAYS,
  //
  PROCESS_DRY_RUN: envs.PROCESS_DRY_RUN === 'true',
  PROCESS_FROM: envs.PROCESS_FROM ? new Date(envs.PROCESS_FROM) : null,
  SENDER_EMPLOYEES: parseSenderEmployees(envs.SENDER_EMPLOYEES),
  IGNORED_SENDERS: envs.IGNORED_SENDERS.split(',')
    .map(normalizePhone)
    .filter(Boolean),
  OS_SERVICE: envs.OS_SERVICE,
  LABOR_CODFUNC: envs.LABOR_CODFUNC,
  OS_WAIT_HOURS: envs.OS_WAIT_HOURS,
  //
  PLATE_READER_URL: envs.PLATE_READER_URL.replace(/\/+$/, ''),
  OPENAI_API_KEY: envs.OPENAI_API_KEY || null,
  OPENAI_MODEL: envs.OPENAI_MODEL,
  //
  PROTHEUS_ENABLED: envs.PROTHEUS_ENABLED === 'true',
  PROTHEUS_REST_URL: envs.PROTHEUS_REST_URL.replace(/\/+$/, ''),
  PROTHEUS_REST_USER: envs.PROTHEUS_REST_USER ?? '',
  PROTHEUS_REST_PASSWORD: envs.PROTHEUS_REST_PASSWORD ?? '',
  PROTHEUS_TENANT_ID: envs.PROTHEUS_TENANT_ID,
  PROTHEUS_LABOR_PATH: envs.PROTHEUS_LABOR_PATH.replace(/^\/+/, ''),
  PROTHEUS_CLOSE_ORDER: envs.PROTHEUS_CLOSE_ORDER === 'true',
  SEND_MAX_ATTEMPTS: envs.SEND_MAX_ATTEMPTS,
  LABOR_NOTE: envs.LABOR_NOTE,
};
