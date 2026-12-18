# Estado — os-manutencao-api (18/12/2026)

## Feito
- Bot em produção (serviço `maintenance-order-api`), fases 1, 2 e 3 rodando.
- **16/12 13:38 (BRT): `OS_MANUTENCAO_PROTHEUS_ENABLED=true` no servidor.** Primeiro job `send-labor` às 16:38 UTC, sem erro. Nenhum `ready` pendente na hora (só RMX1E85: 132305 `sent`, 132304 `skipped`).
- Endpoint `WS_APONTAMENTO_MO` validado: grava STL commitada, `TL_REPFIM = S`, `TL_XSTATUS = C` e SD3.
- DNS público (`1.1.1.1`/`8.8.8.8`) no container: o DNS interno não resolve `cdn.ibor.cloud` (fotos do Sync).
- Leituras da classificação com `NOLOCK` (commit `c4c7895`), por causa de locks longos na STJ010.
- 18/12 (commit `5c7f28d`, no ar): o remetente passa a ser identificado pelo telefone. Aceita qualquer pessoa do grupo menos `IGNORED_SENDERS` (Julio Supervisor JF). O funcionário é o de quem iniciou (`SENDER_EMPLOYEES`: Posto Remoto e Ian → 1002, Diego → 1003); quem iniciou ou quem finalizou sem cadastro → `review`. "Serviço finalizado" passa a contar como fim. Teste: `src/scripts/testar-fase2.ts` (dry run, não grava).

## Falta
- Acompanhar os primeiros envios (`labor_entry` `sent`/`error`) e conferir a STL.
- Deploy da mudança de 18/12. Depois, a SQY4A95 (O.S. 132763, Diego 16:25–16:44): voltar as 2 mensagens do Diego para `pending`, ou o Lucas lança à mão (um ou outro).
- SHC0G48 (O.S. 132771 e 132777): o bot lançou 1002 17:52–17:53 e 17:53–17:54; o certo é 1003 17:16–17:53. O Lucas corrige à mão (reprocessar duplicaria).
- Combinar com o Lucas a data em que ele para de lançar o 1002 nas PV0001 (em 16/12 às 10:55 ele ainda lançou a RIZ6E38 à mão). Lançamento manual feito depois do bot duplica.

## Pendências
- OpenAI (reserva da placa): `gpt-5-mini` foi desativado (404). Trocado por `gpt-5.4-mini` com `reasoning: none` (em stage, falta deploy): 7/7 placas reais certas; nano 1/7, gpt-4.1-mini 3/7, gpt-4o-mini 2/7. ~1.800 tokens por foto (~US$ 0,0014).
- "Jv" (553288699549) fica sem cadastro (vai para `review`): não deu para confirmar que é o João Vitor 03331.
- Legenda fora do padrão não vira evento: "Troca do oleo finalizada, possui vazamento..." (RIZ6E38, 16/12) foi `ignored` porque não começa com "finalizado". Decidir se aceita "finalizad" no meio da legenda.
- RIZ6E38: O.S. 132225 (PV0001) aberta sem mão de obra do 1002; o Lucas lançou só na 132226 e 132227. Perguntar se foi de propósito.
- Mensagens de 14/12 em `error` (timeout SQL, antes do NOLOCK): TKM6G64 (sem PV0001) e QSY0H85 (já lançada pelo Lucas). Não reprocessar.
- Denilson: igualar ao manual `TL_QUANTID` (0,01 → 0,02), `TL_QUANREC`, `TL_LOCAL`, `TL_HREXTRA` e o `\x00` no fim de `TL_OBSERVA`.
- Denilson: transações abertas na STJ010 (O.S. 132292 e 132295, ALMOX2, em 15/12) travando os lançamentos de O.S. Não tem relação com o bot.
- O `compose.yaml` do servidor não está versionado (o remoto `ibortransporte/infra-integration` retornou "Repository not found").

## Desligar
`OS_MANUTENCAO_PROTHEUS_ENABLED=false` no `~/infra-integration/.env` e `docker compose up -d maintenance-order-api`. Os pendentes ficam `ready`.
