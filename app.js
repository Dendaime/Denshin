import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

// ============================================================================
// ESTADO GLOBAL
// ============================================================================
const state = {
  user: null,
  activeModule: 'general',
  accounts: [],
  syncStatusMap: new Map(), // account_id -> { has_hoyolab_credentials, credentials_updated_at }
  characters: [],
  accountCharacters: new Map(), // `${account_id}:${character_id}` -> row
  wishHistoryCache: new Map(), // account_id -> enriched wish rows[]
  historyAccountId: '',
  historyVisibleLimit: 100,
  diaryCache: new Map(), // `${account_id}:${month}` -> diary data
  diaryAccountId: '',
  diaryMonth: 0,
  filters: {
    accountStatus: 'all',
    rosterSearch: '',
    rosterElement: 'all',
    rosterAccount: 'all',
    rosterOwned: 'all',
    showAllCharacters: true,
    showTraveler: false,
    historySearch: '',
    historyBanner: 'all',
    historyRarity: 'all',
    historyType: 'all',
    historySort: 'newest'
  }
};

const STATUS_LABELS = {
  active: 'Activa',
  hiatus: 'En hiatus',
  for_sale: 'En venta',
  sold: 'Vendida',
  archived: 'Archivada'
};

// ============================================================================
// UTILIDADES
// ============================================================================
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function slugify(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || `cuenta-${Date.now()}`;
}

function detectServerFromUid(uid) {
  const clean = String(uid || '').trim();
  if (!clean) return '';
  const first = clean[0];
  if (first === '6') return 'os_usa';
  if (first === '7') return 'os_euro';
  if (first === '8') return 'os_asia';
  if (first === '9') return 'os_cht';
  return '';
}

function parseOptionalInt(val) {
  if (val === '' || val === null || val === undefined) return null;
  const n = Number.parseInt(val, 10);
  return Number.isNaN(n) ? null : n;
}

function parseOptionalBool(val) {
  if (val === 'true') return true;
  if (val === 'false') return false;
  return null;
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return 'Llena';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

function estimateLiveResin(note, syncedAtIso) {
  if (!note) return null;
  const maxResin = note.max_resin || 200;
  const baseResin = note.current_resin ?? 0;
  const baseRecoverySec = Number(note.resin_recovery_time || 0);
  const syncedMs = syncedAtIso ? Date.parse(syncedAtIso) : NaN;

  if (Number.isNaN(syncedMs)) {
    return { current: baseResin, max: maxResin, remainingSec: baseRecoverySec };
  }

  const elapsedSec = Math.max(0, Math.floor((Date.now() - syncedMs) / 1000));
  const gained = Math.floor(elapsedSec / 480); // 1 resina cada 8 minutos (480s)
  const current = Math.min(maxResin, baseResin + gained);
  const remainingSec = Math.max(0, baseRecoverySec - elapsedSec);
  return { current, max: maxResin, remainingSec };
}

let toastTimer = null;
function showToast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
}

// ============================================================================
// INICIALIZACIÓN DE SUPABASE Y SERVICE WORKER
// ============================================================================
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const isConfigured =
  SUPABASE_URL &&
  SUPABASE_ANON_KEY &&
  !SUPABASE_URL.includes('TU-PROYECTO') &&
  !SUPABASE_ANON_KEY.includes('TU-ANON');

if (!isConfigured) {
  $('config-warning').classList.remove('hidden');
  throw new Error('Configurá SUPABASE_URL y SUPABASE_ANON_KEY en config.js');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ============================================================================
// AUTENTICACIÓN
// ============================================================================
async function initAuth() {
  const { data: { session } } = await supabase.auth.getSession();
  handleSession(session);

  supabase.auth.onAuthStateChange((_event, newSession) => {
    handleSession(newSession);
  });
}

async function handleSession(session) {
  if (!session?.user) {
    state.user = null;
    $('app-shell').classList.add('hidden');
    $('auth-screen').classList.remove('hidden');
    return;
  }

  state.user = session.user;
  $('user-email-badge').textContent = session.user.email || '';
  $('auth-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  await loadAllData();
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('login-error');
  const submitBtn = $('login-submit');
  errorEl.classList.add('hidden');
  submitBtn.disabled = true;

  const email = $('login-email').value.trim();
  const password = $('login-password').value;

  const { error } = await supabase.auth.signInWithPassword({ email, password });
  submitBtn.disabled = false;

  if (error) {
    errorEl.textContent = error.message;
    errorEl.classList.remove('hidden');
  }
});

$('btn-logout').addEventListener('click', async () => {
  await supabase.auth.signOut();
});

// ============================================================================
// CARGA DE DATOS DESDE SUPABASE
// ============================================================================
async function loadAllData() {
  const [accRes, syncRes, charRes, acRes, diaryRes] = await Promise.all([
    supabase.from('accounts').select('*').order('sort_order', { ascending: true }).order('name', { ascending: true }),
    supabase.from('account_sync_status').select('*'),
    supabase.from('characters').select('*').order('name', { ascending: true }),
    supabase.from('account_characters').select('*'),
    supabase.from('account_diary_months').select('*').order('year', { ascending: false }).order('month', { ascending: false })
  ]);

  if (accRes.error) return showToast(`Error cargando cuentas: ${accRes.error.message}`);
  if (charRes.error) return showToast(`Error cargando personajes: ${charRes.error.message}`);
  if (acRes.error) return showToast(`Error cargando matriz: ${acRes.error.message}`);

  state.accounts = accRes.data || [];
  state.syncStatusMap = new Map((syncRes.data || []).map((r) => [r.account_id, r]));
  state.characters = charRes.data || [];
  state.accountCharacters = new Map(
    (acRes.data || []).map((r) => [`${r.account_id}:${r.character_id}`, r])
  );

  // Cargar meses del Diario del Viajero persistidos en Supabase
  state.diaryCache.clear();
  if (!diaryRes.error && Array.isArray(diaryRes.data)) {
    for (const row of diaryRes.data) {
      const list = state.diaryCache.get(row.account_id) || [];
      list.push(row);
      state.diaryCache.set(row.account_id, list);
    }
  }

  renderGeneralModule();
  renderRosterModule();
  syncHistoryAccountSelector();
  syncDiaryAccountSelector();
  if (state.activeModule === 'history') {
    await renderHistoryModule();
  }
  if (state.activeModule === 'diary') {
    renderDiaryModule();
  }
  maybeAutoSyncCatalog();
}

const CATALOG_SYNC_KEY = 'denshin_hoyowiki_catalog_sync_ts';
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
let catalogSyncRunning = false;

async function maybeAutoSyncCatalog() {
  if (catalogSyncRunning) return;
  const lastTs = Number(localStorage.getItem(CATALOG_SYNC_KEY) || 0);
  const nonTravelerCount = state.characters.filter((c) => !c.is_traveler).length;
  const isStale = Date.now() - lastTs > CATALOG_TTL_MS || nonTravelerCount < 80;
  if (!isStale) return;

  catalogSyncRunning = true;
  try {
    const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
      body: { mode: 'catalog' }
    });
    if (!error && data?.ok) {
      localStorage.setItem(CATALOG_SYNC_KEY, String(Date.now()));
      const charRes = await supabase.from('characters').select('*').order('name', { ascending: true });
      if (!charRes.error && charRes.data) {
        state.characters = charRes.data;
        renderGeneralModule();
        renderRosterModule();
      }
    }
  } catch {
    // Silencioso: no interrumpir la UI si HoYoWiki falla temporalmente
  } finally {
    catalogSyncRunning = false;
  }
}

// ============================================================================
// NAVEGACIÓN ENTRE MÓDULOS (DESKTOP + MOBILE BOTTOM BAR)
// ============================================================================
function switchModule(mod) {
  state.activeModule = mod;
  document.querySelectorAll('[data-module]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.module === mod);
  });
  $('module-general').classList.toggle('hidden', mod !== 'general');
  $('module-history').classList.toggle('hidden', mod !== 'history');
  $('module-diary').classList.toggle('hidden', mod !== 'diary');
  $('module-roster').classList.toggle('hidden', mod !== 'roster');
  if (mod === 'history') {
    renderHistoryModule();
  } else if (mod === 'diary') {
    renderDiaryModule();
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

document.querySelectorAll('[data-module]').forEach((btn) => {
  btn.addEventListener('click', () => switchModule(btn.dataset.module));
});

// ============================================================================
// GENERAL: RESUMEN GLOBAL + CUENTAS UNIFICADAS (RESINA, RECURSOS Y PITY)
// ============================================================================
function renderGeneralModule() {
  const activeAccounts = state.accounts.filter((a) => a.status === 'active');
  const totalWishesActive = activeAccounts.reduce((sum, a) => sum + (a.wishes_available || 0), 0);

  const nonTravelerChars = state.characters.filter((c) => !c.is_traveler);
  const nonTravelerIds = new Set(nonTravelerChars.map((c) => c.id));
  const uniqueOwnedCharIds = new Set();
  for (const row of state.accountCharacters.values()) {
    if (row.owned && nonTravelerIds.has(row.character_id)) {
      uniqueOwnedCharIds.add(row.character_id);
    }
  }
  const totalCatalog = nonTravelerChars.length;
  const catalogPct = totalCatalog > 0 ? Math.round((uniqueOwnedCharIds.size / totalCatalog) * 100) : 0;

  const highestPityAcc = activeAccounts
    .filter((a) => a.char_pity !== null && a.char_pity !== undefined)
    .sort((a, b) => (b.char_pity ?? 0) - (a.char_pity ?? 0))[0];

  $('general-kpis').innerHTML = `
    <div class="summary-card">
      <div class="summary-label">Cuentas activas</div>
      <div class="summary-value">${activeAccounts.length} <span class="summary-sub">/ ${state.accounts.length}</span></div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Deseos (activas)</div>
      <div class="summary-value">${totalWishesActive}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Personajes únicos</div>
      <div class="summary-value">${uniqueOwnedCharIds.size} <span class="summary-sub">/ ${totalCatalog}</span></div>
      <div class="summary-foot">${catalogPct}% del catálogo</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Mayor pity activo</div>
      <div class="summary-value">${highestPityAcc ? highestPityAcc.char_pity : '—'}</div>
      ${highestPityAcc ? `<div class="summary-foot">${escapeHtml(highestPityAcc.name)}</div>` : ''}
    </div>
  `;

  const filtered = state.accounts.filter(
    (a) => state.filters.accountStatus === 'all' || a.status === state.filters.accountStatus
  );

  if (filtered.length === 0) {
    $('general-cards').innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        No hay cuentas para mostrar. Tocá <strong>+ Nueva cuenta</strong> para agregar tu primera cuenta.
      </div>
    `;
    return;
  }

  $('general-cards').innerHTML = filtered.map((acc) => renderUnifiedAccountCard(acc)).join('');
}

function renderPityRow(label, pity, maxPity, extraBadgesHtml, last5Star) {
  const hasInfo = pity !== null && pity !== undefined;
  const pct = hasInfo ? Math.min(100, Math.round((pity / maxPity) * 100)) : 0;

  return `
    <div class="pity-row">
      <div class="pity-row-top">
        <strong>${escapeHtml(label)}</strong>
        <span>${hasInfo ? `${pity} / ${maxPity}` : '<span class="muted">Sin información</span>'}</span>
      </div>
      ${hasInfo ? `<div class="pity-bar"><div class="pity-fill" style="width:${pct}%"></div></div>` : ''}
      <div class="pity-sub">
        <span>${extraBadgesHtml || ''}</span>
        <span>${last5Star ? `Último 5★: ${escapeHtml(last5Star)}` : ''}</span>
      </div>
    </div>
  `;
}

function renderUnifiedAccountCard(acc) {
  const hasCreds = Boolean(state.syncStatusMap.get(acc.id)?.has_hoyolab_credentials);
  const snap = acc.dashboard_data || null;
  const syncedAt = acc.last_dashboard_sync_at || snap?.synced_at || null;
  const liveResin = estimateLiveResin(snap?.daily_note, syncedAt);
  const note = snap?.daily_note || null;
  const stats = snap?.stats || null;

  const resinPct = liveResin ? Math.min(100, Math.round((liveResin.current / liveResin.max) * 100)) : 0;
  const resinHigh = liveResin && liveResin.current >= liveResin.max - 20;

  let charBadges = '';
  if (acc.char_fifty_fifty_losses >= 3) {
    charBadges += `<span class="badge badge-radiance">Capturando Radiancia (3/3)</span> `;
  } else if (acc.char_fifty_fifty_losses > 0) {
    charBadges += `<span class="badge badge-hiatus">${acc.char_fifty_fifty_losses} 50/50 perdidos</span> `;
  }
  if (acc.char_guaranteed === true) {
    charBadges += `<span class="badge badge-guaranteed">Asegurado</span>`;
  } else if (acc.char_guaranteed === false) {
    charBadges += `<span class="muted">50/50</span>`;
  } else {
    charBadges += `<span class="muted">Sin info</span>`;
  }

  let weaponBadges = '';
  if (acc.weapon_guaranteed === true) {
    weaponBadges += `<span class="badge badge-guaranteed">Asegurado</span> `;
  } else if (acc.weapon_guaranteed === false) {
    weaponBadges += `<span class="muted">No asegurado</span> `;
  }
  if (acc.weapon_fate_points !== null && acc.weapon_fate_points !== undefined) {
    weaponBadges += `<span class="muted">Senda ${acc.weapon_fate_points}/1</span>`;
  }

  return `
    <article class="account-card status-${escapeHtml(acc.status)}">
      <div class="account-head">
        <div>
          <h3 class="account-title">${escapeHtml(acc.name)}</h3>
          <div class="account-meta">
            ${stats?.role_level ? `AR ${stats.role_level} · ` : ''}${acc.uid ? `UID ${escapeHtml(acc.uid)}` : 'Sin UID'}
            ${stats ? ` · 📅 ${stats.active_day_number ?? '—'}d · 🏆 ${stats.achievement_number ?? '—'}` : ''}
          </div>
        </div>
        <span class="badge badge-${escapeHtml(acc.status)}">
          ${escapeHtml(STATUS_LABELS[acc.status] || acc.status)}
        </span>
      </div>

      <!-- RECURSOS EN MANO + ACCESO RÁPIDO MANUAL / CÁMARA -->
      <div class="resources-card-box">
        <div class="resources-card-top">
          <div>
            <div class="small muted">Deseos en mano</div>
            <div class="wishes-big">${acc.wishes_available ?? 0}</div>
          </div>
          <div class="target-chip">
            <div class="small muted">Próximo objetivo</div>
            <strong>${escapeHtml(acc.next_target || acc.status_note || '—')}</strong>
          </div>
        </div>

        <div class="currency-chips">
          <span class="currency-chip">✦ Protos: <strong>${(acc.primogems ?? 0).toLocaleString('es-AR')}</strong></span>
          <span class="currency-chip">❖ Génesis: <strong>${(acc.genesis_crystals ?? 0).toLocaleString('es-AR')}</strong></span>
          <span class="currency-chip">❂ Entrelaz.: <strong>${acc.intertwined_fates ?? 0}</strong></span>
          <span class="currency-chip">❄ Destin.: <strong>${acc.acquaint_fates ?? 0}</strong></span>
        </div>

        <div class="resources-quick-actions">
          <button class="btn btn-secondary btn-sm" data-open-resources="${acc.id}" data-res-mode="manual">✎ Cargar manual</button>
          <button class="btn btn-secondary btn-sm" data-open-resources="${acc.id}" data-res-mode="camera">📷 Escanear cámara</button>
        </div>
      </div>

      <!-- RESINA Y ESTADO HOYOLAB -->
      ${
        liveResin
          ? `
        <div class="resin-box">
          <div class="resin-top">
            <span class="resin-label">☽ Resina original</span>
            <strong class="resin-value ${resinHigh ? 'resin-warn' : ''}">${liveResin.current} / ${liveResin.max}</strong>
          </div>
          <div class="pity-bar">
            <div class="pity-fill ${resinHigh ? 'fill-warn' : 'fill-hydro'}" style="width:${resinPct}%"></div>
          </div>
          <div class="pity-sub">
            <span>Llena en: <strong>${formatDuration(liveResin.remainingSec)}</strong></span>
            <span>Encargos: <strong>${note.finished_task_num ?? 0}/${note.total_task_num ?? 4}</strong></span>
          </div>
        </div>

        <div class="dash-mini-grid">
          <div class="dash-mini-item">
            <span class="muted">Jefes sem.</span>
            <strong>${note.remain_resin_discount_num ?? 0}/${note.resin_discount_num_limit ?? 3}</strong>
          </div>
          <div class="dash-mini-item">
            <span class="muted">Tetera</span>
            <strong>${note.current_home_coin ?? 0}/${note.max_home_coin ?? 2400}</strong>
          </div>
          <div class="dash-mini-item">
            <span class="muted">Expediciones</span>
            <strong>${note.current_expedition_num ?? 0}/${note.max_expedition_num ?? 5}</strong>
          </div>
          <div class="dash-mini-item">
            <span class="muted">Abismo</span>
            <strong>${escapeHtml(stats?.spiral_abyss || '—')}</strong>
          </div>
        </div>
      `
          : hasCreds && acc.uid
            ? `<div class="dash-empty-note">Tocá <strong>↻ Estado</strong> abajo para traer tu resina, encargos y estadísticas de HoYoLAB.</div>`
            : ''
      }

      <!-- PITY Y ÚLTIMOS 5★ POR BANNER -->
      <div class="pity-list">
        ${renderPityRow('Promocional', acc.char_pity, 90, charBadges, acc.char_last_5star)}
        ${renderPityRow('Armas', acc.weapon_pity, 80, weaponBadges, acc.weapon_last_5star)}
        ${renderPityRow('Permanente', acc.standard_pity, 90, '', acc.standard_last_5star)}
        ${
          acc.chronicled_pity !== null && acc.chronicled_pity !== undefined
            ? renderPityRow('Recopilatorio', acc.chronicled_pity, 90, '', acc.chronicled_last_5star)
            : ''
        }
      </div>

      <div class="card-actions">
        <button class="btn btn-secondary btn-sm" data-edit-account="${acc.id}">Editar</button>
        <button class="btn btn-ghost btn-sm" data-hoyolab-creds="${acc.id}">
          ${hasCreds ? 'HoYoLAB ✓' : 'Configurar HoYoLAB'}
        </button>
        ${
          hasCreds && acc.uid
            ? `
          <button class="btn btn-primary btn-sm" data-sync-dashboard="${acc.id}">↻ Estado</button>
          <button class="btn btn-secondary btn-sm" data-sync-hoyolab="${acc.id}">↻ Personajes</button>
        `
            : ''
        }
      </div>
    </article>
  `;
}

$('accounts-status-filter').addEventListener('change', (e) => {
  state.filters.accountStatus = e.target.value;
  renderGeneralModule();
});

$('general-cards').addEventListener('click', (e) => {
  const resBtn = e.target.closest('[data-open-resources]');
  if (resBtn) return openResourcesModal(resBtn.dataset.openResources, resBtn.dataset.resMode || 'manual');

  const editBtn = e.target.closest('[data-edit-account]');
  if (editBtn) return openAccountModal(editBtn.dataset.editAccount);

  const credsBtn = e.target.closest('[data-hoyolab-creds]');
  if (credsBtn) return openHoyolabModal(credsBtn.dataset.hoyolabCreds);

  const dashBtn = e.target.closest('[data-sync-dashboard]');
  if (dashBtn) return syncAccountWithHoyolab(dashBtn.dataset.syncDashboard, dashBtn, 'dashboard');

  const syncBtn = e.target.closest('[data-sync-hoyolab]');
  if (syncBtn) return syncAccountWithHoyolab(syncBtn.dataset.syncHoyolab, syncBtn, 'roster');
});

// ============================================================================
// MODAL: CREAR / EDITAR CUENTA
// ============================================================================
$('btn-new-account').addEventListener('click', () => openAccountModal(null));

$('acc-uid').addEventListener('input', (e) => {
  const detected = detectServerFromUid(e.target.value);
  if (detected) $('acc-server').value = detected;
});

function openAccountModal(accountId) {
  const acc = accountId ? state.accounts.find((a) => a.id === accountId) : null;
  $('modal-account-title').textContent = acc ? `Editar · ${acc.name}` : 'Nueva cuenta';
  $('btn-delete-account').classList.toggle('hidden', !acc);

  $('acc-id').value = acc?.id || '';
  $('acc-name').value = acc?.name || '';
  $('acc-sort').value = acc?.sort_order ?? state.accounts.length + 1;
  $('acc-uid').value = acc?.uid || '';
  $('acc-server').value = acc?.server || '';
  $('acc-status').value = acc?.status || 'active';
  $('acc-target').value = acc?.next_target || '';
  $('acc-note').value = acc?.status_note || '';

  $('acc-wishes').value = acc?.wishes_available ?? 0;
  $('acc-primos').value = acc?.primogems ?? 0;
  $('acc-genesis').value = acc?.genesis_crystals ?? 0;
  $('acc-intertwined').value = acc?.intertwined_fates ?? 0;
  $('acc-acquaint').value = acc?.acquaint_fates ?? 0;

  $('acc-char-pity').value = acc?.char_pity ?? '';
  $('acc-char-guaranteed').value = acc?.char_guaranteed === null || acc?.char_guaranteed === undefined ? '' : String(acc.char_guaranteed);
  $('acc-char-losses').value = String(acc?.char_fifty_fifty_losses ?? 0);
  $('acc-char-last').value = acc?.char_last_5star || '';

  $('acc-weapon-pity').value = acc?.weapon_pity ?? '';
  $('acc-weapon-guaranteed').value = acc?.weapon_guaranteed === null || acc?.weapon_guaranteed === undefined ? '' : String(acc.weapon_guaranteed);
  $('acc-weapon-fate').value = acc?.weapon_fate_points ?? '';
  $('acc-weapon-last').value = acc?.weapon_last_5star || '';

  $('acc-std-pity').value = acc?.standard_pity ?? '';
  $('acc-std-last').value = acc?.standard_last_5star || '';
  $('acc-chron-pity').value = acc?.chronicled_pity ?? '';
  $('acc-chron-last').value = acc?.chronicled_last_5star || '';

  $('modal-account').showModal();
}

$('form-account').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('acc-id').value;
  const name = $('acc-name').value.trim();
  const uid = $('acc-uid').value.trim() || null;
  const server = $('acc-server').value || detectServerFromUid(uid) || null;

  const payload = {
    name,
    slug: id ? undefined : slugify(name),
    sort_order: parseOptionalInt($('acc-sort').value) ?? 0,
    uid,
    server,
    status: $('acc-status').value,
    next_target: $('acc-target').value.trim() || null,
    status_note: $('acc-note').value.trim() || null,
    wishes_available: parseOptionalInt($('acc-wishes').value) ?? 0,
    primogems: parseOptionalInt($('acc-primos').value) ?? 0,
    genesis_crystals: parseOptionalInt($('acc-genesis').value) ?? 0,
    intertwined_fates: parseOptionalInt($('acc-intertwined').value) ?? 0,
    acquaint_fates: parseOptionalInt($('acc-acquaint').value) ?? 0,
    char_pity: parseOptionalInt($('acc-char-pity').value),
    char_guaranteed: parseOptionalBool($('acc-char-guaranteed').value),
    char_fifty_fifty_losses: parseOptionalInt($('acc-char-losses').value) ?? 0,
    char_last_5star: $('acc-char-last').value.trim() || null,
    weapon_pity: parseOptionalInt($('acc-weapon-pity').value),
    weapon_guaranteed: parseOptionalBool($('acc-weapon-guaranteed').value),
    weapon_fate_points: parseOptionalInt($('acc-weapon-fate').value),
    weapon_last_5star: $('acc-weapon-last').value.trim() || null,
    standard_pity: parseOptionalInt($('acc-std-pity').value),
    standard_last_5star: $('acc-std-last').value.trim() || null,
    chronicled_pity: parseOptionalInt($('acc-chron-pity').value),
    chronicled_last_5star: $('acc-chron-last').value.trim() || null
  };

  if (id) delete payload.slug;

  const res = id
    ? await supabase.from('accounts').update(payload).eq('id', id)
    : await supabase.from('accounts').insert(payload);

  if (res.error) return showToast(`Error guardando cuenta: ${res.error.message}`);

  $('modal-account').close();
  showToast(id ? 'Cuenta actualizada' : 'Cuenta creada');
  await loadAllData();
});

$('btn-delete-account').addEventListener('click', async () => {
  const id = $('acc-id').value;
  if (!id || !confirm('¿Eliminar esta cuenta y su roster asociado?')) return;
  const { error } = await supabase.from('accounts').delete().eq('id', id);
  if (error) return showToast(`Error eliminando: ${error.message}`);
  $('modal-account').close();
  showToast('Cuenta eliminada');
  await loadAllData();
});

// ============================================================================
// MODAL: CREDENCIALES HOYOLAB Y SINCRONIZACIÓN MANUAL
// ============================================================================
function openHoyolabModal(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  const hasCreds = Boolean(state.syncStatusMap.get(accountId)?.has_hoyolab_credentials);

  $('modal-hoyolab-title').textContent = `HoYoLAB · ${acc?.name || ''}`;
  $('hoyo-account-id').value = accountId;
  $('hoyo-ltuid').value = '';
  $('hoyo-ltoken').value = '';
  $('hoyo-cookie-token').value = '';
  $('btn-delete-hoyolab').classList.toggle('hidden', !hasCreds);
  $('modal-hoyolab').showModal();
}

$('form-hoyolab').addEventListener('submit', async (e) => {
  e.preventDefault();
  const account_id = $('hoyo-account-id').value;
  const payload = {
    account_id,
    ltuid_v2: $('hoyo-ltuid').value.trim(),
    ltoken_v2: $('hoyo-ltoken').value.trim(),
    cookie_token_v2: $('hoyo-cookie-token').value.trim() || null
  };

  const { error } = await supabase
    .from('account_hoyolab_credentials')
    .upsert(payload, { onConflict: 'account_id' });

  if (error) return showToast(`Error guardando cookies: ${error.message}`);

  $('modal-hoyolab').close();
  showToast('Cookies de HoYoLAB guardadas de forma segura');
  await loadAllData();
});

$('btn-delete-hoyolab').addEventListener('click', async () => {
  const account_id = $('hoyo-account-id').value;
  if (!confirm('¿Quitar las cookies de HoYoLAB de esta cuenta?')) return;
  const { error } = await supabase
    .from('account_hoyolab_credentials')
    .delete()
    .eq('account_id', account_id);

  if (error) return showToast(`Error quitando cookies: ${error.message}`);
  $('modal-hoyolab').close();
  showToast('Cookies eliminadas');
  await loadAllData();
});

async function syncAccountWithHoyolab(accountId, btnEl, mode = 'roster') {
  const originalText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = 'Sincronizando...';

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { account_id: accountId, mode }
  });

  btnEl.disabled = false;
  btnEl.textContent = originalText;

  if (error) {
    showToast(`Error al sincronizar: ${error.message}`);
    return;
  }

  if (data?.error) {
    showToast(`HoYoLAB: ${data.error}`);
    return;
  }

  if (mode === 'dashboard') {
    showToast('Dashboard actualizado desde HoYoLAB');
  } else {
    showToast(`Sincronizado: ${data.synced_count} personajes actualizados`);
  }
  await loadAllData();
}

// ============================================================================
// ROSTER DE PERSONAJES Y CONSTELACIONES MULTI-CUENTA
// ============================================================================
function renderRosterModule() {
  const selectEl = $('roster-account-filter');
  const prevVal = state.filters.rosterAccount;
  selectEl.innerHTML =
    `<option value="all">Todas las cuentas</option>` +
    state.accounts.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  selectEl.value = state.accounts.some((a) => a.id === prevVal) ? prevVal : 'all';

  const syncableAccounts = state.accounts.filter(
    (a) => a.uid && state.syncStatusMap.get(a.id)?.has_hoyolab_credentials
  );
  $('roster-sync-bar').innerHTML = syncableAccounts.length
    ? syncableAccounts
        .map(
          (a) =>
            `<button class="btn btn-secondary btn-sm" data-sync-hoyolab="${a.id}">↻ Sincronizar ${escapeHtml(a.name)}</button>`
        )
        .join('')
    : `<span class="small muted">Para sincronizar desde HoYoLAB, configurá UID y cookies en una cuenta desde Cuentas y Pity.</span>`;

  const visibleAccounts =
    state.filters.rosterAccount === 'all'
      ? state.accounts
      : state.accounts.filter((a) => a.id === state.filters.rosterAccount);

  const search = state.filters.rosterSearch.trim().toLowerCase();
  const filteredChars = state.characters.filter((ch) => {
    if (!state.filters.showTraveler && ch.is_traveler) return false;
    if (state.filters.rosterElement !== 'all' && ch.element !== state.filters.rosterElement) return false;
    if (search && !ch.name.toLowerCase().includes(search)) return false;

    const ownedAnywhere = state.accounts.some(
      (a) => state.accountCharacters.get(`${a.id}:${ch.id}`)?.owned
    );
    if (!state.filters.showAllCharacters && !ownedAnywhere) return false;

    if (state.filters.rosterOwned !== 'all' && visibleAccounts.length > 0) {
      const cells = visibleAccounts.map((a) => state.accountCharacters.get(`${a.id}:${ch.id}`));
      if (state.filters.rosterOwned === 'owned' && !cells.some((c) => c?.owned)) return false;
      if (state.filters.rosterOwned === 'missing' && !cells.some((c) => !c?.owned)) return false;
      if (state.filters.rosterOwned === 'c6' && !cells.some((c) => c?.owned && c.constellation === 6)) return false;
    }
    return true;
  });

  if (state.accounts.length === 0) {
    $('roster-matrix-wrap').innerHTML = `<div class="empty-state">Creá al menos una cuenta en Cuentas y Pity para ver la matriz.</div>`;
    return;
  }

  if (filteredChars.length === 0) {
    $('roster-matrix-wrap').innerHTML = `
      <div class="empty-state">
        No hay personajes para mostrar todavía. Sincronizá una cuenta con HoYoLAB o activá "Ver todos los personajes".
      </div>
    `;
    return;
  }

  const headerCols = visibleAccounts.map((a) => `<th>${escapeHtml(a.name)}</th>`).join('');
  const bodyRows = filteredChars
    .map((ch) => {
      const ownedAnywhere = state.accounts.some(
        (a) => state.accountCharacters.get(`${a.id}:${ch.id}`)?.owned
      );
      const rarityClass = ch.rarity === 5 ? 'rarity-5' : ch.rarity === 4 ? 'rarity-4' : '';
      const starsHtml = ch.rarity ? `<span class="roster-char-stars">${'★'.repeat(ch.rarity)}</span>` : '';

      const cells = visibleAccounts
        .map((acc) => {
          const row = state.accountCharacters.get(`${acc.id}:${ch.id}`);
          const owned = Boolean(row?.owned);
          const c = owned ? row.constellation ?? 0 : null;
          const label = owned ? `C${c}` : 'Sin obtener';
          const cls = owned ? (c === 6 ? 'const-btn owned c6' : 'const-btn owned') : 'const-btn';
          return `
            <td>
              <button
                class="${cls}"
                data-toggle-cell="${acc.id}:${ch.id}"
                title="Clic para cambiar constelación manualmente"
              >${label}</button>
            </td>
          `;
        })
        .join('');

      return `
        <tr class="${ownedAnywhere ? '' : 'roster-row-unowned'}">
          <td class="sticky-col">
            <button class="char-name-btn" data-open-char-detail="${ch.id}" title="Ver detalle estilo HoYoLAB">
              <div class="roster-portrait-frame ${rarityClass} ${ownedAnywhere ? '' : 'unowned'}">
                ${
                  ch.icon_url
                    ? `<img class="roster-portrait-img" src="${escapeHtml(ch.icon_url)}" alt="" loading="lazy" />`
                    : `<span class="roster-portrait-placeholder">${escapeHtml(ch.name.charAt(0).toUpperCase())}</span>`
                }
              </div>
              <div class="roster-char-meta">
                <span>${escapeHtml(ch.name)}</span>
                ${starsHtml}
              </div>
            </button>
          </td>
          <td><span class="el-tag el-${escapeHtml(ch.element)}">${escapeHtml(ch.element)}</span></td>
          ${cells}
        </tr>
      `;
    })
    .join('');

  $('roster-matrix-wrap').innerHTML = `
    <table class="matrix-table">
      <thead>
        <tr>
          <th class="sticky-col">Personaje (${filteredChars.length})</th>
          <th>Elemento</th>
          ${headerCols}
        </tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>
  `;
}

$('roster-matrix-wrap').addEventListener('click', async (e) => {
  const detailBtn = e.target.closest('[data-open-char-detail]');
  if (detailBtn) return openCharDetailModal(detailBtn.dataset.openCharDetail);

  const btn = e.target.closest('[data-toggle-cell]');
  if (!btn) return;

  const [account_id, character_id] = btn.dataset.toggleCell.split(':');
  const existing = state.accountCharacters.get(`${account_id}:${character_id}`);

  let nextOwned = true;
  let nextConst = 0;

  if (!existing || !existing.owned) {
    nextOwned = true;
    nextConst = 0;
  } else if ((existing.constellation ?? 0) < 6) {
    nextOwned = true;
    nextConst = (existing.constellation ?? 0) + 1;
  } else {
    nextOwned = false;
    nextConst = null;
  }

  btn.disabled = true;
  const { data, error } = await supabase
    .from('account_characters')
    .upsert(
      {
        account_id,
        character_id,
        owned: nextOwned,
        constellation: nextConst,
        source: 'manual'
      },
      { onConflict: 'account_id,character_id' }
    )
    .select()
    .single();
  btn.disabled = false;

  if (error) return showToast(`Error actualizando: ${error.message}`);

  state.accountCharacters.set(`${account_id}:${character_id}`, data);
  renderGeneralModule();
  renderRosterModule();
});

$('roster-sync-bar').addEventListener('click', (e) => {
  const syncBtn = e.target.closest('[data-sync-hoyolab]');
  if (syncBtn) syncAccountWithHoyolab(syncBtn.dataset.syncHoyolab, syncBtn, 'roster');
});

$('roster-search').addEventListener('input', (e) => {
  state.filters.rosterSearch = e.target.value;
  renderRosterModule();
});

$('element-filters').addEventListener('click', (e) => {
  const pill = e.target.closest('[data-element]');
  if (!pill) return;
  state.filters.rosterElement = pill.dataset.element;
  document.querySelectorAll('#element-filters .pill').forEach((p) => p.classList.toggle('active', p === pill));
  renderRosterModule();
});

$('roster-account-filter').addEventListener('change', (e) => {
  state.filters.rosterAccount = e.target.value;
  renderRosterModule();
});

$('roster-owned-filter').addEventListener('change', (e) => {
  state.filters.rosterOwned = e.target.value;
  renderRosterModule();
});

$('roster-show-all').addEventListener('change', (e) => {
  state.filters.showAllCharacters = e.target.checked;
  renderRosterModule();
});

$('roster-show-traveler').addEventListener('change', (e) => {
  state.filters.showTraveler = e.target.checked;
  renderRosterModule();
});

$('btn-new-character').addEventListener('click', () => {
  $('char-name').value = '';
  $('modal-character').showModal();
});

$('form-character').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    name: $('char-name').value.trim(),
    element: $('char-element').value,
    rarity: parseOptionalInt($('char-rarity').value)
  };
  const { error } = await supabase.from('characters').insert(payload);
  if (error) return showToast(`Error agregando personaje: ${error.message}`);
  $('modal-character').close();
  showToast('Personaje agregado al catálogo');
  await loadAllData();
});

document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => $(btn.dataset.closeModal).close());
});

initAuth();

// ============================================================================
// MODAL DETALLE DE PERSONAJE ESTILO HOYOLAB (character/detail)
// ============================================================================
const detailCache = new Map(); // `${account_id}:${avatar_id}` -> { detail, property_map }
let activeDetailCharId = null;

function getPropName(propMap, propType) {
  const entry = propMap?.[String(propType)];
  if (entry?.name) return entry.name;
  const fallback = {
    1: 'Vida Base', 2: 'Vida', 3: 'Vida %', 4: 'ATQ Base', 5: 'ATQ', 6: 'ATQ %',
    7: 'DEF Base', 8: 'DEF', 9: 'DEF %', 20: 'Prob. CRIT', 22: 'Daño CRIT',
    23: 'Recarga de Energía', 26: 'Bono de Curación', 27: 'Bono de Curación recibida',
    28: 'Maestría Elemental', 30: 'Bono de Daño Físico', 40: 'Bono de Daño Pyro',
    41: 'Bono de Daño Electro', 42: 'Bono de Daño Hydro', 43: 'Bono de Daño Dendro',
    44: 'Bono de Daño Anemo', 45: 'Bono de Daño Geo', 46: 'Bono de Daño Cryo',
    2000: 'Vida Máx.', 2001: 'ATQ', 2002: 'DEF'
  };
  return fallback[propType] || `Stat ${propType}`;
}

async function openCharDetailModal(characterId) {
  const ch = state.characters.find((c) => c.id === characterId);
  if (!ch) return;
  activeDetailCharId = characterId;

  const card = $('char-detail-card');
  card.className = `modal-card char-detail-card theme-${ch.element || 'Pyro'}`;

  // Cuentas que tienen este personaje y HoYoLAB vinculado
  const candidateAccounts = state.accounts.filter((a) => {
    const owned = state.accountCharacters.get(`${a.id}:${ch.id}`)?.owned;
    const hasCreds = state.syncStatusMap.get(a.id)?.has_hoyolab_credentials;
    return owned && a.uid && hasCreds;
  });

  const selectEl = $('detail-account-select');
  if (candidateAccounts.length === 0) {
    selectEl.innerHTML = `<option value="">Sin cuentas vinculadas</option>`;
    $('char-detail-body').innerHTML = `
      <div class="empty-state">
        Ninguna cuenta con HoYoLAB configurado tiene a <strong>${escapeHtml(ch.name)}</strong> sincronizado todavía.
      </div>
    `;
    $('modal-char-detail').showModal();
    return;
  }

  selectEl.innerHTML = candidateAccounts
    .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
    .join('');

  if (state.filters.rosterAccount !== 'all' && candidateAccounts.some((a) => a.id === state.filters.rosterAccount)) {
    selectEl.value = state.filters.rosterAccount;
  }

  $('modal-char-detail').showModal();
  await loadAndRenderCharDetail(selectEl.value, ch);
}

$('detail-account-select').addEventListener('change', async (e) => {
  const ch = state.characters.find((c) => c.id === activeDetailCharId);
  if (ch && e.target.value) {
    await loadAndRenderCharDetail(e.target.value, ch);
  }
});

async function loadAndRenderCharDetail(accountId, ch) {
  const bodyEl = $('char-detail-body');
  if (!ch.hoyolab_avatar_id) {
    bodyEl.innerHTML = `
      <div class="empty-state">
        Este personaje fue agregado manualmente y no tiene ID de HoYoLAB. Sincronizá el Roster desde HoYoLAB para ver su build completa.
      </div>
    `;
    return;
  }

  const cacheKey = `${accountId}:${ch.hoyolab_avatar_id}`;
  if (detailCache.has(cacheKey)) {
    renderCharDetailSheet(detailCache.get(cacheKey), ch);
    return;
  }

  bodyEl.innerHTML = `<div class="empty-state">Cargando build de <strong>${escapeHtml(ch.name)}</strong> desde HoYoLAB...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: {
      account_id: accountId,
      mode: 'character_detail',
      avatar_id: ch.hoyolab_avatar_id
    }
  });

  if (error || data?.error || !data?.detail) {
    bodyEl.innerHTML = `
      <div class="empty-state">
        No se pudo cargar el detalle: ${escapeHtml(error?.message || data?.error || 'Error desconocido')}
      </div>
    `;
    return;
  }

  detailCache.set(cacheKey, data);
  renderCharDetailSheet(data, ch);
}

function renderCharDetailSheet({ detail, property_map }, ch) {
  const base = detail.base || {};
  const weapon = detail.weapon || null;
  const relics = detail.relics || [];
  const constellations = detail.constellations || [];
  const skills = detail.skills || [];
  const props = detail.selected_properties || [];

  const stars = '★'.repeat(base.rarity >= 5 ? 5 : 4);
  const portraitUrl = base.image || base.icon || ch.icon_url || '';

  const constHtml = constellations
    .map(
      (c) => `
      <div class="hoyo-const-node ${c.is_actived ? '' : 'locked'}" title="${escapeHtml(c.name)}">
        ${c.icon ? `<img src="${escapeHtml(c.icon)}" alt="C${c.pos}" />` : `C${c.pos}`}
      </div>
    `
    )
    .join('');

  const skillsHtml = skills
    .map(
      (s) => `
      <div class="hoyo-skill-chip" title="${escapeHtml(s.name)} (Niv. ${s.level})">
        ${s.icon ? `<img src="${escapeHtml(s.icon)}" alt="" />` : ''}
        <span class="hoyo-skill-lvl">${s.level}</span>
      </div>
    `
    )
    .join('');

  const statsHtml = props
    .map((p) => {
      const name = getPropName(property_map, p.property_type);
      const hasBreakdown = p.base && p.add && p.add !== '0';
      return `
        <div class="hoyo-stat-row">
          <span class="hoyo-stat-name">${escapeHtml(name)}</span>
          <span class="hoyo-stat-val">
            ${escapeHtml(p.final)}
            ${hasBreakdown ? `<span class="hoyo-stat-sub">${escapeHtml(p.base)} + ${escapeHtml(p.add)}</span>` : ''}
          </span>
        </div>
      `;
    })
    .join('');

  const weaponHtml = weapon
    ? `
      <div class="hoyo-weapon-box">
        <div class="hoyo-weapon-icon-wrap">
          ${weapon.icon ? `<img src="${escapeHtml(weapon.icon)}" alt="" />` : ''}
          <span class="hoyo-refine-badge">R${weapon.affix_level ?? 1}</span>
        </div>
        <div>
          <div><strong>${escapeHtml(weapon.name)}</strong> <span class="hoyo-lvl-pill">Niv. ${weapon.level}</span></div>
          <div class="small muted">
            ${weapon.main_property ? `${escapeHtml(getPropName(property_map, weapon.main_property.property_type))}: ${escapeHtml(weapon.main_property.final)}` : ''}
            ${weapon.sub_property ? ` · ${escapeHtml(getPropName(property_map, weapon.sub_property.property_type))}: ${escapeHtml(weapon.sub_property.final)}` : ''}
          </div>
        </div>
      </div>
    `
    : `<span class="small muted">Sin información de arma.</span>`;

  const relicsHtml = relics.length
    ? relics
        .map((r) => {
          const rStars = '★'.repeat(r.rarity || 5);
          const subsHtml = (r.sub_property_list || [])
            .map(
              (sub) => `
              <div class="hoyo-art-sub">
                <span>
                  ${escapeHtml(getPropName(property_map, sub.property_type))}
                  ${sub.times > 0 ? `<span class="hoyo-roll-tag">${sub.times}</span>` : ''}
                </span>
                <strong>+${escapeHtml(sub.value)}</strong>
              </div>
            `
            )
            .join('');

          return `
            <div class="hoyo-art-card">
              <div class="hoyo-art-head">
                <div>
                  <div class="hoyo-art-name">${escapeHtml(r.name)}</div>
                  <div class="small muted">Niv. ${r.level} · <span style="color:var(--gold)">${rStars}</span></div>
                </div>
                ${r.icon ? `<img class="hoyo-art-icon" src="${escapeHtml(r.icon)}" alt="" />` : ''}
              </div>
              ${
                r.main_property
                  ? `
                <div class="hoyo-art-main">
                  <span>${escapeHtml(getPropName(property_map, r.main_property.property_type))}</span>
                  <span>${escapeHtml(r.main_property.value)}</span>
                </div>
              `
                  : ''
              }
              <div>${subsHtml}</div>
            </div>
          `;
        })
        .join('')
    : `<div class="small muted">Sin artefactos equipados.</div>`;

  $('char-detail-body').innerHTML = `
    <div class="hoyo-sheet-top">
      <div class="hoyo-left-col">
        <div class="hoyo-portrait-wrap">
          ${portraitUrl ? `<img class="hoyo-portrait-img" src="${escapeHtml(portraitUrl)}" alt="${escapeHtml(base.name || ch.name)}" />` : ''}
          <div class="hoyo-const-rail">${constHtml}</div>
        </div>
        <div class="hoyo-friendship">Amistad: <strong>${base.fetter ?? '—'}</strong> · Constelación: <strong>C${base.actived_constellation_num ?? 0}</strong></div>
        <div class="hoyo-skills-row">${skillsHtml}</div>
      </div>

      <div class="hoyo-right-col">
        <div class="hoyo-header-row">
          <span class="el-tag el-${escapeHtml(base.element || ch.element)}">${escapeHtml(base.element || ch.element)}</span>
          <h3 class="hoyo-char-name">${escapeHtml(base.name || ch.name)}</h3>
          <span class="hoyo-lvl-pill">Niv. ${base.level ?? '—'}</span>
          <span class="hoyo-stars">${stars}</span>
        </div>

        <div class="hoyo-panel">
          <div class="hoyo-panel-title">Atributos del personaje</div>
          <div class="hoyo-stats-grid">${statsHtml}</div>
        </div>

        <div class="hoyo-panel">
          <div class="hoyo-panel-title">Arma</div>
          ${weaponHtml}
        </div>
      </div>
    </div>

    <div class="hoyo-panel" style="margin-top:14px;">
      <div class="hoyo-panel-title">Artefactos</div>
      <div class="hoyo-artifacts-grid">${relicsHtml}</div>
    </div>
  `;
}

// ============================================================================
// MODAL IMPORTAR PITY / HISTORIAL DE DESEOS (getGachaLog MANUAL)
// ============================================================================
const GACHA_POWERSHELL_CMD = [
  '$log = "$env:USERPROFILE\\AppData\\LocalLow\\miHoYo\\Genshin Impact\\output_log.txt"',
  '$dir = (Select-String -Path $log -Pattern "([A-Z]:\\\\.+?GenshinImpact_Data)" -AllMatches).Matches[0].Groups[1].Value',
  '$cache = Get-ChildItem "$dir\\webCaches" -Filter "data_2" -Recurse | Sort-Object LastWriteTime -Descending | Select-Object -First 1',
  '$tmp = "$env:TEMP\\denshin_cache_tmp"; Copy-Item $cache.FullName $tmp -Force',
  '$raw = [System.IO.File]::ReadAllText($tmp); Remove-Item $tmp -Force',
  "$url = ([regex]::Matches($raw, 'https://[^\\x00\\s\"''<>]+?(?:e20190909gacha|getGachaLog)[^\\x00\\s\"''<>]*authkey=[^\\x00\\s\"''<>]+') | Select-Object -Last 1).Value",
  'if ($url) { Set-Clipboard $url; Write-Host "URL copiada al portapapeles!" -ForegroundColor Green } else { Write-Host "No se encontro URL. Abri el Historial de Deseos en el juego primero." -ForegroundColor Yellow }'
].join('\n');

function openGachaImportModal(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  $('modal-gacha-title').textContent = `Importar Pity · ${acc?.name || ''}`;
  $('gacha-account-id').value = accountId;
  $('gacha-ps-command').textContent = GACHA_POWERSHELL_CMD;
  $('gacha-url-input').value = '';
  $('gacha-full-sync').checked = false;
  $('gacha-status-msg').classList.add('hidden');
  $('modal-gacha-import').showModal();
}

$('btn-copy-ps').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(GACHA_POWERSHELL_CMD);
    showToast('Comando de PowerShell copiado');
  } catch {
    showToast('No se pudo copiar automáticamente; seleccionalo manualmente');
  }
});

$('form-gacha-import').addEventListener('submit', async (e) => {
  e.preventDefault();
  const account_id = $('gacha-account-id').value;
  const gacha_url = $('gacha-url-input').value.trim();
  const full_sync = $('gacha-full-sync').checked;

  const submitBtn = $('btn-gacha-submit');
  const statusEl = $('gacha-status-msg');
  const orig = submitBtn.textContent;

  submitBtn.disabled = true;
  submitBtn.textContent = 'Importando historial...';
  statusEl.textContent = 'Consultando los 4 banners con pausas de seguridad. Esto puede tardar entre 5 y 25 segundos...';
  statusEl.classList.remove('hidden');

  const { data, error } = await supabase.functions.invoke('gacha-sync', {
    body: { account_id, gacha_url, full_sync }
  });

  submitBtn.disabled = false;
  submitBtn.textContent = orig;

  if (error || data?.error) {
    statusEl.textContent = `Error: ${error?.message || data?.error}`;
    return;
  }

  state.wishHistoryCache.delete(account_id);
  $('modal-gacha-import').close();
  showToast(`Historial importado: ${data.new_wishes} tiradas nuevas · Pity actualizado`);
  await loadAllData();
});

// ============================================================================
// MÓDULO HISTORIAL: ESTADÍSTICAS ESTILO PAIMON.MOE + TIMELINE CRONOLÓGICO
// ============================================================================
const BANNER_META = [
  { group: 'character', title: 'Promocional de Personaje', maxPity: 90, has5050: true },
  { group: 'weapon', title: 'Banner de Armas', maxPity: 80, has5050: false },
  { group: 'standard', title: 'Banner Permanente', maxPity: 90, has5050: false },
  { group: 'chronicled', title: 'Banner Recopilatorio', maxPity: 90, has5050: false }
];

const BANNER_LABEL_MAP = {
  character: 'Promocional',
  weapon: 'Armas',
  standard: 'Permanente',
  chronicled: 'Recopilatorio',
  novice: 'Principiante'
};

const STANDARD_5STAR_SET = new Set([
  'diluc', 'jean', 'mona', 'qiqi', 'keqing', 'tighnari', 'dehya', 'yumemizuki mizuki', 'yumemizuki'
]);

function getPityLuckClass(pity, maxPity = 90) {
  const highThreshold = maxPity === 80 ? 63 : 70;
  const midThreshold = maxPity === 80 ? 35 : 40;
  if (pity >= highThreshold) return 'pity-luck-high';
  if (pity >= midThreshold) return 'pity-luck-mid';
  return 'pity-luck-good';
}

function syncHistoryAccountSelector() {
  const sel = $('history-account-select');
  if (!sel) return;
  if (state.accounts.length === 0) {
    sel.innerHTML = `<option value="">Sin cuentas</option>`;
    state.historyAccountId = '';
    return;
  }
  sel.innerHTML = state.accounts
    .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
    .join('');

  if (!state.historyAccountId || !state.accounts.some((a) => a.id === state.historyAccountId)) {
    state.historyAccountId = state.accounts[0].id;
  }
  sel.value = state.historyAccountId;
}

async function fetchWishHistoryForAccount(accountId) {
  if (state.wishHistoryCache.has(accountId)) {
    return state.wishHistoryCache.get(accountId);
  }

  const allRows = [];
  const pageSize = 1000;
  let from = 0;

  while (from < 10000) {
    const { data, error } = await supabase
      .from('wish_history')
      .select('wish_id, gacha_type, banner_group, item_name, item_type, rarity, wished_at')
      .eq('account_id', accountId)
      .order('wish_id', { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) {
      showToast(`Error cargando historial: ${error.message}`);
      break;
    }
    if (!data || data.length === 0) break;
    allRows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  // Calcular pity exacto cronológicamente (más antiguo -> más nuevo) por cada banner_group
  const pity5ByBanner = new Map();
  const pity4ByBanner = new Map();
  const enriched = allRows.map((row, idx) => {
    const g = row.banner_group;
    const p5 = (pity5ByBanner.get(g) || 0) + 1;
    const p4 = (pity4ByBanner.get(g) || 0) + 1;

    let displayPity = p5;
    if (row.rarity === 5) {
      pity5ByBanner.set(g, 0);
      displayPity = p5;
    } else {
      pity5ByBanner.set(g, p5);
    }

    if (row.rarity === 4) {
      pity4ByBanner.set(g, 0);
      displayPity = p4;
    } else if (row.rarity === 3) {
      pity4ByBanner.set(g, p4);
      displayPity = p5;
    }

    return {
      ...row,
      seq: idx + 1,
      pity5: p5,
      pity4: p4,
      displayPity
    };
  });

  state.wishHistoryCache.set(accountId, enriched);
  return enriched;
}

function computeBannerStats(rows, meta) {
  const bannerRows = rows.filter((r) => r.banner_group === meta.group);
  const total = bannerRows.length;
  if (total === 0) return null;

  const fiveStars = [];
  const fourStars = [];
  const fourChars = [];
  const fourWeapons = [];

  let p5 = 0;
  let p4 = 0;
  let fiftyFiftyTotal = 0;
  let fiftyFiftyWins = 0;
  let isGuaranteedNext = false;

  for (const r of bannerRows) {
    p5++;
    p4++;
    if (r.rarity === 5) {
      const isStandard = STANDARD_5STAR_SET.has(r.item_name.trim().toLowerCase());
      let was5050Loss = false;
      if (meta.has5050) {
        if (!isGuaranteedNext) {
          fiftyFiftyTotal++;
          if (!isStandard) {
            fiftyFiftyWins++;
          } else {
            was5050Loss = true;
          }
        }
        isGuaranteedNext = isStandard;
      }
      fiveStars.push({ name: r.item_name, pity: p5, isStandardLoss: was5050Loss });
      p5 = 0;
    } else if (r.rarity === 4) {
      fourStars.push(p4);
      if (r.item_type === 'Character') fourChars.push(p4);
      else fourWeapons.push(p4);
      p4 = 0;
    }
  }

  const avg = (arr) => (arr.length ? (arr.reduce((s, n) => s + n, 0) / arr.length).toFixed(2) : '—');
  const pct = (n) => (total ? `${((n / total) * 100).toFixed(2)}%` : '0%');

  return {
    meta,
    total,
    currentPity5: p5,
    currentPity4: p4,
    fiveStars,
    fiveAvg: avg(fiveStars.map((x) => x.pity)),
    fivePct: pct(fiveStars.length),
    fiftyFiftyWins,
    fiftyFiftyTotal,
    fiftyFiftyPct: fiftyFiftyTotal ? `${((fiftyFiftyWins / fiftyFiftyTotal) * 100).toFixed(2)}%` : '—',
    fourCount: fourStars.length,
    fourPct: pct(fourStars.length),
    fourAvg: avg(fourStars),
    fourCharCount: fourChars.length,
    fourCharPct: pct(fourChars.length),
    fourCharAvg: avg(fourChars),
    fourWepCount: fourWeapons.length,
    fourWepPct: pct(fourWeapons.length),
    fourWepAvg: avg(fourWeapons)
  };
}

function renderBannerStatCard(s) {
  const pillsHtml = s.fiveStars.length
    ? s.fiveStars
        .slice()
        .reverse()
        .map(
          (item) => `
          <span class="five-star-pill ${item.isStandardLoss ? 'standard-loss' : ''}">
            <span>${escapeHtml(item.name)}</span>
            <span class="${getPityLuckClass(item.pity, s.meta.maxPity)}">${item.pity}</span>
          </span>
        `
        )
        .join('')
    : `<span class="small muted">Aún no hay 5★ registrados en este banner.</span>`;

  return `
    <article class="banner-stat-card">
      <div class="banner-stat-head">
        <h3>${escapeHtml(s.meta.title)}</h3>
        <span class="small muted">${s.total} tiradas · Pity ${s.currentPity5}/${s.meta.maxPity}</span>
      </div>

      <table class="banner-stat-table">
        <thead>
          <tr>
            <th>Rareza</th>
            <th>Total</th>
            <th>%</th>
            <th>Pity AVG</th>
          </tr>
        </thead>
        <tbody>
          <tr class="row-5star">
            <td>5 ★</td>
            <td>${s.fiveStars.length}</td>
            <td>${s.fivePct}</td>
            <td>${s.fiveAvg}</td>
          </tr>
          ${
            s.meta.has5050 && s.fiftyFiftyTotal > 0
              ? `
            <tr class="row-5star-sub">
              <td class="stat-indent">↳ Ganados 50/50</td>
              <td>${s.fiftyFiftyWins}</td>
              <td>${s.fiftyFiftyPct}</td>
              <td></td>
            </tr>
          `
              : ''
          }
          <tr class="row-4star">
            <td>4 ★</td>
            <td>${s.fourCount}</td>
            <td>${s.fourPct}</td>
            <td>${s.fourAvg}</td>
          </tr>
          <tr class="row-4star-sub">
            <td class="stat-indent">↳ Personajes</td>
            <td>${s.fourCharCount}</td>
            <td>${s.fourCharPct}</td>
            <td>${s.fourCharAvg}</td>
          </tr>
          <tr class="row-4star-sub">
            <td class="stat-indent">↳ Armas</td>
            <td>${s.fourWepCount}</td>
            <td>${s.fourWepPct}</td>
            <td>${s.fourWepAvg}</td>
          </tr>
        </tbody>
      </table>

      <div class="five-star-pills">${pillsHtml}</div>
    </article>
  `;
}

async function renderHistoryModule() {
  syncHistoryAccountSelector();
  const accountId = state.historyAccountId;

  if (!accountId) {
    $('history-stats-grid').innerHTML = '';
    $('history-list-wrap').innerHTML = `<div class="empty-state">Creá una cuenta en <strong>Cuentas</strong> para empezar a importar tu historial.</div>`;
    $('history-load-more-wrap').classList.add('hidden');
    return;
  }

  $('history-list-wrap').innerHTML = `<div class="empty-state">Cargando historial de tiradas...</div>`;
  const allRows = await fetchWishHistoryForAccount(accountId);

  // 1. Renderizar tarjetas de estadísticas por banner estilo Paimon.moe
  const statCards = BANNER_META.map((m) => computeBannerStats(allRows, m)).filter(Boolean);
  $('history-stats-grid').innerHTML = statCards.length
    ? statCards.map((s) => renderBannerStatCard(s)).join('')
    : `
      <div class="empty-state" style="grid-column: 1 / -1;">
        Esta cuenta todavía no tiene tiradas importadas. Tocá <strong>↻ Importar historial</strong> arriba para traer tus deseos desde Genshin.
      </div>
    `;

  // 2. Filtrar y ordenar historial cronológico
  const search = state.filters.historySearch.trim().toLowerCase();
  let filtered = allRows.filter((r) => {
    if (state.filters.historyBanner !== 'all' && r.banner_group !== state.filters.historyBanner) return false;
    if (state.filters.historyRarity !== 'all' && String(r.rarity) !== state.filters.historyRarity) return false;
    if (state.filters.historyType !== 'all' && r.item_type !== state.filters.historyType) return false;
    if (search && !r.item_name.toLowerCase().includes(search)) return false;
    return true;
  });

  if (state.filters.historySort === 'newest') {
    filtered = filtered.slice().reverse();
  } else if (state.filters.historySort === 'pity_desc') {
    filtered = filtered.slice().sort((a, b) => b.displayPity - a.displayPity);
  }

  $('history-count-badge').textContent = `${filtered.length} de ${allRows.length} tiradas`;

  if (filtered.length === 0) {
    $('history-list-wrap').innerHTML = `<div class="empty-state">No hay tiradas que coincidan con los filtros seleccionados.</div>`;
    $('history-load-more-wrap').classList.add('hidden');
    return;
  }

  const slice = filtered.slice(0, state.historyVisibleLimit);
  const rowsHtml = slice
    .map((r) => {
      const dateStr = new Date(r.wished_at).toLocaleString('es-AR', {
        day: '2-digit',
        month: '2-digit',
        year: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
      const maxPity = r.banner_group === 'weapon' ? 80 : 90;
      const pityCell =
        r.rarity === 5
          ? `<span class="${getPityLuckClass(r.displayPity, maxPity)}">${r.displayPity}</span>`
          : r.rarity === 4
            ? `<span style="color:var(--electro)">${r.displayPity}</span>`
            : `<span class="muted">${r.displayPity}</span>`;

      return `
        <tr class="wish-row-${r.rarity}">
          <td class="muted">${dateStr}</td>
          <td class="wish-name-${r.rarity}">${escapeHtml(r.item_name)}</td>
          <td>${'★'.repeat(r.rarity)}</td>
          <td>${escapeHtml(BANNER_LABEL_MAP[r.banner_group] || r.banner_group)}</td>
          <td class="muted">${r.item_type === 'Character' ? 'Personaje' : 'Arma'}</td>
          <td>${pityCell}</td>
        </tr>
      `;
    })
    .join('');

  $('history-list-wrap').innerHTML = `
    <table class="matrix-table">
      <thead>
        <tr>
          <th>Fecha</th>
          <th>Nombre</th>
          <th>Rareza</th>
          <th>Banner</th>
          <th>Tipo</th>
          <th>Pity</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;

  $('history-load-more-wrap').classList.toggle('hidden', filtered.length <= state.historyVisibleLimit);
}

// Listeners de Historial
$('history-account-select').addEventListener('change', (e) => {
  state.historyAccountId = e.target.value;
  state.historyVisibleLimit = 100;
  renderHistoryModule();
});

$('btn-history-import').addEventListener('click', () => {
  if (!state.historyAccountId) {
    return showToast('Creá una cuenta primero en el módulo Cuentas.');
  }
  openGachaImportModal(state.historyAccountId);
});

$('history-search').addEventListener('input', (e) => {
  state.filters.historySearch = e.target.value;
  state.historyVisibleLimit = 100;
  renderHistoryModule();
});

$('history-banner-filter').addEventListener('change', (e) => {
  state.filters.historyBanner = e.target.value;
  state.historyVisibleLimit = 100;
  renderHistoryModule();
});

$('history-rarity-filter').addEventListener('change', (e) => {
  state.filters.historyRarity = e.target.value;
  state.historyVisibleLimit = 100;
  renderHistoryModule();
});

$('history-type-filter').addEventListener('change', (e) => {
  state.filters.historyType = e.target.value;
  state.historyVisibleLimit = 100;
  renderHistoryModule();
});

$('history-sort-filter').addEventListener('change', (e) => {
  state.filters.historySort = e.target.value;
  state.historyVisibleLimit = 100;
  renderHistoryModule();
});

$('btn-history-load-more').addEventListener('click', () => {
  state.historyVisibleLimit += 100;
  renderHistoryModule();
});

// ============================================================================
// MÓDULO DIARIO DEL VIAJERO (PERSISTIDO EN SUPABASE + SYNC MANUAL HOYOLAB)
// ============================================================================
const MONTH_NAMES_ES = [
  '', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

const DIARY_BAR_COLORS = [
  '#e6c278', '#4ea8f5', '#5fd6b5', '#b884f5', '#f27457', '#8bd450', '#8ce0f5'
];

function formatNumberEs(n) {
  return Number(n || 0).toLocaleString('es-AR');
}

function getDiaryKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function syncDiaryAccountSelector() {
  const sel = $('diary-account-select');
  if (!sel) return;

  // Mostrar cuentas que tengan HoYoLAB configurado O meses archivados en Supabase
  const eligible = state.accounts.filter(
    (a) =>
      (a.uid && state.syncStatusMap.get(a.id)?.has_hoyolab_credentials) ||
      (state.diaryCache.get(a.id)?.length || 0) > 0
  );

  if (eligible.length === 0) {
    sel.innerHTML = `<option value="">Sin cuentas disponibles</option>`;
    state.diaryAccountId = '';
    return;
  }

  sel.innerHTML = eligible
    .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
    .join('');

  if (!state.diaryAccountId || !eligible.some((a) => a.id === state.diaryAccountId)) {
    state.diaryAccountId = eligible[0].id;
  }
  sel.value = state.diaryAccountId;
}

function renderDiaryModule() {
  syncDiaryAccountSelector();
  const container = $('diary-content');
  const monthSel = $('diary-month-select');

  if (!state.diaryAccountId) {
    monthSel.innerHTML = `<option value="0">Mes actual</option>`;
    container.innerHTML = `
      <div class="empty-state">
        Configurá UID y cookies de HoYoLAB en alguna cuenta desde <strong>Cuentas</strong> para consultar y archivar tu Diario del Viajero.
      </div>
    `;
    return;
  }

  const savedRows = state.diaryCache.get(state.diaryAccountId) || [];
  const rowByKey = new Map(savedRows.map((r) => [getDiaryKey(r.year, r.month), r]));

  // Construir lista de opciones: todos los meses guardados en Supabase + meses recientes de HoYoLAB aún sin archivar
  const now = new Date();
  const currM = now.getMonth() + 1;
  const currY = now.getFullYear();

  const optionMap = new Map();
  for (const r of savedRows) {
    const k = getDiaryKey(r.year, r.month);
    optionMap.set(k, {
      key: k,
      year: r.year,
      month: r.month,
      saved: true,
      label: `${MONTH_NAMES_ES[r.month] || `Mes ${r.month}`} ${r.year}`
    });
  }

  // Asegurar que los últimos 3 meses (los que HoYoLAB permite consultar) siempre aparezcan disponibles
  for (let offset = 0; offset < 3; offset++) {
    let m = currM - offset;
    let y = currY;
    if (m <= 0) {
      m += 12;
      y -= 1;
    }
    const k = getDiaryKey(y, m);
    if (!optionMap.has(k)) {
      optionMap.set(k, {
        key: k,
        year: y,
        month: m,
        saved: false,
        label: `${MONTH_NAMES_ES[m]} ${y} (sin archivar)`
      });
    }
  }

  const options = Array.from(optionMap.values()).sort((a, b) =>
    b.year !== a.year ? b.year - a.year : b.month - a.month
  );

  monthSel.innerHTML = options
    .map((o) => `<option value="${o.key}">${escapeHtml(o.label)}</option>`)
    .join('');

  if (!state.diaryMonth || !optionMap.has(String(state.diaryMonth))) {
    // Seleccionar el mes guardado más reciente si existe, si no el mes actual
    state.diaryMonth = savedRows.length
      ? getDiaryKey(savedRows[0].year, savedRows[0].month)
      : options[0].key;
  }
  monthSel.value = String(state.diaryMonth);

  const selectedOpt = optionMap.get(String(state.diaryMonth));
  const row = rowByKey.get(String(state.diaryMonth));

  // Total acumulado histórico guardado en Supabase para esta cuenta
  const archivedTotalPrimos = savedRows.reduce((s, r) => s + Number(r.month_primogems || 0), 0);

  if (!row) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>${escapeHtml(selectedOpt?.label || 'Este mes')}</strong> todavía no está archivado en Supabase.
        Tocá <strong>↻ Consultar Diario</strong> para traerlo de HoYoLAB y guardarlo para siempre.
      </div>
    `;
    return;
  }

  const groups = Array.isArray(row.group_by)
    ? row.group_by.slice().sort((a, b) => (b.num || 0) - (a.num || 0))
    : [];

  const monthPrimos = Number(row.month_primogems || 0);
  const monthWishes = (monthPrimos / 160).toFixed(1);
  const dayPrimos = Number(row.day_primogems || 0);

  const primoRate = Number(row.primogems_rate ?? 0);
  const moraRate = Number(row.mora_rate ?? 0);

  const formatRate = (rate) => {
    if (!rate) return '<span class="muted">Sin cambio vs. mes anterior</span>';
    const cls = rate > 0 ? 'diary-rate-up' : 'diary-rate-down';
    const sign = rate > 0 ? '+' : '';
    return `<span class="${cls}">${sign}${rate}%</span> <span class="muted">vs. mes anterior</span>`;
  };

  const sourcesHtml = groups.length
    ? groups
        .map((g, idx) => {
          const color = DIARY_BAR_COLORS[idx % DIARY_BAR_COLORS.length];
          const pct = Math.max(0, Math.min(100, Number(g.percent || 0)));
          return `
            <div class="diary-source-row">
              <div class="diary-source-top">
                <span>${escapeHtml(g.action || 'Otros')}</span>
                <span><strong>${formatNumberEs(g.num)}</strong> <span class="muted">(${pct}%)</span></span>
              </div>
              <div class="diary-source-bar">
                <div class="diary-source-fill" style="width:${pct}%; background:${color};"></div>
              </div>
            </div>
          `;
        })
        .join('')
    : `<div class="small muted">Sin ingresos de protogemas registrados en este mes.</div>`;

  const syncedLabel = row.synced_at
    ? new Date(row.synced_at).toLocaleString('es-AR', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    : '—';

  const monthTitle = `${MONTH_NAMES_ES[row.month] || `Mes ${row.month}`} ${row.year}`;

  container.innerHTML = `
    <div class="summary-grid">
      <div class="summary-card">
        <div class="summary-label">Meses archivados</div>
        <div class="summary-value">${savedRows.length}</div>
      </div>
      <div class="summary-card">
        <div class="summary-label">Histórico guardado</div>
        <div class="summary-value">${formatNumberEs(archivedTotalPrimos)}</div>
        <div class="summary-foot">≈ ${(archivedTotalPrimos / 160).toFixed(1)} deseos totales</div>
      </div>
      <div class="summary-card">
        <div class="summary-label">Última actualización</div>
        <div class="summary-value" style="font-size:1.02rem; margin-top:8px;">${escapeHtml(syncedLabel)}</div>
      </div>
    </div>

    <div class="diary-grid">
      <article class="diary-card">
        <h3>Resumen del último día consultado</h3>
        <div class="diary-kpi-row">
          <div class="diary-kpi-box">
            <div class="summary-label">Protogemas del día</div>
            <div class="diary-kpi-num">${formatNumberEs(dayPrimos)}</div>
            <div class="small muted">≈ ${(dayPrimos / 160).toFixed(2)} deseos</div>
          </div>
          <div class="diary-kpi-box">
            <div class="summary-label">Mora del día</div>
            <div class="diary-kpi-num" style="color:var(--text)">${formatNumberEs(row.day_mora)}</div>
          </div>
        </div>
      </article>

      <article class="diary-card">
        <h3>Total de ${escapeHtml(monthTitle)}</h3>
        <div class="diary-kpi-row">
          <div class="diary-kpi-box">
            <div class="summary-label">Protogemas del mes</div>
            <div class="diary-kpi-num">${formatNumberEs(monthPrimos)}</div>
            <div class="small muted">≈ ${monthWishes} deseos · ${formatRate(primoRate)}</div>
          </div>
          <div class="diary-kpi-box">
            <div class="summary-label">Mora del mes</div>
            <div class="diary-kpi-num" style="color:var(--text)">${formatNumberEs(row.month_mora)}</div>
            <div class="small muted">${formatRate(moraRate)}</div>
          </div>
        </div>
      </article>

      <article class="diary-card diary-card-full">
        <h3>Desglose de ingresos de protogemas (${escapeHtml(monthTitle)})</h3>
        <div class="diary-sources-list">${sourcesHtml}</div>
      </article>
    </div>
  `;
}

async function fetchDiaryFromHoyolab() {
  if (!state.diaryAccountId) {
    return showToast('Configurá UID y cookies de HoYoLAB en una cuenta primero.');
  }

  const selectedKey = String(state.diaryMonth || '');
  const parts = selectedKey.split('-');
  const monthNum = parts.length === 2 ? Number(parts[1]) : 0;

  const btn = $('btn-diary-sync');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Consultando...';

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: {
      account_id: state.diaryAccountId,
      mode: 'diary',
      month: monthNum
    }
  });

  btn.disabled = false;
  btn.textContent = orig;

  if (error || data?.error || !data?.diary) {
    let msg = data?.error || error?.message || 'No se pudo consultar el Diario del Viajero';
    if (error?.context && typeof error.context.json === 'function') {
      try {
        const body = await error.context.json();
        if (body?.error) msg = body.error;
      } catch {
        // ignorar si no es JSON
      }
    }
    showToast(msg);
    return;
  }

  if (data.saved_year && data.saved_month) {
    state.diaryMonth = getDiaryKey(data.saved_year, data.saved_month);
  }
  await loadAllData();
  showToast('Diario del Viajero guardado en Supabase');
}

$('diary-account-select').addEventListener('change', (e) => {
  state.diaryAccountId = e.target.value;
  state.diaryMonth = '';
  renderDiaryModule();
});

$('diary-month-select').addEventListener('change', (e) => {
  state.diaryMonth = e.target.value;
  renderDiaryModule();
});

$('btn-diary-sync').addEventListener('click', () => {
  fetchDiaryFromHoyolab();
});


// ============================================================================
// MODAL RECURSOS RÁPIDOS: CARGA MANUAL + ESCANEO POR CÁMARA (OCR POR ÍCONOS)
// ============================================================================
let tesseractLoaderPromise = null;

function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoaderPromise) {
    tesseractLoaderPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => reject(new Error('No se pudo cargar el motor OCR'));
      document.head.appendChild(s);
    });
  }
  return tesseractLoaderPromise;
}

function switchResourcesTab(tab) {
  document.querySelectorAll('[data-res-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.resTab === tab);
  });
  $('res-camera-panel').classList.toggle('hidden', tab !== 'camera');
}

function updateResourcesPreview() {
  const primos = Math.max(0, parseOptionalInt($('res-primos').value) ?? 0);
  const genesis = Math.max(0, parseOptionalInt($('res-genesis').value) ?? 0);
  const intertwined = Math.max(0, parseOptionalInt($('res-intertwined').value) ?? 0);
  const combined = primos + genesis;
  const totalWishes = Math.floor(combined / 160) + intertwined;
  const remainder = combined % 160;

  $('res-total-wishes').textContent = String(totalWishes);
  $('res-remainder').textContent = `${remainder} / 160`;
}

let tesseractWorkerPromise = null;
let scannedPhotosCount = 0;
let accumulatedOcrValues = [];

async function getOcrWorker() {
  if (!tesseractWorkerPromise) {
    tesseractWorkerPromise = (async () => {
      const Tesseract = await loadTesseract();
      const worker = await Tesseract.createWorker('eng');
      await worker.setParameters({
        tessedit_char_whitelist: '0123456789,',
        tessedit_pageseg_mode: '11' // Sparse text: ideal para números aislados en HUD
      });
      return worker;
    })();
  }
  return tesseractWorkerPromise;
}

function openResourcesModal(accountId, mode = 'manual') {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;

  scannedPhotosCount = 0;
  accumulatedOcrValues = [];

  $('modal-resources-title').textContent = `Recursos · ${acc.name}`;
  $('res-account-id').value = acc.id;
  $('res-primos').value = acc.primogems ?? 0;
  $('res-genesis').value = acc.genesis_crystals ?? 0;
  $('res-intertwined').value = acc.intertwined_fates ?? 0;
  $('res-acquaint').value = acc.acquaint_fates ?? 0;
  $('res-scan-preset').value = 'auto';

  $('res-camera-preview-wrap').classList.add('hidden');
  $('res-ocr-status').classList.add('hidden');
  $('res-ocr-chips').classList.add('hidden');
  $('res-ocr-chips').innerHTML = '';
  $('res-camera-input').value = '';
  $('res-gallery-input').value = '';

  switchResourcesTab(mode);
  updateResourcesPreview();
  $('modal-resources').showModal();
}

document.querySelectorAll('[data-res-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchResourcesTab(btn.dataset.resTab));
});

['res-primos', 'res-genesis', 'res-intertwined', 'res-acquaint'].forEach((id) => {
  $(id).addEventListener('input', updateResourcesPreview);
});

document.querySelectorAll('[data-delta-primos]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const delta = Number(btn.dataset.deltaPrimos);
    const curr = parseOptionalInt($('res-primos').value) ?? 0;
    $('res-primos').value = String(Math.max(0, curr + delta));
    updateResourcesPreview();
  });
});

document.querySelectorAll('[data-delta-fates]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const delta = Number(btn.dataset.deltaFates);
    const curr = parseOptionalInt($('res-intertwined').value) ?? 0;
    $('res-intertwined').value = String(Math.max(0, curr + delta));
    updateResourcesPreview();
  });
});

// Convertir RGB a HSV para clasificar el ícono a la izquierda de cada número detectado
function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

// Convierte el texto blanco brillante del HUD de Genshin en texto negro nítido sobre fondo blanco
function buildInvertedOcrCanvas(srcCanvas) {
  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = srcCanvas.width;
  ocrCanvas.height = srcCanvas.height;
  const octx = ocrCanvas.getContext('2d', { willReadFrequently: true });
  octx.drawImage(srcCanvas, 0, 0);

  const imgData = octx.getImageData(0, 0, ocrCanvas.width, ocrCanvas.height);
  const d = imgData.data;

  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC === 0 ? 0 : (maxC - minC) / maxC;

    // Los dígitos del HUD son blancos/casi blancos (alta luminancia y baja saturación)
    let out = 255;
    if (lum >= 175 && sat <= 0.35) {
      out = 0;
    } else if (lum >= 145 && sat <= 0.32) {
      // Transición suave para mantener bordes antialias nítidos
      out = Math.round(((175 - lum) / 30) * 255);
    }
    d[i] = out;
    d[i + 1] = out;
    d[i + 2] = out;
  }

  octx.putImageData(imgData, 0, 0);
  return ocrCanvas;
}

function classifyIconPatch(ctx, bbox) {
  const hBox = Math.max(14, bbox.y1 - bbox.y0);
  const patchW = Math.round(hBox * 1.9);
  const patchX = Math.max(0, Math.round(bbox.x0 - patchW - hBox * 0.15));
  const patchY = Math.max(0, Math.round(bbox.y0 - hBox * 0.4));
  const patchH = Math.min(ctx.canvas.height - patchY, Math.round(hBox * 1.8));
  const safeW = Math.min(ctx.canvas.width - patchX, patchW);

  if (safeW < 6 || patchH < 6) return 'unknown';

  const imgData = ctx.getImageData(patchX, patchY, safeW, patchH).data;
  const totalPx = safeW * patchH;
  let pinkPixels = 0;
  let cyanPixels = 0;
  let brightWhitePixels = 0;

  for (let i = 0; i < imgData.length; i += 4) {
    const { h, s, v } = rgbToHsv(imgData[i], imgData[i + 1], imgData[i + 2]);
    if (v < 0.38) continue;
    // Destino Entrelazado es el único ícono con rosa/magenta/violeta
    if (s > 0.18 && (h >= 255 || h <= 18)) {
      pinkPixels++;
    } else if (s > 0.28 && h >= 175 && h <= 232) {
      cyanPixels++;
    } else if (v > 0.78 && s <= 0.26) {
      brightWhitePixels++;
    }
  }

  if (pinkPixels >= Math.max(6, totalPx * 0.012)) return 'intertwined';
  if (cyanPixels >= Math.max(12, totalPx * 0.03) && cyanPixels > brightWhitePixels) return 'cyan_icon';
  if (brightWhitePixels >= Math.max(10, totalPx * 0.02)) return 'primogems';
  return 'unknown';
}

function renderAccumulatedOcrChips() {
  const chipsEl = $('res-ocr-chips');
  if (accumulatedOcrValues.length === 0) {
    chipsEl.classList.add('hidden');
    return;
  }
  const unique = [...new Set(accumulatedOcrValues)];
  chipsEl.innerHTML =
    `<span class="small muted">Detectados (${scannedPhotosCount} ${scannedPhotosCount === 1 ? 'foto' : 'fotos'}):</span> ` +
    unique
      .map(
        (v) =>
          `<button type="button" class="pill" data-apply-ocr-val="${v}" title="Tocá para asignar al campo seleccionado">${v.toLocaleString('es-AR')}</button>`
      )
      .join('');
  chipsEl.classList.remove('hidden');
}

async function processCameraFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (files.length === 0) return;

  const statusEl = $('res-ocr-status');
  const canvas = $('res-camera-canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const preset = $('res-scan-preset').value;

  statusEl.textContent = 'Preparando motor OCR (solo la primera vez tarda unos segundos)...';
  statusEl.classList.remove('hidden');

  try {
    const worker = await getOcrWorker();

    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx];
      const imgUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = imgUrl;
        });

        const maxW = 1400;
        const scale = Math.min(1, maxW / img.width);
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        $('res-camera-preview-wrap').classList.remove('hidden');

        statusEl.textContent =
          files.length > 1
            ? `Analizando foto ${idx + 1} de ${files.length}...`
            : 'Analizando números e íconos en pantalla...';

        // Preprocesar imagen a alto contraste (blanco->negro sobre fondo blanco)
        const ocrCanvas = buildInvertedOcrCanvas(canvas);
        const result = await worker.recognize(ocrCanvas);

        const words = (result?.data?.words || [])
          .map((w) => {
            const clean = String(w.text || '').replace(/[^\d]/g, '');
            const hBox = w.bbox ? w.bbox.y1 - w.bbox.y0 : 0;
            if (!clean || hBox < 10 || (w.confidence ?? 0) < 42) return null;
            const val = Number.parseInt(clean, 10);
            if (Number.isNaN(val) || val > 9999999) return null;
            return {
              value: val,
              confidence: w.confidence ?? 0,
              bbox: w.bbox,
              cy: (w.bbox.y0 + w.bbox.y1) / 2,
              h: hBox,
              iconKind: classifyIconPatch(ctx, w.bbox)
            };
          })
          .filter(Boolean)
          .sort((a, b) => a.bbox.x0 - b.bbox.x0);

        scannedPhotosCount++;
        words.forEach((w) => accumulatedOcrValues.push(w.value));

        if (words.length === 0) continue;

        // Agrupar tokens que están en la misma fila horizontal (la barra superior de recursos)
        const hudWords = words.slice().sort((a, b) => a.bbox.x0 - b.bbox.x0);

        let detectedPrimos = null;
        let detectedGenesis = null;
        let detectedIntertwined = null;
        let detectedAcquaint = null;

        if (preset === 'genesis_only') {
          const best = hudWords.slice().sort((a, b) => b.confidence - a.confidence)[0];
          if (best) detectedGenesis = best.value;
        } else if (preset === 'wish_promotional') {
          if (hudWords.length >= 2) {
            detectedPrimos = hudWords[0].value;
            detectedIntertwined = hudWords[hudWords.length - 1].value;
          } else if (hudWords.length === 1) {
            detectedPrimos = hudWords[0].value;
          }
        } else if (preset === 'wish_standard') {
          if (hudWords.length >= 2) {
            detectedPrimos = hudWords[0].value;
            detectedAcquaint = hudWords[hudWords.length - 1].value;
          } else if (hudWords.length === 1) {
            detectedPrimos = hudWords[0].value;
          }
        } else if (preset === 'shop') {
          if (hudWords.length >= 2) {
            detectedGenesis = hudWords[0].value;
            detectedPrimos = hudWords[hudWords.length - 1].value;
          } else if (hudWords.length === 1) {
            detectedGenesis = hudWords[0].value;
          }
        } else {
          // MODO AUTOMÁTICO (por íconos + orden izquierda->derecha)
          const pinkToken = hudWords.find((w) => w.iconKind === 'intertwined');
          if (pinkToken) {
            detectedIntertwined = pinkToken.value;
            const leftOfPink = hudWords.find(
              (w) => w !== pinkToken && w.bbox.x0 < pinkToken.bbox.x0 && Math.abs(w.cy - pinkToken.cy) < Math.max(w.h, pinkToken.h) * 2
            );
            if (leftOfPink) detectedPrimos = leftOfPink.value;
          }

          for (const w of hudWords) {
            if (w.value === detectedIntertwined || w.value === detectedPrimos) continue;
            if (w.iconKind === 'primogems' && detectedPrimos === null) {
              detectedPrimos = w.value;
            } else if (w.iconKind === 'cyan_icon') {
              if (detectedPrimos === null && detectedGenesis === null) {
                detectedGenesis = w.value;
              } else if (detectedAcquaint === null && detectedIntertwined === null) {
                detectedAcquaint = w.value;
              }
            }
          }

          // Si hay exactamente 2 números en la misma fila y uno no clasificó:
          if (detectedPrimos === null && detectedIntertwined === null && hudWords.length === 2) {
            detectedPrimos = hudWords[0].value;
            detectedIntertwined = hudWords[1].value;
          } else if (detectedPrimos === null && hudWords.length === 1) {
            if (hudWords[0].iconKind === 'cyan_icon') detectedGenesis = hudWords[0].value;
            else detectedPrimos = hudWords[0].value;
          }
        }

        // Solo actualizar los campos detectados en ESTA foto (sin borrar lo cargado en fotos anteriores)
        if (detectedPrimos !== null) $('res-primos').value = String(detectedPrimos);
        if (detectedGenesis !== null) $('res-genesis').value = String(detectedGenesis);
        if (detectedIntertwined !== null) $('res-intertwined').value = String(detectedIntertwined);
        if (detectedAcquaint !== null) $('res-acquaint').value = String(detectedAcquaint);
      } finally {
        URL.revokeObjectURL(imgUrl);
      }
    }

    updateResourcesPreview();
    renderAccumulatedOcrChips();

    statusEl.textContent =
      accumulatedOcrValues.length > 0
        ? `¡Listo! (${scannedPhotosCount} ${scannedPhotosCount === 1 ? 'foto escaneada' : 'fotos escaneadas'}). Podés agregar otra foto (ej. Tienda para Génesis) o tocar Guardar recursos.`
        : 'No se detectaron números claros. Acercá un poco más la cámara a la barra de recursos e intentá de nuevo.';
  } catch (err) {
    statusEl.textContent = `Error al escanear: ${err instanceof Error ? err.message : 'Intentá con otra foto'}`;
  } finally {
    // Limpiar los inputs para permitir sacar otra foto inmediatamente
    $('res-camera-input').value = '';
    $('res-gallery-input').value = '';
  }
}

$('res-camera-input').addEventListener('change', (e) => processCameraFiles(e.target.files));
$('res-gallery-input').addEventListener('change', (e) => processCameraFiles(e.target.files));

// Permitir tocar cualquier chip de número detectado para pegarlo en el campo enfocado (o Protogemas por defecto)
let lastFocusedResInput = $('res-primos');
['res-primos', 'res-genesis', 'res-intertwined', 'res-acquaint'].forEach((id) => {
  $(id).addEventListener('focus', () => {
    lastFocusedResInput = $(id);
  });
});

$('res-ocr-chips').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-apply-ocr-val]');
  if (!btn || !lastFocusedResInput) return;
  lastFocusedResInput.value = btn.dataset.applyOcrVal;
  updateResourcesPreview();
  showToast(`Valor ${btn.dataset.applyOcrVal} asignado`);
});

$('form-resources').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('res-account-id').value;
  const primogems = Math.max(0, parseOptionalInt($('res-primos').value) ?? 0);
  const genesis_crystals = Math.max(0, parseOptionalInt($('res-genesis').value) ?? 0);
  const intertwined_fates = Math.max(0, parseOptionalInt($('res-intertwined').value) ?? 0);
  const acquaint_fates = Math.max(0, parseOptionalInt($('res-acquaint').value) ?? 0);
  const wishes_available = Math.floor((primogems + genesis_crystals) / 160) + intertwined_fates;

  const { error } = await supabase
    .from('accounts')
    .update({
      primogems,
      genesis_crystals,
      intertwined_fates,
      acquaint_fates,
      wishes_available
    })
    .eq('id', id);

  if (error) return showToast(`Error guardando recursos: ${error.message}`);

  $('modal-resources').close();
  showToast(`Recursos guardados · ${wishes_available} deseos equivalentes`);
  await loadAllData();
});
