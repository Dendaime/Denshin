-- ============================================================================
-- PROYECTO DENSHIN — AGREGAR CRISTALES GÉNESIS A CUENTAS
-- ============================================================================
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query -> Run
-- ============================================================================

ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS genesis_crystals integer NOT NULL DEFAULT 0
  CHECK (genesis_crystals >= 0);
