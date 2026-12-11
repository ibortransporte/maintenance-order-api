-- Phase 2: classify the messages, read the plate and build the labor entries.
-- Run once on INTEGRATION, after schema.sql. The schema-level GRANT already
-- covers the new table.

USE INTEGRATION;
GO

-- status of group_message from now on:
--   pending  → not processed yet
--   ignored  → not an event (chat, sender out of the list, no caption...)
--   waiting  → end event with plate, but the plate has no open O.S. yet (retried)
--   done     → processed (start registered, or labor entries created)
--   review   → needs a human: plate not read / not in the fleet / no O.S. in time
--   error    → unexpected failure (see error); set back to pending to retry
ALTER TABLE os_manutencao.group_message ADD
  event_type    NVARCHAR(16)  NULL, -- start | end
  plate_source  NVARCHAR(16)  NULL, -- caption | alpr | openai
  plate_read    NVARCHAR(16)  NULL, -- raw reading, before matching the fleet
  review_reason NVARCHAR(256) NULL;
GO

CREATE INDEX ix_group_message_plate_event
  ON os_manutencao.group_message (plate, event_type, sent_at);
GO

-- one row per O.S. to point: what the bot sends to the Protheus WS (phase 3)
CREATE TABLE os_manutencao.labor_entry (
  id               INT IDENTITY(1,1) PRIMARY KEY,
  end_message_id   NVARCHAR(64)  NOT NULL, -- the "liberado/finalizado" message
  start_message_id NVARCHAR(64)  NULL,     -- the "iniciado" message, when there was one
  plate            NVARCHAR(16)  NOT NULL,
  filial           NVARCHAR(8)   NOT NULL, -- TJ_FILIAL
  ordem            NVARCHAR(16)  NOT NULL, -- TJ_ORDEM
  codfunc          NVARCHAR(16)  NOT NULL, -- TL_CODIGO (employee)
  start_at         DATETIME2     NOT NULL, -- UTC
  end_at           DATETIME2     NOT NULL, -- UTC
  -- ready   → waiting for the WS (phase 3)
  -- skipped → the O.S. already had a labor entry of codfunc (pointed by hand)
  -- sent | error → phase 3
  status           NVARCHAR(16)  NOT NULL DEFAULT 'ready',
  created_at       DATETIME      NOT NULL DEFAULT GETDATE(),
  sent_at          DATETIME      NULL,
  response         NVARCHAR(MAX) NULL,
  CONSTRAINT uq_labor_entry_message_ordem UNIQUE (end_message_id, ordem)
);
GO

CREATE INDEX ix_labor_entry_status ON os_manutencao.labor_entry (status);
GO
