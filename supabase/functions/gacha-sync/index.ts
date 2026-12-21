// ============================================================================
// SUPABASE EDGE FUNCTION: gacha-sync
// ============================================================================
// Importador 100% SOLO LECTURA y BAJO DEMANDA MANUAL del historial de deseos
// usando la URL temporal con authkey (válida 24 h) del caché web local.
// Procesa 1 cuenta por vez, con pausas de 350 ms entre páginas para respetar
// los límites de la API oficial getGachaLog.
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const BANNERS = [
  { gachaType: '301', group: 'character', label: 'Promocional' },
  { gachaType: '302', group: 'weapon', label: 'Armas' },
  { gachaType: '200', group: 'standard', label: 'Permanente' },
  { gachaType: '500', group: 'chronicled', label: 'Recopilatorio' }
] as const;

// Personajes 5★ del banner permanente (ES y EN) para detectar Asegurado tras perder 50/50
const STANDARD_5STAR_NAMES = new Set([
  'diluc',
  'jean',
  'mona',
  'qiqi',
  'keqing',
  'keching',
  'tighnari',
  'dehya',
  'yumemizuki mizuki',
  'yumemizuki'
]);

const PAGE_DELAY_MS = 350;
const MAX_PAGES_PER_BANNER = 100; // Hasta 2000 tiradas por banner

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeItemType(raw: string | undefined): 'Character' | 'Weapon' {
  const s = String(raw || '').toLowerCase();
  if (s.includes('char') || s.includes('personaje') || s.includes('角色')) {
    return 'Character';
  }
  return 'Weapon';
}

function extractAuthParams(rawUrl: string) {
  const cleaned = rawUrl.trim().replace(/^["']|["']$/g, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error('La URL pegada no tiene un formato válido.');
  }

  const authkey = parsed.searchParams.get('authkey');
  if (!authkey) {
    throw new Error('La URL no contiene el parámetro authkey. Asegurate de abrir el historial de deseos antes de copiarla.');
  }

  const gameBiz = parsed.searchParams.get('game_biz') || 'hk4e_global';
  const authkeyVer = parsed.searchParams.get('authkey_ver') || '1';
  const signType = parsed.searchParams.get('sign_type') || '2';
  const region = parsed.searchParams.get('region') || '';

  const endpoint =
    gameBiz === 'hk4e_cn'
      ? 'https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog'
      : 'https://public-operation-hk4e-sg.hoyoverse.com/gacha_info/api/getGachaLog';

  return { endpoint, authkey, authkeyVer, signType, gameBiz, region };
}

interface RawGachaItem {
  id: string;
  uid: string;
  gacha_type: string;
  item_id: string;
  count: string;
  time: string;
  name: string;
  lang: string;
  item_type: string;
  rank_type: string;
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

    const { account_id, gacha_url, full_sync = false } = await req.json();
    if (!account_id || !gacha_url) {
      return jsonResponse({ error: 'Faltan account_id o gacha_url.' }, 400);
    }

    const authParams = extractAuthParams(gacha_url);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } }
    });

    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData.user) {
      return jsonResponse({ error: 'Sesión inválida o expirada.' }, 401);
    }

    const { data: account, error: accErr } = await supabase
      .from('accounts')
      .select('id, user_id, uid')
      .eq('id', account_id)
      .single();

    if (accErr || !account) {
      return jsonResponse({ error: 'Cuenta no encontrada o sin permisos.' }, 404);
    }

    // Obtener último wish_id real (excluyendo respaldos xlsx_%) y última fecha xlsx_% por banner
    const latestWishIdByGroup = new Map<string, string>();
    const latestXlsxTimeByGroup = new Map<string, number>();
    if (!full_sync) {
      for (const b of BANNERS) {
        const { data: lastRealRow } = await supabase
          .from('wish_history')
          .select('wish_id')
          .eq('account_id', account.id)
          .eq('banner_group', b.group)
          .not('wish_id', 'like', 'xlsx_%')
          .order('wished_at', { ascending: false })
          .order('wish_id', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (lastRealRow?.wish_id) {
          latestWishIdByGroup.set(b.group, lastRealRow.wish_id);
        }

        const { data: lastXlsxRow } = await supabase
          .from('wish_history')
          .select('wished_at')
          .eq('account_id', account.id)
          .eq('banner_group', b.group)
          .like('wish_id', 'xlsx_%')
          .order('wished_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (lastXlsxRow?.wished_at) {
          const ms = Date.parse(String(lastXlsxRow.wished_at));
          if (Number.isFinite(ms)) {
            latestXlsxTimeByGroup.set(b.group, ms);
          }
        }
      }
    }

    let detectedUid: string | null = null;
    let totalNewWishes = 0;

    for (const banner of BANNERS) {
      const stopAtWishId = latestWishIdByGroup.get(banner.group) || null;
      const stopAtXlsxMs = latestXlsxTimeByGroup.get(banner.group) || null;
      let endId = '0';
      const collected: Array<{
        user_id: string;
        account_id: string;
        wish_id: string;
        gacha_type: string;
        banner_group: string;
        item_name: string;
        item_type: 'Character' | 'Weapon';
        rarity: number;
        wished_at: string;
      }> = [];

      for (let page = 1; page <= MAX_PAGES_PER_BANNER; page++) {
        const qs = new URLSearchParams({
          authkey_ver: authParams.authkeyVer,
          sign_type: authParams.signType,
          game_biz: authParams.gameBiz,
          lang: 'es-es',
          authkey: authParams.authkey,
          gacha_type: banner.gachaType,
          size: '20',
          end_id: endId
        });
        if (authParams.region) qs.set('region', authParams.region);

        const res = await fetch(`${authParams.endpoint}?${qs.toString()}`);
        const json = await res.json();

        if (json.retcode !== 0) {
          if (json.retcode === -101) {
            return jsonResponse(
              { error: 'La URL authkey expiró (dura 24 h). Abrí el historial de deseos en el juego y generá una nueva.' },
              400
            );
          }
          if (json.retcode === -110) {
            await sleep(1200);
            page--;
            continue;
          }
          return jsonResponse(
            { error: `HoYoverse respondió retcode ${json.retcode}: ${json.message || 'Error al consultar historial'}` },
            502
          );
        }

        const list: RawGachaItem[] = json.data?.list || [];
        if (list.length === 0) break;

        let reachedKnown = false;
        for (const item of list) {
          if (!detectedUid && item.uid) detectedUid = String(item.uid);

          // Verificar que la URL pertenezca al mismo UID que la cuenta configurada
          if (account.uid && item.uid && String(item.uid) !== String(account.uid).trim()) {
            return jsonResponse(
              {
                error: `El historial pertenece al UID ${item.uid}, pero esta cuenta tiene el UID ${account.uid}.`
              },
              400
            );
          }

          const wishedAtIso = item.time.includes('T') ? item.time : `${item.time.replace(' ', 'T')}Z`;
          const wishedAtMs = Date.parse(wishedAtIso);

          if (stopAtWishId && item.id === stopAtWishId) {
            reachedKnown = true;
            break;
          }
          if (!stopAtWishId && stopAtXlsxMs && Number.isFinite(wishedAtMs) && wishedAtMs <= stopAtXlsxMs) {
            reachedKnown = true;
            break;
          }

          const gType = ['100', '200', '301', '302', '400', '500'].includes(item.gacha_type)
            ? item.gacha_type
            : banner.gachaType;

          collected.push({
            user_id: account.user_id,
            account_id: account.id,
            wish_id: String(item.id),
            gacha_type: gType,
            banner_group: banner.group,
            item_name: item.name,
            item_type: normalizeItemType(item.item_type),
            rarity: Number(item.rank_type) || 3,
            wished_at: wishedAtIso
          });
        }

        if (reachedKnown || list.length < 20) break;
        endId = list[list.length - 1].id;
        await sleep(PAGE_DELAY_MS);
      }

      if (collected.length > 0) {
        // Insertar en lotes de 200 filas
        for (let i = 0; i < collected.length; i += 200) {
          const chunk = collected.slice(i, i + 200);
          const { error: upsertErr } = await supabase
            .from('wish_history')
            .upsert(chunk, { onConflict: 'account_id,wish_id' });
          if (upsertErr) {
            return jsonResponse({ error: `Error guardando historial: ${upsertErr.message}` }, 500);
          }
        }
        totalNewWishes += collected.length;
      }

      await sleep(PAGE_DELAY_MS);
    }

    // Recalcular pity, último 5★ y estado de Asegurado desde wish_history
    const accountUpdate: Record<string, unknown> = {
      last_gacha_sync_at: new Date().toISOString()
    };
    if (!account.uid && detectedUid) {
      accountUpdate.uid = detectedUid;
    }

    const summary: Record<string, { pity: number | null; last5Star: string | null }> = {};

    for (const banner of BANNERS) {
      const { data: recentRows } = await supabase
        .from('wish_history')
        .select('wish_id, item_name, rarity')
        .eq('account_id', account.id)
        .eq('banner_group', banner.group)
        .order('wished_at', { ascending: false })
        .order('wish_id', { ascending: false })
        .limit(100);

      if (!recentRows || recentRows.length === 0) continue;

      const idx5 = recentRows.findIndex((r) => r.rarity === 5);
      const pity = idx5 === -1 ? recentRows.length : idx5;
      const last5 = idx5 === -1 ? null : recentRows[idx5].item_name;

      summary[banner.group] = { pity, last5Star: last5 };

      if (banner.group === 'character') {
        accountUpdate.char_pity = Math.min(90, pity);
        if (last5) {
          accountUpdate.char_last_5star = last5;
          accountUpdate.char_guaranteed = STANDARD_5STAR_NAMES.has(last5.trim().toLowerCase());
        }
      } else if (banner.group === 'weapon') {
        accountUpdate.weapon_pity = Math.min(80, pity);
        if (last5) accountUpdate.weapon_last_5star = last5;
      } else if (banner.group === 'standard') {
        accountUpdate.standard_pity = Math.min(90, pity);
        if (last5) accountUpdate.standard_last_5star = last5;
      } else if (banner.group === 'chronicled') {
        accountUpdate.chronicled_pity = Math.min(90, pity);
        if (last5) accountUpdate.chronicled_last_5star = last5;
      }
    }

    const { error: updErr } = await supabase
      .from('accounts')
      .update(accountUpdate)
      .eq('id', account.id);

    if (updErr) {
      return jsonResponse({ error: `Error actualizando pity: ${updErr.message}` }, 500);
    }

    return jsonResponse({
      ok: true,
      new_wishes: totalNewWishes,
      summary
    });
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : 'Error interno inesperado' },
      500
    );
  }
});
