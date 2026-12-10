import { z } from 'zod';
import { ENV } from '../../env';
import { FluxuError } from '../../utils/error';
import { httpJson, httpRequest } from '../../utils/http';
import { getSyncFileUrl } from '../../utils/syncClient';
import { FleetMatch, matchFleet } from './classify';

// ----------------------------------------------------------------------

// Order agreed on 09/12/2026: fast-alpr (local, free) → OpenAI (fallback) →
// review. A reading only counts when it matches the fleet (ST9).

export type PlateResult = {
  match: FleetMatch | null;
  source: 'alpr' | 'openai' | null;
  /** best raw reading, kept for review even when it does not match */
  read: string | null;
};

const PlateReaderSchema = z.object({
  plates: z.array(
    z.object({ text: z.string(), min_conf: z.number(), det_conf: z.number() }),
  ),
});

const OPENAI_PROMPT =
  'Leia a placa veicular brasileira (Mercosul AAA9A99 ou modelo antigo AAA9999) do veiculo fotografado. ' +
  'Ignore textos em telas, documentos ou adesivos. Responda a placa sem hifen, em maiusculas. ' +
  'Se nao houver placa de veiculo ou ela nao estiver legivel, use placa null.';

const OpenAiSchema = z.object({
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    }),
  ),
});

// ----------------------------------------------------------------------

export const readPlate = async (
  fileId: string,
  fleet: Set<string>,
): Promise<PlateResult> => {
  const image = await downloadImage(fileId);

  // 1) fast-alpr: any detected plate that matches the fleet
  const alprReadings = await readWithAlpr(image);
  for (const text of alprReadings) {
    const match = matchFleet(text, fleet);
    if (match) return { match, source: 'alpr', read: text };
  }

  // 2) OpenAI, only when fast-alpr did not give a fleet plate
  if (ENV.OPENAI_API_KEY) {
    const text = await readWithOpenAi(image);
    const match = matchFleet(text, fleet);
    if (match) return { match, source: 'openai', read: text };
    return { match: null, source: null, read: alprReadings[0] ?? text };
  }

  return { match: null, source: null, read: alprReadings[0] ?? null };
};

// ----------------------------------------------------------------------

const downloadImage = async (fileId: string): Promise<Buffer> => {
  const { url } = await getSyncFileUrl(fileId);
  const res = await httpRequest({ url, timeoutMs: 60_000 });
  return Buffer.from(await res.arrayBuffer());
};

const readWithAlpr = async (image: Buffer): Promise<string[]> => {
  try {
    const body = PlateReaderSchema.parse(
      await httpJson({
        url: `${ENV.PLATE_READER_URL}/read`,
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array(image),
        timeoutMs: 60_000,
        retries: 1,
      }),
    );
    return body.plates.map((plate) => plate.text);
  } catch (error) {
    // plate-reader down must not stop the flow: OpenAI is the fallback
    console.warn(
      '[Fluxu] (readWithAlpr) plate-reader failed, falling back:',
      error,
    );
    return [];
  }
};

const readWithOpenAi = async (image: Buffer): Promise<string | null> => {
  const body = OpenAiSchema.parse(
    await httpJson({
      url: 'https://api.openai.com/v1/responses',
      method: 'POST',
      headers: { authorization: `Bearer ${ENV.OPENAI_API_KEY}` },
      body: {
        model: ENV.OPENAI_MODEL,
        reasoning: { effort: 'minimal' },
        max_output_tokens: 300,
        store: false,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: OPENAI_PROMPT },
              {
                type: 'input_image',
                image_url: `data:image/jpeg;base64,${image.toString('base64')}`,
                detail: 'high',
              },
            ],
          },
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'placa',
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['placa'],
              properties: { placa: { type: ['string', 'null'] } },
            },
          },
        },
      },
      timeoutMs: 60_000,
      retries: 1,
    }),
  );

  const text = body.output.find((item) => item.type === 'message')?.content?.[0]
    ?.text;
  if (!text) {
    throw new FluxuError({
      status: 500,
      message: '(readWithOpenAi) Empty answer.',
    });
  }
  const placa = z
    .object({ placa: z.string().nullable() })
    .parse(JSON.parse(text)).placa;
  // the model sometimes answers the string "NULL"
  return placa && placa.toUpperCase() !== 'NULL' ? placa : null;
};
