-- Somente leitura: apontamentos com falha de envio, com o erro e o número de tentativas.
-- "na fila" = o bot tenta de novo sozinho; "parado" = esgotou as tentativas, alguém precisa olhar.
SELECT
  CASE le.status WHEN 'ready' THEN 'na fila' WHEN 'error' THEN 'parado' ELSE le.status END AS situacao,
  le.plate AS placa,
  le.ordem AS os,
  le.codfunc AS funcionario,
  CASE WHEN gm.event_type = 'start' THEN 'inicio' ELSE 'fim' END AS evento,
  le.attempts AS tentativas,
  COALESCE(le.last_error, LEFT(le.response, 300)) AS erro,
  DATEADD(HOUR, -3, le.next_attempt_at) AS proxima_tentativa,
  DATEADD(HOUR, -3, gm.sent_at) AS foto_em
FROM INTEGRATION.os_manutencao.labor_entry le WITH (NOLOCK)
LEFT JOIN INTEGRATION.os_manutencao.group_message gm WITH (NOLOCK)
  ON gm.sync_message_id = le.end_message_id
WHERE le.status = 'error' OR (le.status = 'ready' AND le.attempts > 0)
ORDER BY le.id DESC;
