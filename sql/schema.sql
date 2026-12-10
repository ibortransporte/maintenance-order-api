-- Schema of the bot inside the INTEGRATION database.

CREATE SCHEMA os_manutencao;
GO

-- one row per execution of a loop executor (written by saveSyncJobs)
CREATE TABLE INTEGRATION.os_manutencao.sync_job (
  id          INT IDENTITY(1,1) PRIMARY KEY,
  type        NVARCHAR(64)  NOT NULL,
  error       NVARCHAR(MAX) NULL,
  started_at  DATETIME      NOT NULL,
  ended_at    DATETIME      NOT NULL,
  duration_ms FLOAT         NOT NULL
);

-- messages of the WhatsApp group (Sync), one row per message.
-- Columns below "processing" are filled by the next phases, never by the sync.
CREATE TABLE INTEGRATION.os_manutencao.group_message (
  sync_message_id NVARCHAR(64)  NOT NULL PRIMARY KEY, -- Sync id (uuid)
  conversation_id NVARCHAR(64)  NOT NULL,
  wamid           NVARCHAR(128) NULL,                 -- WhatsApp id (external_id)
  content_type    NVARCHAR(32)  NOT NULL,             -- text, image, ...
  text            NVARCHAR(MAX) NULL,
  sender_name     NVARCHAR(256) NULL,
  sender_phone    NVARCHAR(32)  NULL,
  file_id         NVARCHAR(64)  NULL,                 -- Sync file_id (URL via /files/{id}/signed-url)
  mime_type       NVARCHAR(128) NULL,
  is_deleted      BIT           NOT NULL DEFAULT 0,
  sent_at         DATETIME2     NOT NULL,             -- UTC, as Sync returns it
  synced_at       DATETIME      NOT NULL DEFAULT GETDATE(),
  -- processing
  plate           NVARCHAR(16)  NULL,
  status          NVARCHAR(32)  NOT NULL DEFAULT 'pending', -- pending | ignored | done | error
  processed_at    DATETIME      NULL,
  error           NVARCHAR(MAX) NULL
);

CREATE INDEX ix_group_message_conversation_sent
  ON INTEGRATION.os_manutencao.group_message (conversation_id, sent_at);

CREATE INDEX ix_group_message_status
  ON INTEGRATION.os_manutencao.group_message (status);
