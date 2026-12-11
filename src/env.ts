import { z } from 'zod';
import * as dotenv from 'dotenv';

dotenv.config();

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
    EVENT_SENDERS: z.string().default('Posto Remoto,Ian Fernandes'),
    OS_SERVICE: z.string().nonempty().default('PV0001'),
    LABOR_CODFUNC: z.string().nonempty().default('1002'),
    OS_WAIT_HOURS: z.coerce.number().positive().default(24),
    //
    PLATE_READER_URL: z.url().default('http://plate-reader:8000'),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_MODEL: z.string().nonempty().default('gpt-5-mini'),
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
  EVENT_SENDERS: envs.EVENT_SENDERS.split(',')
    .map((name) => name.trim())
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
  LABOR_NOTE: envs.LABOR_NOTE,
};
