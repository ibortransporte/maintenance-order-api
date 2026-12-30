-- Phase 3: retry queue of the labor entries. Run once on INTEGRATION, BEFORE
-- deploying the code that uses it. Only adds columns; the current bot ignores them.

ALTER TABLE INTEGRATION.os_manutencao.labor_entry ADD
  attempts        INT            NOT NULL CONSTRAINT df_labor_entry_attempts DEFAULT 0, -- failed calls to the WS
  last_error      NVARCHAR(1000) NULL, -- kept after "sent", to know what had failed
  next_attempt_at DATETIME2      NULL; -- UTC; null = next run
