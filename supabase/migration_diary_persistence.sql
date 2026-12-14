-- ============================================================================
-- PROYECTO DENSHIN — PERSISTENCIA HISTÓRICA DEL DIARIO DEL VIAJERO
-- ============================================================================
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query -> Run
-- Guarda cada mes consultado de HoYoLAB para siempre (aunque HoYoLAB solo
-- conserve los últimos 3 meses) y queda visible al instante en todos tus
-- dispositivos.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.account_diary_months (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE DEFAULT auth.uid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,

  year smallint NOT NULL CHECK (year >= 2020 AND year <= 2100),
  month smallint NOT NULL CHECK (month >= 1 AND month <= 12),

  day_primogems integer NOT NULL DEFAULT 0,
  day_mora integer NOT NULL DEFAULT 0,
  month_primogems integer NOT NULL DEFAULT 0,
  month_mora bigint NOT NULL DEFAULT 0,
  primogems_rate integer DEFAULT 0,
  mora_rate integer DEFAULT 0,

  group_by jsonb NOT NULL DEFAULT '[]'::jsonb,
  optional_months jsonb NOT NULL DEFAULT '[]'::jsonb,
  raw_data jsonb,

  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT account_diary_months_unique UNIQUE (account_id, year, month)
);

CREATE INDEX IF NOT EXISTS idx_account_diary_months_lookup
  ON public.account_diary_months (account_id, year DESC, month DESC);

DROP TRIGGER IF EXISTS trg_account_diary_months_updated_at ON public.account_diary_months;
CREATE TRIGGER trg_account_diary_months_updated_at
  BEFORE UPDATE ON public.account_diary_months
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.account_diary_months ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_diary_months FROM anon;

DROP POLICY IF EXISTS "diary_months_select_own" ON public.account_diary_months;
CREATE POLICY "diary_months_select_own"
  ON public.account_diary_months FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "diary_months_insert_own" ON public.account_diary_months;
CREATE POLICY "diary_months_insert_own"
  ON public.account_diary_months FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.accounts a
      WHERE a.id = account_id AND a.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "diary_months_update_own" ON public.account_diary_months;
CREATE POLICY "diary_months_update_own"
  ON public.account_diary_months FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.accounts a
      WHERE a.id = account_id AND a.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "diary_months_delete_own" ON public.account_diary_months;
CREATE POLICY "diary_months_delete_own"
  ON public.account_diary_months FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);
