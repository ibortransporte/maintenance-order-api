-- Painel "Fila de O.S." no BI (somente leitura, SQL Server). Uma consulta por item.
-- Precisa do sql/003-send-queue.sql aplicado (attempts, last_error, next_attempt_at).

-- [1] indicador: Na fila (o bot tenta de novo sozinho)
SELECT COUNT(*) AS valor
FROM INTEGRATION.os_manutencao.labor_entry le WITH (NOLOCK)
WHERE le.status = 'ready' AND le.attempts > 0;

-- [2] indicador: Parados (alguém precisa olhar; últimos 30 dias)
SELECT
  (SELECT COUNT(*) FROM INTEGRATION.os_manutencao.labor_entry le WITH (NOLOCK)
   WHERE le.status = 'error' AND le.created_at >= DATEADD(DAY, -30, GETDATE()))
  + (SELECT COUNT(*) FROM INTEGRATION.os_manutencao.group_message gm WITH (NOLOCK)
     WHERE gm.status IN ('review', 'error') AND gm.sent_at >= DATEADD(DAY, -30, SYSUTCDATETIME())) AS valor;

-- [3] tabela: Fila e erros (parados primeiro; últimos 30 dias)
SELECT
  f.situacao AS [Situação], f.placa AS [Placa], f.os AS [O.S.], f.evento AS [Evento],
  f.tentativas AS [Tentativas], f.erro AS [Erro],
  FORMAT(DATEADD(HOUR, -3, f.foto_em), 'dd/MM/yyyy HH:mm') AS [Foto em],
  FORMAT(DATEADD(HOUR, -3, f.proxima), 'dd/MM/yyyy HH:mm') AS [Próxima tentativa]
FROM (
  SELECT
    CASE le.status WHEN 'error' THEN 'Parado' ELSE 'Na fila' END AS situacao,
    le.plate AS placa, le.ordem AS os,
    CASE WHEN gm.event_type = 'start' THEN 'Início' ELSE 'Fim' END AS evento,
    le.attempts AS tentativas,
    CASE
      WHEN le.response LIKE '%O.S. not open anymore%' THEN 'A O.S. já estava fechada'
      WHEN le.response LIKE '%O.S. not found%' THEN 'O.S. não encontrada no Protheus'
      WHEN le.response LIKE '%no free minute%' THEN 'Funcionário sem horário livre perto do serviço'
      WHEN le.last_error LIKE 'WS call failed%' THEN 'Sem resposta do Protheus'
      WHEN le.last_error LIKE '%O.S. is still open%' THEN 'Mão de obra lançada, mas a O.S. não encerrou'
      ELSE COALESCE(le.last_error, 'Sem detalhe')
    END AS erro,
    gm.sent_at AS foto_em, le.next_attempt_at AS proxima
  FROM INTEGRATION.os_manutencao.labor_entry le WITH (NOLOCK)
  LEFT JOIN INTEGRATION.os_manutencao.group_message gm WITH (NOLOCK)
    ON gm.sync_message_id = le.end_message_id
  WHERE (le.status = 'error' AND le.created_at >= DATEADD(DAY, -30, GETDATE()))
     OR (le.status = 'ready' AND le.attempts > 0)
  UNION ALL
  -- fotos que não viraram apontamento (placa não lida, sem O.S., remetente sem cadastro)
  SELECT
    CASE gm.status WHEN 'waiting' THEN 'Aguardando O.S.' ELSE 'Parado' END,
    gm.plate, NULL,
    CASE gm.event_type WHEN 'start' THEN 'Início' WHEN 'end' THEN 'Fim' ELSE '-' END,
    NULL,
    CASE
      WHEN gm.review_reason LIKE 'no open % yet' THEN 'Placa ainda sem O.S. de manutenção aberta'
      WHEN gm.review_reason LIKE 'no open % after %' THEN 'Placa sem O.S. de manutenção aberta no prazo'
      WHEN gm.review_reason LIKE 'plate not found%' THEN REPLACE(REPLACE(gm.review_reason, 'plate not found in the fleet (read:', 'Placa não identificada (leitura:'), ': -)', ': nenhuma)')
      WHEN gm.review_reason LIKE 'sender without employee%' THEN REPLACE(gm.review_reason, 'sender without employee', 'Quem mandou a foto não está cadastrado')
      ELSE COALESCE(gm.review_reason, 'Falha interna do bot ao ler a mensagem')
    END,
    gm.sent_at, NULL
  FROM INTEGRATION.os_manutencao.group_message gm WITH (NOLOCK)
  WHERE gm.status IN ('review', 'error', 'waiting')
    AND gm.sent_at >= DATEADD(DAY, -30, SYSUTCDATETIME())
) f
ORDER BY CASE f.situacao WHEN 'Parado' THEN 0 WHEN 'Na fila' THEN 1 ELSE 2 END, f.foto_em DESC;

-- [4] tabela: Em andamento (início lançado, sem "Finalizado", O.S. ainda aberta)
SELECT
  le.plate AS [Placa], le.ordem AS [O.S.], le.codfunc AS [Funcionário],
  FORMAT(DATEADD(HOUR, -3, le.start_at), 'dd/MM/yyyy HH:mm') AS [Início],
  CAST(DATEDIFF(MINUTE, le.start_at, SYSUTCDATETIME()) / 60.0 AS DECIMAL(10, 1)) AS [Horas]
FROM INTEGRATION.os_manutencao.labor_entry le WITH (NOLOCK)
JOIN INTEGRATION.os_manutencao.group_message gm WITH (NOLOCK)
  ON gm.sync_message_id = le.end_message_id AND gm.event_type = 'start'
WHERE le.status = 'sent'
  AND NOT EXISTS (
    SELECT 1 FROM INTEGRATION.os_manutencao.labor_entry fim WITH (NOLOCK)
    WHERE fim.start_message_id = le.end_message_id AND fim.ordem = le.ordem
      AND fim.status IN ('sent', 'skipped')
  )
  AND EXISTS (
    SELECT 1 FROM PROTHEUS.dbo.STJ010 J WITH (NOLOCK)
    WHERE J.D_E_L_E_T_ = ' ' AND J.TJ_SITUACA = 'L' AND J.TJ_TERMINO <> 'S'
      AND RTRIM(J.TJ_FILIAL) COLLATE DATABASE_DEFAULT = le.filial COLLATE DATABASE_DEFAULT
      AND RTRIM(J.TJ_ORDEM) COLLATE DATABASE_DEFAULT = le.ordem COLLATE DATABASE_DEFAULT
  )
ORDER BY le.start_at;
