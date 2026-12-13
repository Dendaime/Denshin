// ============================================================================
// SUPABASE EDGE FUNCTION: hoyolab-sync
// ============================================================================
// Conector minimalista desde cero (sin dependencias de terceros de HoYoLAB).
// 100% SOLO LECTURA y BAJO DEMANDA MANUAL al pulsar "Sincronizar HoYoLAB".
// Endpoint: https://bbs-api-os.hoyolab.com/game_record/genshin/api/character/list
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';
import { createHash } from 'node:crypto';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const HOYOLAB_OS_SALT = '6s25p5ox5y14umn1p61aqyyvbvvl3lrt';
const HOYOLAB_CHAR_LIST_URL =
  'https://bbs-api-os.hoyolab.com/game_record/genshin/api/character/list';
const TRAVELER_IDS = new Set([10000005, 10000007]);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}

function detectServer(uid: string): string | null {
  const first = uid.trim()[0];
  if (first === '6') return 'os_usa';
  if (first === '7') return 'os_euro';
  if (first === '8') return 'os_asia';
  if (first === '9') return 'os_cht';
  return null;
}

function generateDS(): string {
  const t = Math.floor(Date.now() / 1000);
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let r = '';
  for (let i = 0; i < 6; i++) {
    r += chars[Math.floor(Math.random() * chars.length)];
  }
  const hash = createHash('md5')
    .update(`salt=${HOYOLAB_OS_SALT}&t=${t}&r=${r}`)
    .digest('hex');
  return `${t},${r},${hash}`;
}

function normalizeElement(el: string | undefined): string {
  const allowed = new Set(['Pyro', 'Hydro', 'Anemo', 'Electro', 'Dendro', 'Cryo', 'Geo', 'None']);
  if (el && allowed.has(el)) return el;
  return 'Adaptive';
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResponse({ error: 'Falta el header Authorization.' }, 401);
    }

    const { account_id } = await req.json();
    if (!account_id) {
      return jsonResponse({ error: 'Falta account_id en el cuerpo de la petición.' }, 400);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

    // Cliente autenticado con el JWT del usuario: respeta 100% las políticas RLS
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } }
    });

    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData.user) {
      return jsonResponse({ error: 'Sesión inválida o expirada.' }, 401);
    }

    const { data: account, error: accErr } = await supabase
      .from('accounts')
      .select('id, user_id, uid, server')
      .eq('id', account_id)
      .single();

    if (accErr || !account) {
      return jsonResponse({ error: 'Cuenta no encontrada o sin permisos.' }, 404);
    }

    if (!account.uid) {
      return jsonResponse({ error: 'La cuenta no tiene UID configurado.' }, 400);
    }

    const server = account.server || detectServer(account.uid);
    if (!server) {
      return jsonResponse({ error: 'No se pudo detectar el servidor a partir del UID.' }, 400);
    }

    const { data: creds, error: credsErr } = await supabase
      .from('account_hoyolab_credentials')
      .select('ltuid_v2, ltoken_v2, cookie_token_v2')
      .eq('account_id', account_id)
      .single();

    if (credsErr || !creds) {
      return jsonResponse({ error: 'Esta cuenta no tiene cookies de HoYoLAB guardadas.' }, 400);
    }

    const cookieParts = [
      `ltuid_v2=${creds.ltuid_v2}`,
      `ltoken_v2=${creds.ltoken_v2}`
    ];
    if (creds.cookie_token_v2) {
      cookieParts.push(`cookie_token_v2=${creds.cookie_token_v2}`);
    }

    // Llamada única, de solo lectura, al Battle Chronicle oficial de HoYoLAB
    const hoyoRes = await fetch(HOYOLAB_CHAR_LIST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookieParts.join('; '),
        'DS': generateDS(),
        'x-rpc-app_version': '1.5.0',
        'x-rpc-client_type': '5',
        'x-rpc-language': 'es-es'
      },
      body: JSON.stringify({
        role_id: String(account.uid).trim(),
        server
      })
    });

    const hoyoJson = await hoyoRes.json();

    if (hoyoJson.retcode !== 0 || !hoyoJson.data?.list) {
      return jsonResponse(
        {
          error: `HoYoLAB respondió retcode ${hoyoJson.retcode}: ${hoyoJson.message || 'Error desconocido'}`
        },
        502
      );
    }

    const list = hoyoJson.data.list as Array<{
      id: number;
      name: string;
      element: string;
      rarity: number;
      icon: string;
      level: number;
      fetter: number;
      actived_constellation_num: number;
    }>;

    // 1. Upsert del catálogo de personajes
    const characterRows = list.map((ch) => ({
      hoyolab_avatar_id: ch.id,
      name: ch.name,
      element: normalizeElement(ch.element),
      rarity: ch.rarity >= 5 ? 5 : 4,
      is_traveler: TRAVELER_IDS.has(ch.id),
      icon_url: ch.icon || null
    }));

    const { data: upsertedChars, error: charUpsertErr } = await supabase
      .from('characters')
      .upsert(characterRows, { onConflict: 'hoyolab_avatar_id' })
      .select('id, hoyolab_avatar_id');

    if (charUpsertErr) {
      return jsonResponse({ error: `Error actualizando catálogo: ${charUpsertErr.message}` }, 500);
    }

    const charIdByAvatar = new Map<number, string>(
      (upsertedChars || []).map((c) => [c.hoyolab_avatar_id, c.id])
    );

    // 2. Upsert de constelaciones y niveles en account_characters
    const rosterRows = list
      .map((ch) => {
        const character_id = charIdByAvatar.get(ch.id);
        if (!character_id) return null;
        return {
          user_id: account.user_id,
          account_id: account.id,
          character_id,
          owned: true,
          constellation: Math.max(0, Math.min(6, ch.actived_constellation_num ?? 0)),
          level: ch.level ?? null,
          friendship: ch.fetter >= 1 && ch.fetter <= 10 ? ch.fetter : null,
          source: 'hoyolab'
        };
      })
      .filter(Boolean);

    const { error: rosterErr } = await supabase
      .from('account_characters')
      .upsert(rosterRows, { onConflict: 'account_id,character_id' });

    if (rosterErr) {
      return jsonResponse({ error: `Error actualizando roster: ${rosterErr.message}` }, 500);
    }

    // 3. Registrar fecha de última sincronización manual
    await supabase
      .from('accounts')
      .update({
        server,
        last_hoyolab_sync_at: new Date().toISOString()
      })
      .eq('id', account.id);

    return jsonResponse({
      ok: true,
      synced_count: rosterRows.length,
      server
    });
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : 'Error interno inesperado' },
      500
    );
  }
});
