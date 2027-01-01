// ============================================================================
// SUPABASE EDGE FUNCTION: hoyolab-sync
// ============================================================================
// Conector minimalista desde cero (sin dependencias de terceros de HoYoLAB).
// 100% SOLO LECTURA y BAJO DEMANDA MANUAL.
// Modos soportados:
//   - "roster" (default): character/list (personajes y constelaciones)
//   - "dashboard": dailyNote (resina, encargos, tetera) + index (estadísticas)
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';
import { createHash } from 'node:crypto';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const HOYOLAB_OS_SALT = '6s25p5ox5y14umn1p61aqyyvbvvl3lrt';
const BASE_URL = 'https://bbs-api-os.hoyolab.com/game_record/genshin/api';
const HOYOLAB_DIARY_URL =
  'https://sg-hk4e-api.hoyolab.com/event/ysledgeros/month_info';
const HOYOWIKI_LIST_URL =
  'https://sg-wiki-api.hoyolab.com/hoyowiki/genshin/wapi/get_entry_page_list';
const HOYOWIKI_SEARCH_URL =
  'https://sg-wiki-api.hoyolab.com/hoyowiki/genshin/wapi/search';
const HOYOWIKI_ENTRY_URL =
  'https://sg-wiki-api.hoyolab.com/hoyowiki/genshin/wapi/entry_page';
const HOYOWIKI_MENUS_URL =
  'https://sg-wiki-api.hoyolab.com/hoyowiki/genshin/wapi/get_menus';
const LUNARIS_API_BASE = 'https://api.lunaris.moe/data';
const HOYOLAB_COLLECTION_URL =
  'https://bbs-api-os.hoyolab.com/community/post/wapi/getCollectionPostList';
const HOYOLAB_SEARCH_URL =
  'https://bbs-api-os.hoyolab.com/community/painter/wapi/search';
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

function buildHoyoHeaders(cookieHeader: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Cookie': cookieHeader,
    'DS': generateDS(),
    'x-rpc-app_version': '1.5.0',
    'x-rpc-client_type': '5',
    'x-rpc-language': 'es-es'
  };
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

    const {
      account_id,
      mode = 'roster',
      avatar_id,
      avatar_ids,
      month = 0,
      collection_id,
      keyword,
      menu_id,
      entry_page_id,
      category,
      item_id,
      version,
      characters,
      sort = 'dps',
      limit = 24,
      skip = 0,
      sim_id,
      slug
    } = await req.json();

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } }
    });

    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData.user) {
      return jsonResponse({ error: 'Sesión inválida o expirada.' }, 401);
    }

    // ------------------------------------------------------------------------
    // MODO GCSIM_SEARCH: Base de datos oficial de equipos gcsim (db.kqm.gg)
    // ------------------------------------------------------------------------
    if (mode === 'gcsim_search') {
      const charList: string[] = Array.isArray(characters)
        ? characters.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
        : String(keyword || '')
            .split(',')
            .map((c) => c.trim().toLowerCase().replace(/\s+/g, ''))
            .filter(Boolean);

      const queryObj: Record<string, unknown> = {};
      if (charList.length === 1) {
        queryObj['summary.char_names'] = charList[0];
      } else if (charList.length > 1) {
        queryObj['$and'] = charList.map((c) => ({ 'summary.char_names': c }));
      }

      const sortObj =
        sort === 'recent'
          ? { create_date: -1 }
          : { 'summary.mean_dps_per_target': -1 };

      const qPayload = {
        query: queryObj,
        sort: sortObj,
        limit: Math.min(50, Math.max(1, Number(limit) || 24)),
        skip: Math.max(0, Number(skip) || 0)
      };

      const url = `https://db.kqm.gg/api/db?q=${encodeURIComponent(JSON.stringify(qPayload))}`;
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' }
      });

      if (!res.ok) {
        return jsonResponse({
          ok: false,
          error: `db.kqm.gg respondió HTTP ${res.status}.`
        });
      }

      const json = await res.json();
      const rawList = Array.isArray(json?.data) ? json.data : [];
      const teams = rawList.map((item: Record<string, unknown>) => {
        const s = (item.summary || {}) as Record<string, unknown>;
        const dur = (s.sim_duration || {}) as Record<string, unknown>;
        return {
          id: String(item._id || ''),
          description: String(item.description || ''),
          submitter: String(item.submitter || ''),
          create_date: item.create_date || null,
          char_names: Array.isArray(s.char_names) ? s.char_names : [],
          mean_dps_per_target: Number(s.mean_dps_per_target || 0),
          target_count: Number(s.target_count || 1),
          duration_mean: Number(dur.mean || 0),
          team: Array.isArray(s.team) ? s.team : [],
          config: String(item.config || '')
        };
      });

      return jsonResponse({ ok: true, mode: 'gcsim_search', teams });
    }

    // ------------------------------------------------------------------------
    // MODO GCSIM_DETAIL: Resultado completo de una simulación en db.kqm.gg
    // ------------------------------------------------------------------------
    if (mode === 'gcsim_detail') {
      const id = String(sim_id || '').trim();
      if (!id) {
        return jsonResponse({ ok: false, error: 'Falta sim_id.' });
      }
      const res = await fetch(`https://db.kqm.gg/api/share/db/${encodeURIComponent(id)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) {
        return jsonResponse({ ok: false, error: `db.kqm.gg devolvió HTTP ${res.status} para ${id}.` });
      }
      const data = await res.json();
      const stats = data?.statistics || {};
      return jsonResponse({
        ok: true,
        mode: 'gcsim_detail',
        detail: {
          id,
          sim_version: data?.sim_version || '',
          config_file: data?.config_file || '',
          character_details: Array.isArray(data?.character_details) ? data.character_details : [],
          statistics: {
            iterations: stats.iterations || 0,
            duration: stats.duration || null,
            dps: stats.dps || null,
            character_dps: Array.isArray(stats.character_dps) ? stats.character_dps : [],
            element_dps: stats.element_dps || {},
            field_time: Array.isArray(stats.field_time) ? stats.field_time : []
          }
        }
      });
    }

    // ------------------------------------------------------------------------
    // MODO KQM_LIST: Índice de Quick Guides oficiales desde keqingmains.com
    // ------------------------------------------------------------------------
    if (mode === 'kqm_list') {
      const res = await fetch('https://keqingmains.com/wp-sitemap-posts-quick-guides-1.xml', {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        }
      });
      if (!res.ok) {
        return jsonResponse({ ok: false, error: `KQM sitemap devolvió HTTP ${res.status}.` });
      }
      const xml = await res.text();
      const locRegex = /<loc>(https:\/\/keqingmains\.com\/q\/([^/<]+)\/?)<\/loc>/gi;
      const guides: Array<{ slug: string; name: string; url: string }> = [];
      const seen = new Set<string>();
      let m: RegExpExecArray | null;
      while ((m = locRegex.exec(xml)) !== null) {
        const fullUrl = m[1];
        const rawSlug = m[2];
        if (seen.has(rawSlug)) continue;
        seen.add(rawSlug);
        const cleanName = rawSlug
          .replace(/-quickguide$/i, '')
          .split('-')
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
          .join(' ');
        guides.push({ slug: rawSlug, name: cleanName, url: fullUrl });
      }
      guides.sort((a, b) => a.name.localeCompare(b.name));
      return jsonResponse({ ok: true, mode: 'kqm_list', guides });
    }

    // ------------------------------------------------------------------------
    // MODO KQM_GUIDE: Lectura de Quick Guide de KeqingMains dentro de Denshin
    // ------------------------------------------------------------------------
    if (mode === 'kqm_guide') {
      const rawSlug = String(slug || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!rawSlug) {
        return jsonResponse({ ok: false, error: 'Falta slug de guía KQM.' });
      }
      const guideUrl = `https://keqingmains.com/q/${rawSlug}/`;
      const res = await fetch(guideUrl, {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        }
      });
      if (!res.ok) {
        return jsonResponse({ ok: false, error: `KQM devolvió HTTP ${res.status} para ${rawSlug}.` });
      }
      const html = await res.text();
      const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title>([\s\S]*?)<\/title>/i);
      const title = (titleMatch ? titleMatch[1] : rawSlug).replace(/<[^>]+>/g, '').trim();

      // Extraer contenido principal de <div class="entry-content..."> o <article>
      let bodyHtml = '';
      const entryIdx = html.search(/<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>/i);
      if (entryIdx >= 0) {
        const afterEntry = html.slice(entryIdx);
        const endArticle = afterEntry.search(/<\/article>/i);
        bodyHtml = endArticle > 0 ? afterEntry.slice(0, endArticle) : afterEntry.slice(0, 120000);
      } else {
        const artMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
        bodyHtml = artMatch ? artMatch[1] : '';
      }

      // Limpiar scripts, estilos, iframes y formularios del HTML antes de enviarlo
      bodyHtml = bodyHtml
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
        .replace(/<form[\s\S]*?<\/form>/gi, '')
        .replace(/<svg[\s\S]*?<\/svg>/gi, '');

      return jsonResponse({
        ok: true,
        mode: 'kqm_guide',
        slug: rawSlug,
        title,
        url: guideUrl,
        html: bodyHtml
      });
    }

    // ------------------------------------------------------------------------
    // MODO GENSHINTRACK_LIST: Directorio público de guías (genshintrack.com/dashboard/guides)
    // ------------------------------------------------------------------------
    const decodeSvelteDevalue = (table: unknown[]): unknown => {
      const memo = new Map<number, unknown>();
      const visiting = new Set<number>();
      const resolve = (idx: unknown): unknown => {
        if (typeof idx !== 'number') return idx;
        if (idx < 0) return null;
        if (memo.has(idx)) return memo.get(idx);
        if (visiting.has(idx)) return null;
        const raw = table[idx];
        if (raw === null || typeof raw !== 'object') {
          memo.set(idx, raw);
          return raw;
        }
        visiting.add(idx);
        if (Array.isArray(raw)) {
          if (raw.length === 2 && raw[0] === 'Date' && typeof raw[1] === 'string') {
            memo.set(idx, raw[1]);
            visiting.delete(idx);
            return raw[1];
          }
          const out: unknown[] = [];
          memo.set(idx, out);
          for (const item of raw) out.push(resolve(item));
          visiting.delete(idx);
          return out;
        }
        const obj: Record<string, unknown> = {};
        memo.set(idx, obj);
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          obj[k] = resolve(v);
        }
        visiting.delete(idx);
        return obj;
      };
      return resolve(0);
    };

    const gtAssetUrl = (path: unknown): string => {
      const s = String(path || '').trim();
      if (!s) return '';
      if (/^https?:\/\//i.test(s)) return s;
      if (s.startsWith('//')) return `https:${s}`;
      return `https://cdn.genshintrack.com/${s.replace(/^\/+/, '')}`;
    };

    const GT_HEADERS = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: 'application/json, text/html'
    };

    if (mode === 'genshintrack_list') {
      // 1. Intentar __data.json estructurado (incluye element, rarity y portraitUrl exactos)
      try {
        const dRes = await fetch('https://genshintrack.com/dashboard/guides/__data.json', {
          method: 'GET',
          headers: GT_HEADERS
        });
        if (dRes.ok) {
          const dJson = await dRes.json();
          const nodes = Array.isArray(dJson?.nodes) ? dJson.nodes : [];
          for (let i = nodes.length - 1; i >= 0; i--) {
            const node = nodes[i];
            if (!node || !Array.isArray(node.data)) continue;
            const decoded = decodeSvelteDevalue(node.data) as Record<string, unknown> | null;
            if (!decoded || typeof decoded !== 'object') continue;
            const listCandidate = Array.isArray(decoded.guides)
              ? decoded.guides
              : Array.isArray(decoded.characters)
                ? decoded.characters
                : null;
            if (listCandidate && listCandidate.length > 0) {
              const guides = (listCandidate as Array<Record<string, unknown>>)
                .map((c) => {
                  const rawSlug = String(c.id || c.slug || '').trim().toLowerCase();
                  if (!rawSlug) return null;
                  return {
                    slug: rawSlug,
                    name: String(c.name || rawSlug),
                    element: String(c.element || ''),
                    rarity: Number(c.rarity) || 0,
                    weapon_type: String(c.weaponType || c.weapon_type || ''),
                    icon_url: gtAssetUrl(c.portraitUrl || c.imageUrl || `characters/${rawSlug}.png`),
                    url: `https://genshintrack.com/dashboard/guides/${rawSlug}`
                  };
                })
                .filter(Boolean) as Array<{
                  slug: string;
                  name: string;
                  element: string;
                  rarity: number;
                  weapon_type: string;
                  icon_url: string;
                  url: string;
                }>;
              if (guides.length > 0) {
                guides.sort((a, b) => a.name.localeCompare(b.name));
                return jsonResponse({ ok: true, mode: 'genshintrack_list', guides });
              }
            }
          }
        }
      } catch {
        // fallback al HTML abajo
      }

      // 2. Respaldo HTML
      const res = await fetch('https://genshintrack.com/dashboard/guides', {
        method: 'GET',
        headers: GT_HEADERS
      });
      if (!res.ok) {
        return jsonResponse({
          ok: false,
          error: `Genshin Track devolvió HTTP ${res.status}.`
        });
      }
      const html = await res.text();
      const guides: Array<{
        slug: string;
        name: string;
        icon_url: string;
        url: string;
      }> = [];
      const seen = new Set<string>();

      const anchorRegex = /<a[^>]+href="\/dashboard\/guides\/([a-z0-9-]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m: RegExpExecArray | null;
      while ((m = anchorRegex.exec(html)) !== null) {
        const rawSlug = m[1].trim().toLowerCase();
        if (!rawSlug || seen.has(rawSlug)) continue;
        seen.add(rawSlug);
        const inner = m[2];
        const imgMatch = inner.match(/<img[^>]+src="([^"]+)"/i);
        const altMatch = inner.match(/<img[^>]+alt="([^"]+)"/i);
        const textName = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/[★☆]+/g, '').trim();
        const fallbackName = rawSlug
          .split('-')
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
          .join(' ');
        const name = (altMatch ? altMatch[1].trim() : '') || textName || fallbackName;
        let iconUrl = imgMatch ? imgMatch[1].trim() : '';
        if (iconUrl.startsWith('//')) iconUrl = `https:${iconUrl}`;
        else if (iconUrl.startsWith('/')) iconUrl = `https://genshintrack.com${iconUrl}`;

        guides.push({
          slug: rawSlug,
          name,
          icon_url: iconUrl || `https://cdn.genshintrack.com/characters/${rawSlug}.png`,
          url: `https://genshintrack.com/dashboard/guides/${rawSlug}`
        });
      }

      guides.sort((a, b) => a.name.localeCompare(b.name));
      return jsonResponse({ ok: true, mode: 'genshintrack_list', guides });
    }

    // ------------------------------------------------------------------------
    // MODO GENSHINTRACK_GUIDE: Datos estructurados (__data.json) de una guía
    // ------------------------------------------------------------------------
    if (mode === 'genshintrack_guide') {
      const rawSlug = String(slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!rawSlug) {
        return jsonResponse({ ok: false, error: 'Falta slug de guía Genshin Track.' });
      }
      const guideUrl = `https://genshintrack.com/dashboard/guides/${rawSlug}`;

      // 1. Fuente primaria estructurada: SvelteKit __data.json
      try {
        const dRes = await fetch(`${guideUrl}/__data.json`, {
          method: 'GET',
          headers: GT_HEADERS
        });
        if (dRes.ok) {
          const dJson = await dRes.json();
          const nodes = Array.isArray(dJson?.nodes) ? dJson.nodes : [];
          for (let i = nodes.length - 1; i >= 0; i--) {
            const node = nodes[i];
            if (!node || !Array.isArray(node.data)) continue;
            const decoded = decodeSvelteDevalue(node.data) as Record<string, unknown> | null;
            if (decoded && typeof decoded === 'object' && decoded.character) {
              const ch = decoded.character as Record<string, unknown>;
              return jsonResponse({
                ok: true,
                mode: 'genshintrack_guide',
                slug: rawSlug,
                title: String(ch.name || rawSlug),
                url: guideUrl,
                guide: decoded
              });
            }
          }
        }
      } catch {
        // fallback al HTML abajo
      }

      // 2. Respaldo HTML sanitizado
      const res = await fetch(guideUrl, {
        method: 'GET',
        headers: GT_HEADERS
      });
      if (!res.ok) {
        return jsonResponse({
          ok: false,
          error: `Genshin Track devolvió HTTP ${res.status} para ${rawSlug}.`
        });
      }
      const html = await res.text();
      const titleMatch =
        html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title>([\s\S]*?)<\/title>/i);
      const title = (titleMatch ? titleMatch[1] : rawSlug).replace(/<[^>]+>/g, '').trim();

      let bodyHtml = '';
      const mainMatch = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
      const artMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
      bodyHtml = mainMatch ? mainMatch[1] : artMatch ? artMatch[1] : html;

      bodyHtml = bodyHtml
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
        .replace(/<form[\s\S]*?<\/form>/gi, '')
        .replace(/<svg[\s\S]*?<\/svg>/gi, '');

      return jsonResponse({
        ok: true,
        mode: 'genshintrack_guide',
        slug: rawSlug,
        title,
        url: guideUrl,
        guide: null,
        html: bodyHtml
      });
    }

    // ------------------------------------------------------------------------
    // MODO LUNARIS_SEARCH: Buscador api.lunaris.moe + puente automático ES->EN
    // ------------------------------------------------------------------------
    if (mode === 'lunaris_search') {
      const resolveLunarisVersions = async (): Promise<string[]> => {
        const list: string[] = [];
        if (version) list.push(String(version));
        try {
          const vRes = await fetch(`${LUNARIS_API_BASE}/version.json`);
          if (vRes.ok) {
            const vJson = await vRes.json();
            if (vJson?.version) list.push(String(vJson.version));
            if (Array.isArray(vJson?.versions)) {
              for (const v of vJson.versions.slice(0, 6)) {
                if (v) list.push(String(v));
              }
            }
          }
        } catch {
          // fallback abajo
        }
        list.push('7.3.0', '7.3.50', '7.2.0');
        return Array.from(new Set(list));
      };

      const versions = await resolveLunarisVersions();
      const primaryVersion = versions[0] || '7.3.0';

      const fetchWithFallback = async (relPath: string): Promise<{ data: unknown; ver: string } | null> => {
        for (const ver of versions) {
          try {
            const r = await fetch(`${LUNARIS_API_BASE}/${encodeURIComponent(ver)}/${relPath}`);
            if (r.ok) {
              const data = await r.json();
              return { data, ver };
            }
          } catch {
            // probar siguiente versión
          }
        }
        return null;
      };

      const buildAssetUrl = (folder: string, raw: unknown): string => {
        const s = String(raw || '').trim();
        if (!s) return '';
        if (/^https?:\/\//i.test(s)) return s;
        const clean = s.replace(/^\/+/, '');
        if (clean.endsWith('.webp') || clean.endsWith('.png')) {
          return `${LUNARIS_API_BASE}/assets/${folder}/${clean}`;
        }
        return `${LUNARIS_API_BASE}/assets/${folder}/${clean}.webp`;
      };

      const parseLunarisRarity = (raw: unknown): number | null => {
        if (typeof raw === 'number' && raw >= 1 && raw <= 5) return raw;
        const s = String(raw || '').toUpperCase();
        if (s.includes('ORANGE') || s === '5') return 5;
        if (s.includes('PURPLE') || s === '4') return 4;
        if (s.includes('BLUE') || s === '3') return 3;
        if (s.includes('GREEN') || s === '2') return 2;
        if (s.includes('WHITE') || s === '1') return 1;
        return null;
      };

      const mapWeaponIconName = (raw: unknown): string => {
        const s = String(raw || '').toUpperCase();
        if (s.includes('SWORD')) return 'sword';
        if (s.includes('CLAYMORE')) return 'claymore';
        if (s.includes('POLE')) return 'polearm';
        if (s.includes('CATALYST')) return 'catalyst';
        if (s.includes('BOW')) return 'bow';
        return '';
      };

      const listFiles: Record<string, { file: string; cat: string; label: string; prio: number }> = {
        char: { file: 'charlist.json', cat: 'char', label: 'Personaje', prio: 0 },
        weapon: { file: 'weaponlist.json', cat: 'weapon', label: 'Arma', prio: 1 },
        artifact: { file: 'artifactlist.json', cat: 'artifact', label: 'Artefacto', prio: 2 },
        monster: { file: 'monsterlist.json', cat: 'monster', label: 'Enemigo', prio: 3 },
        material: { file: 'materiallist.json', cat: 'material', label: 'Material', prio: 4 }
      };

      const normalizeList = (raw: unknown, cat: string, label: string, prio: number) => {
        const out: Array<{
          id: string;
          name: string;
          icon_url: string;
          card_url: string;
          element_icon: string;
          weapon_icon: string;
          category: string;
          category_label: string;
          element: string;
          weapon_type: string;
          rarity: number | null;
          prio: number;
        }> = [];

        const pushEntry = (idKey: string, val: Record<string, unknown>) => {
          const name = String(val.enName || val.name || val.en || '').trim();
          if (!name) return;

          let icon_url = '';
          let card_url = '';
          let element_icon = '';
          let weapon_icon = '';
          const element = String(val.element || val.vision || '');
          const weaponType = String(val.weaponType || val.weapon || '');

          if (cat === 'char') {
            // CardImg = UI_Gacha_AvatarIcon_<X> (vive en assets/gachaicon/)
            card_url = buildAssetUrl('gachaicon', val.CardImg);
            icon_url = card_url || buildAssetUrl('gachaimg', val.GachaImg);
            if (element && element !== 'None') {
              element_icon = buildAssetUrl('icons', element.toLowerCase());
            }
            const wIcon = mapWeaponIconName(weaponType);
            if (wIcon) {
              weapon_icon = buildAssetUrl('icons', wIcon);
            }
          } else if (cat === 'weapon') {
            icon_url = buildAssetUrl('weaponicon', val.weaponIcon || val.icon);
          } else if (cat === 'artifact') {
            icon_url = buildAssetUrl('artifacts', val.setIcon || val.icon);
          } else if (cat === 'monster') {
            icon_url = buildAssetUrl('monstericon', val.icon);
          } else if (cat === 'material') {
            icon_url = buildAssetUrl('items', val.icon);
          }

          out.push({
            id: String(val.id || val.setId || idKey),
            name,
            icon_url,
            card_url,
            element_icon,
            weapon_icon,
            category: cat,
            category_label: label,
            element,
            weapon_type: weaponType,
            rarity: parseLunarisRarity(val.qualityType || val.rank || val.rarity),
            prio
          });
        };

        if (Array.isArray(raw)) {
          raw.forEach((v, idx) => {
            if (v && typeof v === 'object') pushEntry(String(idx), v as Record<string, unknown>);
          });
        } else if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            if (v && typeof v === 'object') pushEntry(k, v as Record<string, unknown>);
          }
        }

        // En personajes, mostrar los más recientes primero (IDs más altos arriba, igual que lunaris.moe)
        if (cat === 'char') {
          out.sort((a, b) => Number(b.id) - Number(a.id));
        }

        return out;
      };

      const kw = String(keyword || '').trim();
      const targetCats = kw
        ? Object.values(listFiles)
        : [listFiles[String(category || 'char')] || listFiles.char];

      const fetchedLists = await Promise.all(
        targetCats.map(async (cfg) => {
          const res = await fetchWithFallback(cfg.file);
          if (!res) return [];
          return normalizeList(res.data, cfg.cat, cfg.label, cfg.prio);
        })
      );

      const allItems = fetchedLists.flat();

      if (!kw) {
        const catKey = String(category || 'char');
        const limit = catKey === 'char' ? 200 : catKey === 'weapon' ? 400 : 80;
        return jsonResponse({
          ok: true,
          mode: 'lunaris_search',
          version: primaryVersion,
          items: allItems.slice(0, limit)
        });
      }

      const norm = (s: string) =>
        s
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase();

      const matchItems = (q: string) => {
        const nq = norm(q);
        return allItems
          .filter((it) => norm(it.name).includes(nq))
          .sort((a, b) => {
            const na = norm(a.name);
            const nb = norm(b.name);
            const rankA = na === nq ? 0 : na.startsWith(nq) ? 1 : 2;
            const rankB = nb === nq ? 0 : nb.startsWith(nq) ? 1 : 2;
            if (rankA !== rankB) return rankA - rankB;
            if (a.prio !== b.prio) return a.prio - b.prio;
            return a.name.localeCompare(b.name);
          });
      };

      let matches = matchItems(kw);
      let translatedTo: string | null = null;

      // Puente automático ES -> EN vía HoYoWiki si no hubo coincidencia directa
      if (matches.length === 0) {
        try {
          const esRes = await fetch(
            `${HOYOWIKI_SEARCH_URL}?keyword=${encodeURIComponent(kw)}`,
            {
              method: 'GET',
              headers: {
                'x-rpc-language': 'es-es',
                'Referer': 'https://wiki.hoyolab.com/',
                'Origin': 'https://wiki.hoyolab.com'
              }
            }
          );
          const esJson = await esRes.json();
          const hits = (esJson?.data?.list || []).slice(0, 3);
          for (const hit of hits) {
            if (!hit?.entry_page_id) continue;
            const enRes = await fetch(
              `${HOYOWIKI_ENTRY_URL}?entry_page_id=${encodeURIComponent(String(hit.entry_page_id))}`,
              {
                method: 'GET',
                headers: {
                  'x-rpc-language': 'en-us',
                  'Referer': 'https://wiki.hoyolab.com/',
                  'Origin': 'https://wiki.hoyolab.com'
                }
              }
            );
            const enJson = await enRes.json();
            const enName = String(enJson?.data?.page?.name || '').trim();
            if (enName) {
              const found = matchItems(enName);
              if (found.length > 0) {
                translatedTo = enName;
                matches = found;
                break;
              }
            }
          }
        } catch {
          // Si falla la traducción, devolver lista vacía limpiamente
        }
      }

      return jsonResponse({
        ok: true,
        mode: 'lunaris_search',
        version: primaryVersion,
        translated_from: translatedTo ? kw : null,
        translated_to: translatedTo,
        items: matches.slice(0, 80)
      });
    }

    // ------------------------------------------------------------------------
    // MODO LUNARIS_ENTRY: Detalle completo desde api.lunaris.moe (público)
    // ------------------------------------------------------------------------
    if (mode === 'lunaris_entry') {
      const cat = String(category || 'char');
      const id = String(item_id || '').trim();
      const baseVer = String(version || '7.3.0');
      if (!id) {
        return jsonResponse({ ok: false, error: 'Falta item_id para consultar Lunaris.' });
      }

      const candidateVersions = Array.from(new Set([baseVer, '7.3.0', '7.3.50', '7.2.0']));

      const loadMaterialList = async (): Promise<Record<string, Record<string, unknown>> | null> => {
        for (const ver of candidateVersions) {
          try {
            const res = await fetch(`${LUNARIS_API_BASE}/${encodeURIComponent(ver)}/materiallist.json`);
            if (res.ok) return await res.json();
          } catch {
            // probar siguiente versión
          }
        }
        return null;
      };

      const collectMaterialIds = (obj: unknown, bag: Set<string>) => {
        if (!obj || typeof obj !== 'object') return;
        if (Array.isArray(obj)) {
          for (const item of obj) {
            if (typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item))) {
              bag.add(String(item));
            } else if (item && typeof item === 'object') {
              const rec = item as Record<string, unknown>;
              if (typeof rec.icon === 'string') {
                const m = rec.icon.match(/UI_ItemIcon_(\d+)/);
                if (m) bag.add(m[1]);
              }
              if (rec.id && /^\d+$/.test(String(rec.id))) bag.add(String(rec.id));
            }
          }
          return;
        }
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (/^\d+$/.test(k) && (typeof v === 'number' || typeof v === 'string')) {
            bag.add(k);
          } else if (v && typeof v === 'object') {
            collectMaterialIds(v, bag);
          }
        }
      };

      // Materiales no tienen archivo individual: su detalle completo vive en materiallist.json
      if (cat === 'material') {
        const map = await loadMaterialList();
        if (map && map[id]) {
          return jsonResponse({
            ok: true,
            mode: 'lunaris_entry',
            version: baseVer,
            category: cat,
            entry: { id, ...map[id] }
          });
        }
        return jsonResponse({
          ok: false,
          error: `No se encontró el material ${id} en Lunaris.`
        });
      }

      for (const ver of candidateVersions) {
        try {
          const res = await fetch(
            `${LUNARIS_API_BASE}/${encodeURIComponent(ver)}/en/${encodeURIComponent(cat)}/${encodeURIComponent(id)}.json`
          );
          if (!res.ok) continue;
          const entry = await res.json();

          // Adjuntar metadata de materiales referenciados (para tooltips + ventana flotante)
          const matIds = new Set<string>();
          if (cat === 'char') {
            collectMaterialIds(entry?.ascension, matIds);
            collectMaterialIds(entry?.skills?.leveling, matIds);
          } else if (cat === 'weapon') {
            collectMaterialIds(entry?.ascension, matIds);
          } else if (cat === 'monster') {
            collectMaterialIds(entry?.rewards, matIds);
          }

          const materials_meta: Record<string, Record<string, unknown>> = {};
          if (matIds.size > 0) {
            const loadMonsterList = async (): Promise<Record<string, Record<string, unknown>> | null> => {
              for (const v of candidateVersions) {
                try {
                  const r = await fetch(`${LUNARIS_API_BASE}/${encodeURIComponent(v)}/monsterlist.json`);
                  if (r.ok) return await r.json();
                } catch {
                  // siguiente versión
                }
              }
              return null;
            };

            const [matList, monsterList] = await Promise.all([loadMaterialList(), loadMonsterList()]);

            // Índice rápido de monstruos por ID y por nombre normalizado (para respaldar enSources)
            const monsterEntries: Array<{ id: string; name: string; normName: string; icon_url: string }> = [];
            const monsterById = new Map<string, { id: string; name: string; icon_url: string }>();
            if (monsterList && typeof monsterList === 'object') {
              for (const [monId, mv] of Object.entries(monsterList)) {
                if (!mv || typeof mv !== 'object') continue;
                const mName = String(mv.enName || mv.name || '').trim();
                const mIcon = String(mv.icon || '').trim();
                if (!mName || !mIcon) continue;
                const icon_url = mIcon.endsWith('.webp') || mIcon.endsWith('.png')
                  ? `${LUNARIS_API_BASE}/assets/monstericon/${mIcon}`
                  : `${LUNARIS_API_BASE}/assets/monstericon/${mIcon}.webp`;
                const entryObj = { id: monId, name: mName, icon_url };
                monsterById.set(monId, entryObj);
                monsterEntries.push({
                  ...entryObj,
                  normName: mName.toLowerCase()
                });
              }
            }

            const resolveSpanishName = async (enName: string, mid: string): Promise<string | null> => {
              if (mid === '202') return 'Mora';
              if (mid === '104003') return 'Ingenio del Héroe';
              if (mid === '104319') return 'Corona de la sabiduría';
              try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 2200);
                const sRes = await fetch(
                  `${HOYOWIKI_SEARCH_URL}?keyword=${encodeURIComponent(enName)}`,
                  {
                    method: 'GET',
                    signal: ctrl.signal,
                    headers: {
                      'x-rpc-language': 'en-us',
                      'Referer': 'https://wiki.hoyolab.com/',
                      'Origin': 'https://wiki.hoyolab.com'
                    }
                  }
                );
                const sJson = await sRes.json();
                const list = sJson?.data?.list || [];
                const hit =
                  list.find(
                    (it: { name?: string }) =>
                      String(it.name || '').trim().toLowerCase() === enName.toLowerCase()
                  ) || list[0];
                if (!hit?.entry_page_id) {
                  clearTimeout(timer);
                  return null;
                }
                const eRes = await fetch(
                  `${HOYOWIKI_ENTRY_URL}?entry_page_id=${encodeURIComponent(String(hit.entry_page_id))}`,
                  {
                    method: 'GET',
                    signal: ctrl.signal,
                    headers: {
                      'x-rpc-language': 'es-es',
                      'Referer': 'https://wiki.hoyolab.com/',
                      'Origin': 'https://wiki.hoyolab.com'
                    }
                  }
                );
                clearTimeout(timer);
                const eJson = await eRes.json();
                const esName = String(eJson?.data?.page?.name || '').trim();
                return esName || null;
              } catch {
                return null;
              }
            };

            if (matList) {
              const targetIds = Array.from(matIds).filter((mid) => Boolean(matList[mid]));
              await Promise.all(
                targetIds.map(async (mid) => {
                  const m = matList[mid];
                  const enName = String(m.enName || m.name || `Material #${mid}`);
                  const enSources = Array.isArray(m.enSources) ? m.enSources.map(String) : [];

                  // 1. Resolver enemigos/jefes que dropean este material
                  const seenMonIcons = new Set<string>();
                  const sourceMonsters: Array<{ id: string; name: string; icon_url: string }> = [];
                  const pushMon = (mon: { id: string; name: string; icon_url: string } | undefined) => {
                    if (!mon || seenMonIcons.has(mon.icon_url) || sourceMonsters.length >= 4) return;
                    seenMonIcons.add(mon.icon_url);
                    sourceMonsters.push(mon);
                  };

                  if (Array.isArray(m.sourceMonsters)) {
                    for (const sm of m.sourceMonsters) {
                      const smId = typeof sm === 'object' && sm !== null
                        ? String((sm as Record<string, unknown>).id || '')
                        : String(sm);
                      pushMon(monsterById.get(smId));
                    }
                  }

                  // Respaldo: detectar menciones de enemigos/jefes dentro de enSources
                  if (sourceMonsters.length === 0 && enSources.length > 0 && monsterEntries.length > 0) {
                    const combinedSrc = enSources.join(' | ').toLowerCase();
                    if (/dropped by|challenge reward/.test(combinedSrc)) {
                      // Extraer frases después de "Dropped by Lv. XX+ " o "Lv. XX+ ... Challenge Reward"
                      const hints: string[] = [];
                      for (const src of enSources) {
                        const m1 = src.match(/dropped by\s+(?:lv\.\s*\d+\+\s*)?(.+)/i);
                        if (m1) hints.push(m1[1].trim().replace(/s$/i, '').toLowerCase());
                        const m2 = src.match(/(?:lv\.\s*\d+\+\s*)?(.+?)\s+challenge reward/i);
                        if (m2) hints.push(m2[1].trim().toLowerCase());
                      }
                      for (const hint of hints) {
                        if (hint.length < 4) continue;
                        for (const me of monsterEntries) {
                          if (me.normName === hint || me.normName.includes(hint) || hint.includes(me.normName)) {
                            pushMon(me);
                          }
                        }
                      }
                    }
                  }

                  // 2. Resolver nombre oficial en español desde HoYoWiki (si el material ya existe en HoYoWiki)
                  const esName = await resolveSpanishName(enName, mid);

                  materials_meta[mid] = {
                    id: mid,
                    enName,
                    esName: esName || enName,
                    enDescription: m.enDescription || '',
                    enSources,
                    type: m.type || '',
                    qualityType: m.qualityType || null,
                    icon: m.icon || `UI_ItemIcon_${mid}`,
                    source_monsters: sourceMonsters
                  };
                })
              );
            }
          }

          return jsonResponse({
            ok: true,
            mode: 'lunaris_entry',
            version: ver,
            category: cat,
            entry,
            materials_meta
          });
        } catch {
          // probar siguiente versión
        }
      }

      return jsonResponse({
        ok: false,
        error: `Lunaris no encontró la entrada ${cat}/${id} en las versiones disponibles.`
      });
    }

    // ------------------------------------------------------------------------
    // MODO WIKI_MENUS: Categorías oficiales reales de HoYoWiki (público)
    // ------------------------------------------------------------------------
    if (mode === 'wiki_menus') {
      const res = await fetch(HOYOWIKI_MENUS_URL, {
        method: 'GET',
        headers: {
          'x-rpc-language': 'es-es',
          'Referer': 'https://wiki.hoyolab.com/',
          'Origin': 'https://wiki.hoyolab.com'
        }
      });
      const json = await res.json();
      if (json.retcode !== 0 || !Array.isArray(json?.data?.menus)) {
        return jsonResponse({ ok: false, error: `HoYoWiki menus retcode ${json.retcode}` });
      }
      const menus = json.data.menus
        .filter((m: { id?: string; name?: string }) => m.id && m.name)
        .map((m: { id: string; name: string }) => ({ id: String(m.id), name: String(m.name) }));
      return jsonResponse({ ok: true, mode: 'wiki_menus', menus });
    }

    // ------------------------------------------------------------------------
    // MODO WIKI_SEARCH: Buscador y explorador de categorías de HoYoWiki (público)
    // ------------------------------------------------------------------------
    if (mode === 'wiki_search') {
      const wikiHeaders = {
        'Content-Type': 'application/json',
        'x-rpc-language': 'es-es',
        'Referer': 'https://wiki.hoyolab.com/',
        'Origin': 'https://wiki.hoyolab.com'
      };

      const kw = String(keyword || '').trim();
      if (kw) {
        const res = await fetch(`${HOYOWIKI_SEARCH_URL}?keyword=${encodeURIComponent(kw)}`, {
          method: 'GET',
          headers: wikiHeaders
        });
        const json = await res.json();
        if (json.retcode !== 0) {
          return jsonResponse({ ok: false, error: `HoYoWiki respondió retcode ${json.retcode}` });
        }
        const items = (json?.data?.list || []).map((it: Record<string, unknown>) => ({
          entry_page_id: String(it.entry_page_id || ''),
          name: String(it.name || ''),
          icon_url: String(it.icon_url || ''),
          desc: String(it.desc || ''),
          menu_name: String(it.menu_name || ''),
          filter_values: it.filter_values || {}
        }));
        return jsonResponse({ ok: true, mode: 'wiki_search', items });
      }

      const mId = String(menu_id || '2');
      const res = await fetch(HOYOWIKI_LIST_URL, {
        method: 'POST',
        headers: wikiHeaders,
        body: JSON.stringify({
          filters: [],
          menu_id: mId,
          page_num: 1,
          page_size: 40,
          use_es: true
        })
      });
      const json = await res.json();
      if (json.retcode !== 0) {
        return jsonResponse({ ok: false, error: `HoYoWiki respondió retcode ${json.retcode}` });
      }
      const items = (json?.data?.list || []).map((it: Record<string, unknown>) => ({
        entry_page_id: String(it.entry_page_id || ''),
        name: String(it.name || ''),
        icon_url: String(it.icon_url || ''),
        desc: String(it.desc || ''),
        menu_name: String(it.menu_name || ''),
        filter_values: it.filter_values || {}
      }));
      return jsonResponse({ ok: true, mode: 'wiki_search', items });
    }

    // ------------------------------------------------------------------------
    // MODO WIKI_ENTRY: Artículo completo de HoYoWiki dentro de Denshin (público)
    // ------------------------------------------------------------------------
    if (mode === 'wiki_entry') {
      const id = String(entry_page_id || '').trim();
      if (!id) {
        return jsonResponse({ ok: false, error: 'Falta entry_page_id.' });
      }

      const res = await fetch(`${HOYOWIKI_ENTRY_URL}?entry_page_id=${encodeURIComponent(id)}`, {
        method: 'GET',
        headers: {
          'x-rpc-language': 'es-es',
          'Referer': 'https://wiki.hoyolab.com/',
          'Origin': 'https://wiki.hoyolab.com'
        }
      });
      const json = await res.json();
      if (json.retcode !== 0 || !json?.data?.page) {
        return jsonResponse({
          ok: false,
          error: `No se pudo cargar la entrada de HoYoWiki (retcode ${json.retcode}).`
        });
      }

      return jsonResponse({ ok: true, mode: 'wiki_entry', page: json.data.page });
    }

    // ------------------------------------------------------------------------
    // MODO ASSETS: Íconos oficiales desde HoYoWiki (público, sin cookies)
    // ------------------------------------------------------------------------
    if (mode === 'assets') {
      const queries: Array<{ key: string; keyword: string }> = [
        { key: 'intertwined_fate', keyword: 'Destino entrelazado' },
        { key: 'acquaint_fate', keyword: 'Encuentro del destino' },
        { key: 'primogem', keyword: 'Protogema' },
        { key: 'genesis_crystal', keyword: 'Cristal génesis' },
        { key: 'original_resin', keyword: 'Resina original' },
        { key: 'mora', keyword: 'Mora' }
      ];

      const results = await Promise.all(
        queries.map(async ({ key, keyword }) => {
          try {
            const res = await fetch(
              `${HOYOWIKI_SEARCH_URL}?keyword=${encodeURIComponent(keyword)}`,
              {
                method: 'GET',
                headers: {
                  'x-rpc-language': 'es-es',
                  'Referer': 'https://wiki.hoyolab.com/',
                  'Origin': 'https://wiki.hoyolab.com'
                }
              }
            );
            const json = await res.json();
            const list = json?.data?.list || [];
            const exact =
              list.find(
                (item: { name?: string }) =>
                  String(item.name || '').trim().toLowerCase() === keyword.toLowerCase()
              ) || list[0];
            return [key, exact?.icon_url || null] as const;
          } catch {
            return [key, null] as const;
          }
        })
      );

      const assets: Record<string, string> = {};
      for (const [k, url] of results) {
        if (url) assets[k] = url;
      }

      return jsonResponse({ ok: true, mode: 'assets', assets });
    }

    // ------------------------------------------------------------------------
    // MODO WALLPAPERS: Fondos de pantalla oficiales desde HoYoLAB (público)
    // ------------------------------------------------------------------------
    if (mode === 'wallpapers') {
      const headers = {
        'x-rpc-language': 'es-es',
        'Referer': 'https://www.hoyolab.com/',
        'Origin': 'https://www.hoyolab.com',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
      };

      const wallpapers: Array<{ url: string; title: string; post_id: string }> = [];
      const seenUrls = new Set<string>();

      const extractFromPosts = (posts: Array<Record<string, unknown>>) => {
        for (const entry of posts) {
          const post = (entry.post || entry) as {
            post_id?: string;
            subject?: string;
            images?: string[];
          };
          const imageList = (entry.image_list || []) as Array<{ url?: string; width?: number; height?: number }>;
          const title = String(post.subject || 'Fondo oficial de Genshin Impact');
          const postId = String(post.post_id || '');

          const urls = [
            ...imageList.map((img) => img.url).filter(Boolean),
            ...(post.images || [])
          ] as string[];

          for (const url of urls) {
            if (!url || seenUrls.has(url)) continue;
            seenUrls.add(url);
            wallpapers.push({ url, title, post_id: postId });
          }
        }
      };

      if (collection_id) {
        const colRes = await fetch(
          `${HOYOLAB_COLLECTION_URL}?collection_id=${encodeURIComponent(String(collection_id))}&size=20&order_type=1`,
          { method: 'GET', headers }
        );
        const colJson = await colRes.json();
        if (colJson?.retcode === 0 && Array.isArray(colJson?.data?.posts)) {
          extractFromPosts(colJson.data.posts);
        }
      } else {
        const searchRes = await fetch(
          `${HOYOLAB_SEARCH_URL}?keyword=${encodeURIComponent('Fondos de pantalla')}&game_id=2&size=25`,
          { method: 'GET', headers }
        );
        const searchJson = await searchRes.json();
        const posts = searchJson?.data?.posts || [];
        // Priorizar publicaciones oficiales de Genshin Impact
        const officialPosts = posts.filter((p: { user?: { certification?: { type?: number }; nickname?: string } }) =>
          p?.user?.certification?.type === 1 ||
          /GI Oficial|Genshin Impact/i.test(p?.user?.nickname || '')
        );
        extractFromPosts(officialPosts.length > 0 ? officialPosts : posts);
      }

      return jsonResponse({
        ok: true,
        mode: 'wallpapers',
        wallpapers: wallpapers.slice(0, 60)
      });
    }

    // ------------------------------------------------------------------------
    // MODO CATALOG: HoYoWiki oficial (público, sin cookies, siempre al día)
    // ------------------------------------------------------------------------
    if (mode === 'catalog') {
      const allItems: Array<{
        name: string;
        icon_url?: string;
        filter_values?: {
          character_vision?: { values?: string[] };
          character_rarity?: { values?: string[] };
        };
      }> = [];

      let pageNum = 1;
      let total = 0;

      while (pageNum <= 10) {
        const wikiRes = await fetch(HOYOWIKI_LIST_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-rpc-language': 'es-es',
            'Referer': 'https://wiki.hoyolab.com/',
            'Origin': 'https://wiki.hoyolab.com'
          },
          body: JSON.stringify({
            filters: [],
            menu_id: '2',
            page_num: pageNum,
            page_size: 50,
            use_es: true
          })
        });

        const wikiJson = await wikiRes.json();
        if (wikiJson.retcode !== 0 || !wikiJson.data?.list) {
          return jsonResponse(
            { error: `HoYoWiki respondió retcode ${wikiJson.retcode}: ${wikiJson.message || 'Error'}` },
            502
          );
        }

        const pageList = wikiJson.data.list;
        total = Number(wikiJson.data.total || 0);
        allItems.push(...pageList);

        if (pageList.length === 0 || allItems.length >= total) break;
        pageNum++;
      }

      const byName = new Map<string, {
        name: string;
        element: string;
        rarity: number | null;
        is_traveler: boolean;
        icon_url: string | null;
      }>();

      for (const item of allItems) {
        const name = String(item.name || '').trim();
        if (!name) continue;
        const isTraveler = /^viajer[oa]\b/i.test(name);
        const visionRaw = item.filter_values?.character_vision?.values?.[0];
        const rarityRaw = item.filter_values?.character_rarity?.values?.[0] || '';
        const rarity = rarityRaw.includes('5') ? 5 : rarityRaw.includes('4') ? 4 : null;

        byName.set(name, {
          name,
          element: normalizeElement(visionRaw),
          rarity,
          is_traveler: isTraveler,
          icon_url: item.icon_url || null
        });
      }

      const rows = Array.from(byName.values());
      const { error: upsertErr } = await supabase
        .from('characters')
        .upsert(rows, { onConflict: 'name' });

      if (upsertErr) {
        return jsonResponse({ error: `Error guardando catálogo: ${upsertErr.message}` }, 500);
      }

      return jsonResponse({
        ok: true,
        mode: 'catalog',
        synced_count: rows.length
      });
    }

    if (!account_id) {
      return jsonResponse({ error: 'Falta account_id en el cuerpo de la petición.' }, 400);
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
      cookieParts.push(`account_id_v2=${creds.ltuid_v2}`);
      cookieParts.push(`cookie_token_v2=${creds.cookie_token_v2}`);
    }
    const cookieHeader = cookieParts.join('; ');
    const roleId = String(account.uid).trim();

    // ------------------------------------------------------------------------
    // MODO DIARY: Diario del Viajero (ysledgeros/month_info)
    // ------------------------------------------------------------------------
    if (mode === 'diary') {
      const m = Number.isInteger(Number(month)) ? Number(month) : 0;
      const qs = new URLSearchParams({
        month: String(m),
        uid: roleId,
        region: server,
        lang: 'es-es'
      });

      const diaryRes = await fetch(`${HOYOLAB_DIARY_URL}?${qs.toString()}`, {
        method: 'GET',
        headers: {
          'Cookie': cookieHeader,
          'x-rpc-language': 'es-es',
          'x-rpc-app_version': '1.5.0',
          'x-rpc-client_type': '5',
          'Referer': 'https://act.hoyolab.com/',
          'Origin': 'https://act.hoyolab.com',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        }
      });

      const diaryJson = await diaryRes.json();
      if (diaryJson.retcode !== 0 || !diaryJson.data) {
        if (diaryJson.retcode === -100 && !creds.cookie_token_v2) {
          return jsonResponse({
            ok: false,
            error:
              'El Diario del Viajero requiere también la cookie cookie_token_v2. Agregala en Cuentas → Cookies HoYoLAB.'
          });
        }
        return jsonResponse({
          ok: false,
          error: `HoYoLAB Diario respondió retcode ${diaryJson.retcode}: ${diaryJson.message || 'Error desconocido'}`
        });
      }

      const d = diaryJson.data;
      const now = new Date();
      const currentMonth = now.getUTCMonth() + 1;
      const currentYear = now.getUTCFullYear();
      const dataMonth = Number(d.data_month || d.month || currentMonth);
      // Si estamos en enero/febrero y consultamos noviembre/diciembre, corresponde al año anterior
      const dataYear = dataMonth > currentMonth + 1 ? currentYear - 1 : currentYear;

      const row = {
        user_id: account.user_id,
        account_id: account.id,
        year: dataYear,
        month: dataMonth,
        day_primogems: Number(d.day_data?.current_primogems || 0),
        day_mora: Number(d.day_data?.current_mora || 0),
        month_primogems: Number(d.month_data?.current_primogems || 0),
        month_mora: Number(d.month_data?.current_mora || 0),
        primogems_rate: Number(d.month_data?.primogems_rate ?? 0),
        mora_rate: Number(d.month_data?.mora_rate ?? 0),
        group_by: Array.isArray(d.month_data?.group_by) ? d.month_data.group_by : [],
        optional_months: Array.isArray(d.optional_month) ? d.optional_month : [],
        raw_data: d,
        synced_at: now.toISOString()
      };

      const { error: saveErr } = await supabase
        .from('account_diary_months')
        .upsert(row, { onConflict: 'account_id,year,month' });

      if (saveErr) {
        return jsonResponse({
          ok: false,
          error: `Diario leído pero error al guardar en Supabase: ${saveErr.message}`
        });
      }

      return jsonResponse({
        ok: true,
        mode: 'diary',
        saved_year: dataYear,
        saved_month: dataMonth,
        diary: d
      });
    }

    // ------------------------------------------------------------------------
    // MODO CHARACTER_DETAIL: character/detail (stats, arma, talentos, artefactos)
    // ------------------------------------------------------------------------
    if (mode === 'character_detail') {
      const charId = Number(avatar_id);
      if (!charId) {
        return jsonResponse({ error: 'Falta avatar_id válido para consultar el detalle.' }, 400);
      }

      const detailRes = await fetch(`${BASE_URL}/character/detail`, {
        method: 'POST',
        headers: buildHoyoHeaders(cookieHeader),
        body: JSON.stringify({
          role_id: roleId,
          server,
          character_ids: [charId]
        })
      });

      const detailJson = await detailRes.json();
      if (detailJson.retcode !== 0 || !detailJson.data?.list?.length) {
        return jsonResponse(
          {
            error: `HoYoLAB respondió retcode ${detailJson.retcode}: ${detailJson.message || 'Personaje no disponible'}`
          },
          502
        );
      }

      return jsonResponse({
        ok: true,
        mode: 'character_detail',
        detail: detailJson.data.list[0],
        property_map: detailJson.data.property_map || {}
      });
    }

    // ------------------------------------------------------------------------
    // MODO ACCOUNT_BUILDS: Lee builds equipadas en lotes seguros de 8 (solo lectura manual)
    // ------------------------------------------------------------------------
    if (mode === 'account_builds') {
      let ids: number[] = Array.isArray(avatar_ids)
        ? avatar_ids.map((x: unknown) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0)
        : [];

      // Si no se pasaron IDs explícitos, obtener la lista actual de personajes de HoYoLAB
      if (ids.length === 0) {
        const listRes = await fetch(`${BASE_URL}/character/list`, {
          method: 'POST',
          headers: buildHoyoHeaders(cookieHeader),
          body: JSON.stringify({ role_id: roleId, server })
        });
        const listJson = await listRes.json();
        if (listJson.retcode !== 0 || !Array.isArray(listJson.data?.list)) {
          return jsonResponse({
            ok: false,
            error: `HoYoLAB respondió retcode ${listJson.retcode}: ${listJson.message || 'No se pudo leer la lista'}`
          });
        }
        ids = listJson.data.list.map((c: { id: number }) => Number(c.id)).filter(Boolean);
      }

      const builds: unknown[] = [];
      let propertyMap: Record<string, unknown> = {};
      const chunkSize = 8;

      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const detailRes = await fetch(`${BASE_URL}/character/detail`, {
          method: 'POST',
          headers: buildHoyoHeaders(cookieHeader),
          body: JSON.stringify({
            role_id: roleId,
            server,
            character_ids: chunk
          })
        });
        const detailJson = await detailRes.json();
        if (detailJson.retcode === 0 && Array.isArray(detailJson.data?.list)) {
          builds.push(...detailJson.data.list);
          if (detailJson.data.property_map) {
            propertyMap = { ...propertyMap, ...detailJson.data.property_map };
          }
        }
        if (i + chunkSize < ids.length) {
          await new Promise((r) => setTimeout(r, 220));
        }
      }

      return jsonResponse({
        ok: true,
        mode: 'account_builds',
        count: builds.length,
        builds,
        property_map: propertyMap
      });
    }

    // ------------------------------------------------------------------------
    // MODO DASHBOARD: dailyNote (Resina/Encargos/Tetera) + index (Estadísticas)
    // ------------------------------------------------------------------------
    if (mode === 'dashboard') {
      const qs = `role_id=${encodeURIComponent(roleId)}&server=${encodeURIComponent(server)}`;

      const [noteRes, indexRes] = await Promise.all([
        fetch(`${BASE_URL}/dailyNote?${qs}`, {
          method: 'GET',
          headers: buildHoyoHeaders(cookieHeader)
        }),
        fetch(`${BASE_URL}/index?${qs}`, {
          method: 'GET',
          headers: buildHoyoHeaders(cookieHeader)
        })
      ]);

      const [noteJson, indexJson] = await Promise.all([noteRes.json(), indexRes.json()]);

      if (noteJson.retcode !== 0 && indexJson.retcode !== 0) {
        return jsonResponse(
          {
            error: `HoYoLAB respondió retcode ${noteJson.retcode}: ${noteJson.message || indexJson.message || 'Error desconocido'}`
          },
          502
        );
      }

      const note = noteJson.retcode === 0 ? noteJson.data : null;
      const idx = indexJson.retcode === 0 ? indexJson.data : null;

      const snapshot = {
        synced_at: new Date().toISOString(),
        daily_note: note
          ? {
              current_resin: note.current_resin,
              max_resin: note.max_resin,
              resin_recovery_time: Number(note.resin_recovery_time || 0),
              finished_task_num: note.finished_task_num,
              total_task_num: note.total_task_num,
              is_extra_task_reward_received: note.is_extra_task_reward_received,
              remain_resin_discount_num: note.remain_resin_discount_num,
              resin_discount_num_limit: note.resin_discount_num_limit,
              current_expedition_num: note.current_expedition_num,
              max_expedition_num: note.max_expedition_num,
              current_home_coin: note.current_home_coin,
              max_home_coin: note.max_home_coin
            }
          : null,
        daily_note_error: noteJson.retcode !== 0 ? `${noteJson.retcode}: ${noteJson.message}` : null,
        stats: idx?.stats
          ? {
              active_day_number: idx.stats.active_day_number,
              achievement_number: idx.stats.achievement_number,
              avatar_number: idx.stats.avatar_number,
              spiral_abyss: idx.stats.spiral_abyss,
              luxurious_chest_number: idx.stats.luxurious_chest_number,
              precious_chest_number: idx.stats.precious_chest_number,
              role_level: idx.role?.level ?? null,
              role_nickname: idx.role?.nickname ?? null
            }
          : null
      };

      const { error: saveErr } = await supabase
        .from('accounts')
        .update({
          server,
          dashboard_data: snapshot,
          last_dashboard_sync_at: snapshot.synced_at
        })
        .eq('id', account.id);

      if (saveErr) {
        return jsonResponse({ error: `Error guardando snapshot: ${saveErr.message}` }, 500);
      }

      return jsonResponse({ ok: true, mode: 'dashboard', snapshot });
    }

    // ------------------------------------------------------------------------
    // MODO ROSTER (default): character/list
    // ------------------------------------------------------------------------
    const hoyoRes = await fetch(`${BASE_URL}/character/list`, {
      method: 'POST',
      headers: buildHoyoHeaders(cookieHeader),
      body: JSON.stringify({ role_id: roleId, server })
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

    const characterRows = list.map((ch) => ({
      hoyolab_avatar_id: ch.id,
      name: ch.id === 10000005 ? 'Viajero' : ch.id === 10000007 ? 'Viajera' : ch.name,
      element: normalizeElement(ch.element),
      rarity: ch.rarity >= 5 ? 5 : 4,
      is_traveler: TRAVELER_IDS.has(ch.id),
      icon_url: ch.icon || null
    }));

    const { data: upsertedChars, error: charUpsertErr } = await supabase
      .from('characters')
      .upsert(characterRows, { onConflict: 'name' })
      .select('id, hoyolab_avatar_id');

    if (charUpsertErr) {
      return jsonResponse({ error: `Error actualizando catálogo: ${charUpsertErr.message}` }, 500);
    }

    const charIdByAvatar = new Map<number, string>(
      (upsertedChars || []).map((c) => [c.hoyolab_avatar_id, c.id])
    );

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

    await supabase
      .from('accounts')
      .update({
        server,
        last_hoyolab_sync_at: new Date().toISOString()
      })
      .eq('id', account.id);

    return jsonResponse({
      ok: true,
      mode: 'roster',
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
