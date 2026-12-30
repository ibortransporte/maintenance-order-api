# Estado — os-manutencao-api (23/12/2026)

## Feito
- Bot em produção (serviço `maintenance-order-api`), fases 1, 2 e 3 rodando.
- **16/12 13:38 (BRT): `OS_MANUTENCAO_PROTHEUS_ENABLED=true` no servidor.** Primeiro job `send-labor` às 16:38 UTC, sem erro. Nenhum `ready` pendente na hora (só RMX1E85: 132305 `sent`, 132304 `skipped`).
- Endpoint `WS_APONTAMENTO_MO` validado: grava STL commitada, `TL_REPFIM = S`, `TL_XSTATUS = C` e SD3.
- DNS público (`1.1.1.1`/`8.8.8.8`) no container: o DNS interno não resolve `cdn.ibor.cloud` (fotos do Sync).
- Leituras da classificação com `NOLOCK` (commit `c4c7895`), por causa de locks longos na STJ010.
- SQY4A95 reprocessada em 18/12: STL da O.S. 132763 com 1003, 16:25–16:44 (`labor_entry` 12 `sent`).
- 18/12 (commit `5c7f28d`, no ar): o remetente passa a ser identificado pelo telefone. Aceita qualquer pessoa do grupo menos `IGNORED_SENDERS` (Julio Supervisor JF). O funcionário é o de quem iniciou (`SENDER_EMPLOYEES`: Posto Remoto e Ian → 1002, Diego → 1003); quem iniciou ou quem finalizou sem cadastro → `review`. "Serviço finalizado" passa a contar como fim. Teste: `src/scripts/testar-fase2.ts` (dry run, não grava).

- 23/12 (no código, **sem commit, deploy nem migração**; substitui a linha de 1 minuto de 22/12): "Iniciado" manda só o início; "Finalizado" manda só o fim, com `encerrarOS` conforme `PROTHEUS_CLOSE_ORDER`. Sem linha de início na O.S., manda início e fim juntos. O Juninho quer que o "Finalizado" encerre a O.S. (Denilson, 23/12).
- Fila: falha volta em 5, 10, 20, 40 e depois 60 min. Recusa do WS vira `error` após `SEND_MAX_ATTEMPTS` (10); rede e 409 tentam sem limite. Tentativas e erro em `labor_entry` (`sql/003-send-queue.sql`); para ver: `sql/consulta-fila.sql`.
- Testes: `src/scripts/testar-inicio.ts` (regras) e `testar-homologacao.ts` (WS de homologação, grava lá).

## Falta
- WS novo testado na homologação em 23/12 às 14:45 (O.S. 132310 e 132306, funcionário 1002). Funciona: só início (linha aberta = fim igual ao início, `TL_REPFIM = N`) e só fim com `encerrarOS: false`. Pendente com o Denilson:
  - Uma linha lançada durante o serviço em outra O.S. faz o fim da primeira ser recusado por conflito.
  - Tratado no bot em 30/12: com um início aberto do funcionário em outra O.S., o resto dele espera na fila (`ready`, sem contar tentativa) e entra depois do fim da primeira. Se ninguém finalizar a primeira, o resto fica esperando. Testado na homologação (O.S. 132280 e 132281).
- **Regra (29/12): um início aberto por funcionário**, em qualquer O.S. O WS recusa o segundo (outra O.S. da placa ou outro caminhão). 1002 = Ian Fernandes, 1003 = Diego (ST1010, confirmado pelo Denilson e pelo Lucas); a escolha continua pelo telefone de quem iniciou. Cada funcionário fica em uma placa por vez (Evandro, 29/12), então o bot não trata dois caminhões ao mesmo tempo.
- **Decisão de 29/12 (Denilson, substitui a de 23/12): o "Finalizado" encerra a O.S.** `PROTHEUS_CLOSE_ORDER` tem padrão `true` no código desde 30/12 (Evandro); para desligar, voltar o padrão para `false` em `src/env.ts`, commit, push e subir o bot. Falta o Denilson confirmar que a alteração da API de 30/12 está em produção. O.S. encerrada não é reaberta: as peças vão em uma O.S. nova, vinculada à O.S. da corretiva (Evandro, 29/12). Confirmar o serviço dessa O.S. nova: se for PV0001 e estiver aberta, o próximo "Finalizado" da placa também a encerra.
- **Encerramento testado na homologação em 30/12 às 14:15 (funciona com o 1002):** fim + `encerrarOS: true` encerrou a O.S. 132141; só encerrar, com `apontamentos: [{ funcionario }]` e a mão de obra já concluída, encerrou a 132156 e a 132281. O bot manda só o encerramento quando o fim já está gravado e a O.S. continua aberta (sem deploy).
  - **1003 (Diego):** `T1_XFINAL` já está `S` em produção (30/12 à tarde); na homologação ainda `N`. Sem a permissão, o WS grava o fim da mão de obra e recusa só o encerramento (422, O.S. 132280): o bot tenta de novo só o encerramento, até 10 vezes (cerca de 6 h), e depois marca `error`.
  - Tempo: encerrar levou 14 s na 132281 e mais de 60 s na 132156 (o bot desistiu, mas a O.S. encerrou). Na próxima rodada o bot vê a O.S. encerrada e marca `sent`.
- **"Iniciado" sem "Finalizado" (Denilson, 30/12):** quem iniciou precisa mandar o "Finalizado"; Lucas e Juninho estão cientes. O bot não finaliza sozinho.
- **OpenAI sem crédito desde 24/12 (429 `credit_balance_exhausted`):** 2 fotos que o plate-reader não leu ficaram em `error`: RJF7E16 ("Iniciado", 24/12 10:44) e QUY5786 ("Finalizado", 28/12 17:55). Não reprocessar: a O.S. 133513 recebeu a mão de obra no "Finalizado" e a 133784 foi lançada à mão. Colocar crédito.
  - Sem leitura: placa na legenda ("Finalizado QUY5786") dispensa a foto. Depois de enviada: `src/scripts/definir-placa.ts <id> <placa>` (simula; `--gravar` devolve a mensagem para a fila com a placa). A gravação ainda não foi usada.
- Lucas: "Iniciado" sem "Finalizado" deixa a linha aberta: ver se isso impede o Lucas de fechar a O.S.
- Deploy, nesta ordem: aplicar `sql/003-send-queue.sql` e subir o bot. O WS novo precisa estar em produção.
- Acompanhar os primeiros envios (`labor_entry` `sent`/`error`) e conferir a STL.
- SHC0G48 (O.S. 132771 e 132777): o bot lançou 1002 17:52–17:53 e 17:53–17:54; o certo é 1003 17:16–17:53. O Lucas corrige à mão (reprocessar duplicaria).
- Combinar com o Lucas a data em que ele para de lançar o 1002 nas PV0001 (em 16/12 às 10:55 ele ainda lançou a RIZ6E38 à mão). Lançamento manual feito depois do bot duplica.

## Pendências
- OpenAI (reserva da placa): `gpt-5-mini` foi desativado (404). Trocado por `gpt-5.4-mini` com `reasoning: none` (commit `3c19e2e`, no ar desde 18/12 18:25): 7/7 placas reais certas; nano 1/7, gpt-4.1-mini 3/7, gpt-4o-mini 2/7. ~1.800 tokens por foto (~US$ 0,0014).
- "Jv" (553288699549) fica sem cadastro (vai para `review`): não deu para confirmar que é o João Vitor 03331.
- Legenda fora do padrão não vira evento: "Troca do oleo finalizada, possui vazamento..." (RIZ6E38, 16/12) foi `ignored` porque não começa com "finalizado". Decidir se aceita "finalizad" no meio da legenda.
- RIZ6E38: O.S. 132225 (PV0001) aberta sem mão de obra do 1002; o Lucas lançou só na 132226 e 132227. Perguntar se foi de propósito.
- Mensagens de 14/12 em `error` (timeout SQL, antes do NOLOCK): TKM6G64 (sem PV0001) e QSY0H85 (já lançada pelo Lucas). Não reprocessar.
- Denilson: igualar ao manual `TL_QUANTID` (0,01 → 0,02), `TL_QUANREC`, `TL_LOCAL`, `TL_HREXTRA` e o `\x00` no fim de `TL_OBSERVA`.
- Denilson: transações abertas na STJ010 (O.S. 132292 e 132295, ALMOX2, em 15/12) travando os lançamentos de O.S. Não tem relação com o bot.
- O `compose.yaml` do servidor não está versionado (o remoto `ibortransporte/infra-integration` retornou "Repository not found").

## Desligar
`OS_MANUTENCAO_PROTHEUS_ENABLED=false` no `~/infra-integration/.env` e `docker compose up -d maintenance-order-api`. Os pendentes ficam `ready`.
