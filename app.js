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

let authMode = 'login'; // 'login' | 'signup'

function setAuthMode(mode) {
  authMode = mode;
  document.querySelectorAll('[data-auth-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.authMode === mode);
  });
  const isSignup = mode === 'signup';
  $('login-confirm-wrap').classList.toggle('hidden', !isSignup);
  $('login-password-confirm').required = isSignup;
  $('login-password').autocomplete = isSignup ? 'new-password' : 'current-password';
  $('login-submit').textContent = isSignup ? 'Crear cuenta' : 'Iniciar sesión';
  $('login-error').classList.add('hidden');
  $('login-info').classList.add('hidden');
}

document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
  btn.addEventListener('click', () => setAuthMode(btn.dataset.authMode));
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('login-error');
  const infoEl = $('login-info');
  const submitBtn = $('login-submit');
  errorEl.classList.add('hidden');
  infoEl.classList.add('hidden');

  const email = $('login-email').value.trim();
  const password = $('login-password').value;

  if (authMode === 'signup') {
    const confirmPw = $('login-password-confirm').value;
    if (password.length < 6) {
      errorEl.textContent = 'La contraseña debe tener al menos 6 caracteres.';
      errorEl.classList.remove('hidden');
      return;
    }
    if (password !== confirmPw) {
      errorEl.textContent = 'Las contraseñas no coinciden.';
      errorEl.classList.remove('hidden');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Creando cuenta...';
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: `${window.location.origin}${window.location.pathname}`
      }
    });
    submitBtn.disabled = false;
    submitBtn.textContent = 'Crear cuenta';

    if (error) {
      errorEl.textContent = error.message;
      errorEl.classList.remove('hidden');
      return;
    }

    if (data?.session) {
      showToast('¡Cuenta creada! Bienvenido/a a Denshin');
    } else {
      infoEl.textContent =
        '¡Cuenta creada! Revisá tu correo (y la carpeta de spam) para confirmar tu email y luego iniciá sesión.';
      infoEl.classList.remove('hidden');
      setAuthMode('login');
      infoEl.classList.remove('hidden');
    }
    return;
  }

  submitBtn.disabled = true;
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
  if (state.activeModule === 'history') {
    await renderHistoryModule();
  }
  maybeAutoSyncCatalog();
  maybeAutoSyncAssets();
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
  $('module-roster').classList.toggle('hidden', mod !== 'roster');
  $('module-wiki').classList.toggle('hidden', mod !== 'wiki');
  $('module-planner').classList.toggle('hidden', mod !== 'planner');
  $('module-tc').classList.toggle('hidden', mod !== 'tc');
  if (mod === 'history') {
    renderHistoryModule();
  } else if (mod === 'wiki') {
    ensureWikiInitialized();
  } else if (mod === 'planner') {
    ensurePlannerInitialized();
  } else if (mod === 'tc') {
    ensureTcInitialized();
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

document.querySelectorAll('[data-module]').forEach((btn) => {
  btn.addEventListener('click', () => switchModule(btn.dataset.module));
});

// ============================================================================
// GENERAL: RESUMEN GLOBAL + CUENTAS UNIFICADAS + DIARIO DEL VIAJERO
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
  } else {
    $('general-cards').innerHTML = filtered.map((acc) => renderUnifiedAccountCard(acc)).join('');
  }

  renderDiaryModule();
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
            ${stats ? ` · ${stats.active_day_number ?? '—'} días · ${stats.achievement_number ?? '—'} logros` : ''}
          </div>
        </div>
        <span class="badge badge-${escapeHtml(acc.status)}">
          ${escapeHtml(STATUS_LABELS[acc.status] || acc.status)}
        </span>
      </div>

      <!-- TARJETA UNIFICADA: DESEOS EN MANO + PITY -->
      <div class="wishes-pity-panel">
        <div class="resources-card-top">
          <div>
            <div class="small muted">Deseos en mano</div>
            <div class="wishes-inline-row">
              <div class="wishes-big">${acc.wishes_available ?? 0}</div>
              <button
                type="button"
                class="btn-fate-add"
                data-open-resources="${acc.id}"
                title="Actualizar protogemas, cristales génesis y deseos"
                aria-label="Actualizar recursos"
              >
                ${renderAssetIcon('intertwined_fate', 'game-icon-lg')}
                <span class="fate-plus-sign">+</span>
              </button>
            </div>
          </div>
          <div class="target-chip">
            <div class="small muted">Próximo objetivo</div>
            <strong>${escapeHtml(acc.next_target || acc.status_note || '—')}</strong>
          </div>
        </div>

        <div class="currency-chips">
          <span class="currency-chip">${renderAssetIcon('primogem')}Protos: <strong>${(acc.primogems ?? 0).toLocaleString('es-AR')}</strong></span>
          <span class="currency-chip">${renderAssetIcon('genesis_crystal')}Génesis: <strong>${(acc.genesis_crystals ?? 0).toLocaleString('es-AR')}</strong></span>
          <span class="currency-chip">${renderAssetIcon('intertwined_fate')}Entrelaz.: <strong>${acc.intertwined_fates ?? 0}</strong></span>
          <span class="currency-chip">${renderAssetIcon('acquaint_fate')}Destin.: <strong>${acc.acquaint_fates ?? 0}</strong></span>
        </div>

        <div class="wishes-pity-divider"></div>

        <div class="pity-list pity-list-embedded">
          ${renderPityRow('Promocional', acc.char_pity, 90, charBadges, acc.char_last_5star)}
          ${renderPityRow('Armas', acc.weapon_pity, 80, weaponBadges, acc.weapon_last_5star)}
          ${renderPityRow('Permanente', acc.standard_pity, 90, '', acc.standard_last_5star)}
          ${
            acc.chronicled_pity !== null && acc.chronicled_pity !== undefined
              ? renderPityRow('Recopilatorio', acc.chronicled_pity, 90, '', acc.chronicled_last_5star)
              : ''
          }
        </div>
      </div>

      <!-- TARJETA DE RESINA -->
      ${
        liveResin
          ? `
        <div class="resin-box">
          <div class="resin-top">
            <span class="resin-label">${renderAssetIcon('original_resin')}Resina original</span>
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
      `
          : snap?.daily_note_error
            ? `<div class="dash-empty-note">Notas en tiempo real no disponibles (${escapeHtml(snap.daily_note_error)}). Activalas en HoYoLAB → Diario de batalla → Ajustes.</div>`
            : hasCreds && acc.uid
              ? `<div class="dash-empty-note">Tocá <strong>↻ Sincronizar</strong> abajo para traer tu resina y personajes de HoYoLAB.</div>`
              : ''
      }

      <div class="card-actions">
        <button class="btn btn-secondary btn-sm" data-edit-account="${acc.id}">Editar</button>
        <button class="btn btn-ghost btn-sm" data-hoyolab-creds="${acc.id}">
          ${hasCreds ? 'HoYoLAB ✓' : 'Configurar HoYoLAB'}
        </button>
        ${
          hasCreds && acc.uid
            ? `<button class="btn btn-primary btn-sm" data-sync-all="${acc.id}">↻ Sincronizar</button>`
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
  if (resBtn) return openResourcesModal(resBtn.dataset.openResources);

  const editBtn = e.target.closest('[data-edit-account]');
  if (editBtn) return openAccountModal(editBtn.dataset.editAccount);

  const credsBtn = e.target.closest('[data-hoyolab-creds]');
  if (credsBtn) return openHoyolabModal(credsBtn.dataset.hoyolabCreds);

  const syncAllBtn = e.target.closest('[data-sync-all]');
  if (syncAllBtn) return syncAccountAll(syncAllBtn.dataset.syncAll, syncAllBtn);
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
function parseHoyolabCookieString(raw) {
  const text = String(raw || '').trim();
  const pick = (name) => {
    const m = text.match(new RegExp(`(?:^|[;\\s])${name}=([^;\\s]+)`, 'i'));
    return m ? m[1].trim() : '';
  };
  return {
    ltuid_v2: pick('ltuid_v2') || pick('account_id_v2') || pick('ltuid'),
    ltoken_v2: pick('ltoken_v2') || pick('ltoken'),
    cookie_token_v2: pick('cookie_token_v2') || pick('cookie_token') || null
  };
}

function openHoyolabModal(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  const hasCreds = Boolean(state.syncStatusMap.get(accountId)?.has_hoyolab_credentials);

  $('modal-hoyolab-title').textContent = `HoYoLAB · ${acc?.name || ''}`;
  $('hoyo-account-id').value = accountId;
  $('hoyo-quick-paste').value = '';
  $('hoyo-quick-status').classList.add('hidden');
  $('hoyo-quick-status').textContent = '';
  $('btn-delete-hoyolab').classList.toggle('hidden', !hasCreds);
  $('modal-hoyolab').showModal();
}

$('hoyo-quick-paste').addEventListener('input', (e) => {
  const raw = String(e.target.value || '').trim();
  const statusEl = $('hoyo-quick-status');
  if (!raw) {
    statusEl.classList.add('hidden');
    return;
  }

  const parsed = parseHoyolabCookieString(raw);
  const found = [];
  if (parsed.ltuid_v2) found.push('ltuid_v2');
  if (parsed.ltoken_v2) found.push('ltoken_v2');
  if (parsed.cookie_token_v2) found.push('cookie_token_v2');

  if (parsed.ltuid_v2 && parsed.ltoken_v2) {
    statusEl.textContent = `✓ Cookies listas para guardar: ${found.join(', ')}`;
    statusEl.style.color = '#8ce8b6';
    statusEl.classList.remove('hidden');
  } else {
    statusEl.textContent = 'Faltan ltuid_v2 y/o ltoken_v2. Asegurate de copiar el encabezado Cookie: completo.';
    statusEl.style.color = '#f5a6a6';
    statusEl.classList.remove('hidden');
  }
});

$('form-hoyolab').addEventListener('submit', async (e) => {
  e.preventDefault();
  const account_id = $('hoyo-account-id').value;
  const parsed = parseHoyolabCookieString($('hoyo-quick-paste').value);

  if (!parsed.ltuid_v2 || !parsed.ltoken_v2) {
    showToast('No se encontraron ltuid_v2 y ltoken_v2 en el texto pegado.');
    return;
  }

  const payload = {
    account_id,
    ltuid_v2: parsed.ltuid_v2,
    ltoken_v2: parsed.ltoken_v2,
    cookie_token_v2: parsed.cookie_token_v2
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
    let msg = error.message;
    if (error.context && typeof error.context.json === 'function') {
      try {
        const body = await error.context.json();
        if (body?.error) msg = body.error;
      } catch {
        // ignorar si no es JSON
      }
    }
    showToast(`Error al sincronizar: ${msg}`);
    return;
  }

  if (data?.error) {
    showToast(`HoYoLAB: ${data.error}`);
    return;
  }

  if (mode === 'dashboard') {
    showToast('Estado actualizado desde HoYoLAB');
  } else {
    showToast(`Sincronizado: ${data.synced_count} personajes actualizados`);
  }
  await loadAllData();
}

async function extractInvokeError(data, error) {
  if (data?.error) return data.error;
  if (!error) return null;
  let msg = error.message || 'Error desconocido';
  if (error.context && typeof error.context.json === 'function') {
    try {
      const body = await error.context.json();
      if (body?.error) msg = body.error;
    } catch {
      // ignorar si no es JSON
    }
  }
  return msg;
}

async function syncAccountAll(accountId, btnEl) {
  const originalText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = 'Sincronizando...';

  const errors = [];
  let syncedChars = null;

  // 1. Estado (resina, encargos y estadísticas)
  const dashRes = await supabase.functions.invoke('hoyolab-sync', {
    body: { account_id: accountId, mode: 'dashboard' }
  });
  const dashErr = await extractInvokeError(dashRes.data, dashRes.error);
  if (dashErr) errors.push(`Estado: ${dashErr}`);

  // Pausa breve de cortesía entre peticiones
  await new Promise((r) => setTimeout(r, 400));

  // 2. Personajes y constelaciones
  const rosterRes = await supabase.functions.invoke('hoyolab-sync', {
    body: { account_id: accountId, mode: 'roster' }
  });
  const rosterErr = await extractInvokeError(rosterRes.data, rosterRes.error);
  if (rosterErr) errors.push(`Personajes: ${rosterErr}`);
  else if (typeof rosterRes.data?.synced_count === 'number') {
    syncedChars = rosterRes.data.synced_count;
  }

  btnEl.disabled = false;
  btnEl.textContent = originalText;

  await loadAllData();

  if (errors.length === 2) {
    showToast(`Error al sincronizar: ${errors[0]}`);
  } else if (errors.length === 1) {
    showToast(`Sincronizado parcialmente (${errors[0]})`);
  } else {
    showToast(
      syncedChars !== null
        ? `Sincronizado · Resina y ${syncedChars} personajes actualizados`
        : 'Sincronizado correctamente desde HoYoLAB'
    );
  }
}

// ============================================================================
// PERSONAJES Y CONSTELACIONES MULTI-CUENTA
// ============================================================================
function renderRosterModule() {
  const visibleAccounts = state.accounts;

  const search = state.filters.rosterSearch.trim().toLowerCase();
  const filteredChars = state.characters.filter((ch) => {
    if (!state.filters.showTraveler && ch.is_traveler) return false;
    if (state.filters.rosterElement !== 'all' && ch.element !== state.filters.rosterElement) return false;
    if (search && !ch.name.toLowerCase().includes(search)) return false;

    const ownedAnywhere = state.accounts.some(
      (a) => state.accountCharacters.get(`${a.id}:${ch.id}`)?.owned
    );
    if (!state.filters.showAllCharacters && !ownedAnywhere) return false;
    return true;
  });

  if (state.accounts.length === 0) {
    $('roster-matrix-wrap').innerHTML = `<div class="empty-state">Creá al menos una cuenta en General para ver la matriz.</div>`;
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

$('roster-show-all').addEventListener('change', (e) => {
  state.filters.showAllCharacters = e.target.checked;
  renderRosterModule();
});

$('roster-show-traveler').addEventListener('change', (e) => {
  state.filters.showTraveler = e.target.checked;
  renderRosterModule();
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

  // Ordenar cronológicamente por fecha real (permite intercalar respaldos .xlsx y tiradas de HoYoverse)
  allRows.sort((a, b) => {
    const ta = String(a.wished_at || '');
    const tb = String(b.wished_at || '');
    if (ta !== tb) return ta.localeCompare(tb);
    return String(a.wish_id || '').localeCompare(String(b.wish_id || ''));
  });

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
      fiveStars.push({ name: r.item_name, item_type: r.item_type, pity: p5, isStandardLoss: was5050Loss });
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

  const fiftyFiftyLosses = Math.max(0, fiftyFiftyTotal - fiftyFiftyWins);
  const guaranteedCount = Math.max(0, fiveStars.length - fiftyFiftyTotal);

  return {
    meta,
    total,
    currentPity5: p5,
    currentPity4: p4,
    fiveStars,
    fiveAvg: avg(fiveStars.map((x) => x.pity)),
    fivePct: pct(fiveStars.length),
    fiftyFiftyWins,
    fiftyFiftyLosses,
    fiftyFiftyTotal,
    guaranteedCount,
    fiftyFiftyPct: fiftyFiftyTotal ? `${((fiftyFiftyWins / fiftyFiftyTotal) * 100).toFixed(2)}%` : '—',
    fiftyFiftyLossPct: fiftyFiftyTotal ? `${((fiftyFiftyLosses / fiftyFiftyTotal) * 100).toFixed(2)}%` : '—',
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

// Caché persistente de traducciones EN -> ES de armas para Historial (sin botones manuales)
const WEAPON_ES_CACHE_KEY = 'denshin_weapon_es_map_v1';
let weaponEsCache = null;
let weaponEsTranslating = false;

function getWeaponEsCache() {
  if (weaponEsCache) return weaponEsCache;
  try {
    weaponEsCache = JSON.parse(localStorage.getItem(WEAPON_ES_CACHE_KEY) || '{}') || {};
  } catch {
    weaponEsCache = {};
  }
  return weaponEsCache;
}

function saveWeaponEsCache() {
  try {
    localStorage.setItem(WEAPON_ES_CACHE_KEY, JSON.stringify(getWeaponEsCache()));
  } catch {
    // ignorar si localStorage está lleno
  }
}

function displayWishItemName(name, itemType = 'Weapon') {
  if (!name) return '';
  if (itemType === 'Character') return name;
  const cache = getWeaponEsCache();
  const key = String(name).trim().toLowerCase();
  const mapped = cache[key];
  return mapped && mapped !== '__NONE__' ? mapped : name;
}

async function queueAutoTranslateWeapons(allRows) {
  if (weaponEsTranslating || !Array.isArray(allRows) || allRows.length === 0) return;
  const cache = getWeaponEsCache();
  const missingByRarity = { 5: new Set(), 4: new Set(), 3: new Set() };

  for (const r of allRows) {
    if (r.item_type !== 'Weapon') continue;
    const raw = String(r.item_name || '').trim();
    const key = raw.toLowerCase();
    // Solo consultar nombres que no estén en caché y parezcan estar en inglés (ASCII)
    if (!raw || cache[key] !== undefined || !/^[a-z0-9\s'".,:-]+$/i.test(raw)) continue;
    if (r.rarity === 5) missingByRarity[5].add(raw);
    else if (r.rarity === 4) missingByRarity[4].add(raw);
    else missingByRarity[3].add(raw);
  }

  const queue = [
    ...missingByRarity[5],
    ...missingByRarity[4],
    ...missingByRarity[3]
  ];
  if (queue.length === 0) return;

  weaponEsTranslating = true;
  let updatedAny = false;
  const batchSize = 5;

  try {
    for (let i = 0; i < queue.length; i += batchSize) {
      const batch = queue.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (enName) => {
          const key = enName.toLowerCase();
          try {
            const { data } = await supabase.functions.invoke('hoyolab-sync', {
              body: { mode: 'wiki_search', keyword: enName }
            });
            const list = Array.isArray(data?.items) ? data.items : [];
            const hit = list.find((it) => it?.name && String(it.name).trim());
            if (hit?.name) {
              cache[key] = String(hit.name).trim();
              updatedAny = true;
            } else {
              cache[key] = '__NONE__';
            }
          } catch {
            // reintentar en próxima carga
          }
        })
      );
      saveWeaponEsCache();
      // Refrescar apenas se completa el bloque de 5★ o al final
      if (updatedAny && (i === 0 || i + batchSize >= queue.length)) {
        if ($('module-history') && !$('module-history').classList.contains('hidden')) {
          renderHistoryModule();
        }
      }
    }
  } finally {
    weaponEsTranslating = false;
  }
}

function renderBannerStatCard(s) {
  const pillsHtml = s.fiveStars.length
    ? s.fiveStars
        .slice()
        .reverse()
        .map(
          (item) => `
          <span class="five-star-pill ${item.isStandardLoss ? 'standard-loss' : ''}">
            <span>${escapeHtml(displayWishItemName(item.name, item.item_type))}</span>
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
            <tr class="row-5star-sub">
              <td class="stat-indent">↳ Perdidos 50/50</td>
              <td>${s.fiftyFiftyLosses}</td>
              <td>${s.fiftyFiftyLossPct}</td>
              <td></td>
            </tr>
            <tr class="row-5star-sub">
              <td class="stat-indent">↳ Asegurados</td>
              <td>${s.guaranteedCount}</td>
              <td></td>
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
  queueAutoTranslateWeapons(allRows);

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
    if (search) {
      const displayLower = displayWishItemName(r.item_name, r.item_type).toLowerCase();
      if (!r.item_name.toLowerCase().includes(search) && !displayLower.includes(search)) return false;
    }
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
          <td class="wish-name-${r.rarity}">${escapeHtml(displayWishItemName(r.item_name, r.item_type))}</td>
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

// ---------------------------------------------------------------------------
// IMPORTADOR DISCRETO DE HISTORIAL DESDE EXCEL (.xlsx)
// Zero dependencias: usa DecompressionStream('deflate-raw') + DOMParser nativo.
// Estrategia de fusión: conserva todo lo existente en Supabase (nunca borra),
// omite timestamps ya cubiertos por HoYoverse e inserta solo las tiradas faltantes.
// ---------------------------------------------------------------------------
const XLSX_3STAR_WEAPONS = new Set([
  'black tassel', 'bloodtainted greatsword', 'cool steel', 'debate club',
  'emerald orb', 'ferrous shadow', 'harbinger of dawn', 'magic guide',
  'otherworldly story', 'raven bow', 'sharpshooter\'s oath', 'sharpshooter\'\'s oath',
  'skyrider sword', 'slingshot', 'thrilling tales of dragon slayers', 'white tassel',
  'dark iron sword', 'fillet blade', 'halberd', 'messenger', 'recurve bow',
  'skyrider greatsword', 'traveler\'s handy sword', 'twin nephrite'
]);

const XLSX_BANNER_MAP = {
  'character event wish': { group: 'character', gachaType: '301' },
  'character event wish-2': { group: 'character', gachaType: '400' },
  'weapon event wish': { group: 'weapon', gachaType: '302' },
  'standard wish': { group: 'standard', gachaType: '200' },
  'chronicled wish': { group: 'chronicled', gachaType: '500' },
  'novice wish': { group: 'standard', gachaType: '100' },
  'gachapón promocional de personaje': { group: 'character', gachaType: '301' },
  'gachapón promocional de personaje 2': { group: 'character', gachaType: '400' },
  'gachapón promocional de arma': { group: 'weapon', gachaType: '302' },
  'gachapón permanente': { group: 'standard', gachaType: '200' },
  'gachapón recopilatorio': { group: 'chronicled', gachaType: '500' },
  'gachapón de principiante': { group: 'standard', gachaType: '100' }
};

async function unzipXlsxEntries(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  // Buscar End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('El archivo no es un .xlsx válido.');
  }

  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();

  for (let i = 0; i < cdCount; i++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!name.startsWith('xl/sharedStrings.xml') && !name.startsWith('xl/worksheets/sheet')) {
      continue;
    }

    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compSlice = bytes.subarray(dataStart, dataStart + compSize);

    let text = '';
    if (method === 0) {
      text = decoder.decode(compSlice);
    } else if (method === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(compSlice);
      writer.close();
      const resp = new Response(ds.readable);
      text = await resp.text();
    } else {
      throw new Error(`Método de compresión no soportado en .xlsx (${method}).`);
    }
    entries.set(name, text);
  }

  return entries;
}

function parseXlsxWishRows(entries) {
  const parser = new DOMParser();
  const sharedStrings = [];
  if (entries.has('xl/sharedStrings.xml')) {
    const ssDoc = parser.parseFromString(entries.get('xl/sharedStrings.xml'), 'application/xml');
    const sis = ssDoc.getElementsByTagName('si');
    for (let i = 0; i < sis.length; i++) {
      const ts = sis[i].getElementsByTagName('t');
      let txt = '';
      for (let j = 0; j < ts.length; j++) txt += ts[j].textContent || '';
      sharedStrings.push(txt);
    }
  }

  const sheetKey = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort()[0];
  if (!sheetKey) {
    throw new Error('No se encontró ninguna hoja de cálculo en el archivo .xlsx.');
  }

  const wsDoc = parser.parseFromString(entries.get(sheetKey), 'application/xml');
  const rowEls = wsDoc.getElementsByTagName('row');
  const parsedRows = [];

  const getCellText = (c) => {
    const t = c.getAttribute('t');
    if (t === 'inlineStr') {
      const ts = c.getElementsByTagName('t');
      return ts.length ? ts[0].textContent || '' : '';
    }
    const v = c.getElementsByTagName('v')[0];
    if (!v) return '';
    const raw = v.textContent || '';
    if (t === 's') return sharedStrings[Number(raw)] || '';
    return raw;
  };

  for (let i = 0; i < rowEls.length; i++) {
    const cells = rowEls[i].getElementsByTagName('c');
    const vals = [];
    for (let j = 0; j < cells.length; j++) {
      vals.push(getCellText(cells[j]).trim());
    }
    // Esperado: [No., UID, Wish type, Wish award, Wish time]
    if (vals.length < 5) continue;
    const uid = vals[1];
    const wishTypeRaw = vals[2];
    const itemName = vals[3].replace(/''/g, '\'');
    const wishTimeRaw = vals[4];
    if (!/^\d{6,12}$/.test(uid)) continue; // saltear encabezados
    if (!wishTimeRaw || !itemName) continue;

    const bannerInfo = XLSX_BANNER_MAP[wishTypeRaw.toLowerCase()];
    if (!bannerInfo) continue;

    const normalizedIso = wishTimeRaw.includes('T')
      ? wishTimeRaw
      : `${wishTimeRaw.replace(' ', 'T')}Z`;

    parsedRows.push({
      uid,
      banner_group: bannerInfo.group,
      gacha_type: bannerInfo.gachaType,
      item_name: itemName,
      wished_at: normalizedIso
    });
  }

  return parsedRows;
}

function normalizeXlsxTimestampKey(iso) {
  return String(iso || '').replace(/\.\d+Z?$/, '').replace(/Z$/, '').replace('T', ' ').trim();
}

function inferXlsxItemMeta(itemName) {
  const lower = String(itemName || '').trim().toLowerCase();
  if (XLSX_3STAR_WEAPONS.has(lower)) {
    return { item_type: 'Weapon', rarity: 3 };
  }
  const matchedChar = (state.characters || []).find(
    (c) => String(c.name || '').trim().toLowerCase() === lower
  );
  if (matchedChar) {
    return {
      item_type: 'Character',
      rarity: Number(matchedChar.rarity) === 5 ? 5 : 4
    };
  }
  // Armas/personajes no listados aún en catálogo: preservar como Weapon/4 por defecto o Character/5 si coincide en historial
  return { item_type: 'Weapon', rarity: 4 };
}

async function handleHistoryXlsxFile(file) {
  const accountId = state.historyAccountId;
  if (!accountId) {
    return showToast('Creá o seleccioná una cuenta primero.');
  }
  const acc = state.accounts.find((a) => a.id === accountId);
  const btn = $('btn-history-xlsx-import');
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Leyendo...';

  try {
    const buffer = await file.arrayBuffer();
    const entries = await unzipXlsxEntries(buffer);
    const excelRows = parseXlsxWishRows(entries);

    if (excelRows.length === 0) {
      throw new Error('No se encontraron tiradas válidas en el archivo .xlsx.');
    }

    const fileUid = excelRows[0].uid;
    if (acc?.uid && String(acc.uid).trim() !== fileUid) {
      throw new Error(`El Excel pertenece al UID ${fileUid}, pero esta cuenta tiene el UID ${acc.uid}.`);
    }

    btn.textContent = 'Comparando...';

    // Cargar todo el historial existente en Supabase para no duplicar ni pisar datos reales
    const existingRows = [];
    let from = 0;
    const pageSize = 1000;
    while (from < 20000) {
      const { data, error } = await supabase
        .from('wish_history')
        .select('wish_id, banner_group, item_name, item_type, rarity, wished_at')
        .eq('account_id', accountId)
        .range(from, from + pageSize - 1);
      if (error) throw new Error(`Error leyendo historial actual: ${error.message}`);
      if (!data || data.length === 0) break;
      existingRows.push(...data);
      if (data.length < pageSize) break;
      from += pageSize;
    }

    // Construir mapa de conteos por (banner_group|timestamp) y mapa de rareza conocida
    const existingCountByBucket = new Map();
    const knownMetaByName = new Map();
    const realExistingRows = existingRows.filter((r) => !String(r.wish_id || '').startsWith('xlsx_'));
    for (const r of existingRows) {
      const key = `${r.banner_group}|${normalizeXlsxTimestampKey(r.wished_at)}`;
      existingCountByBucket.set(key, (existingCountByBucket.get(key) || 0) + 1);
      if (r.item_name) {
        knownMetaByName.set(String(r.item_name).trim().toLowerCase(), {
          item_type: r.item_type,
          rarity: r.rarity
        });
      }
    }

    // Detectar automáticamente el desfase horario (ej. servidor NA UTC-5 vs hora local UTC-3)
    const parseIsoMs = (iso) => {
      const norm = normalizeXlsxTimestampKey(iso).replace(' ', 'T');
      const ms = Date.parse(`${norm}Z`);
      return Number.isFinite(ms) ? ms : null;
    };
    const formatMsKey = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const formatMsIso = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

    let bestOffsetHours = 0;
    let bestMatches = 0;
    if (realExistingRows.length > 0) {
      const realKeySet = new Set(
        realExistingRows.map((r) => `${r.banner_group}|${normalizeXlsxTimestampKey(r.wished_at)}`)
      );
      // Tomar muestra de hasta 600 filas recientes del Excel para detectar el desfase en <10 ms
      const sample = excelRows.slice(0, 600);
      for (let h = -14; h <= 14; h++) {
        let hits = 0;
        const deltaMs = h * 3600000;
        for (const row of sample) {
          const ms = parseIsoMs(row.wished_at);
          if (ms === null) continue;
          if (realKeySet.has(`${row.banner_group}|${formatMsKey(ms + deltaMs)}`)) {
            hits++;
          }
        }
        if (hits > bestMatches) {
          bestMatches = hits;
          bestOffsetHours = h;
        }
      }
    }
    const offsetMs = bestMatches >= 3 ? bestOffsetHours * 3600000 : 0;

    // Agrupar filas del Excel por (banner_group|timestamp alineado) preservando orden
    const excelBuckets = new Map();
    for (const row of excelRows) {
      const ms = parseIsoMs(row.wished_at);
      const alignedIso = ms !== null ? formatMsIso(ms + offsetMs) : row.wished_at;
      const key = `${row.banner_group}|${normalizeXlsxTimestampKey(alignedIso)}`;
      if (!excelBuckets.has(key)) excelBuckets.set(key, []);
      excelBuckets.get(key).push({ ...row, wished_at: alignedIso });
    }

    // Cargar catálogos de armas y personajes desde Enciclopedia (Lunaris) en paralelo
    // para obtener rareza exacta (3★/4★/5★) y tipo incluso con nombres en inglés
    btn.textContent = 'Resolviendo catálogo...';
    const weaponRarityByEnName = new Map();
    const charRarityByEnName = new Map();
    try {
      const [wResp, cResp] = await Promise.all([
        supabase.functions.invoke('hoyolab-sync', {
          body: { mode: 'lunaris_search', category: 'weapon' }
        }),
        supabase.functions.invoke('hoyolab-sync', {
          body: { mode: 'lunaris_search', category: 'char' }
        })
      ]);
      const wItems = Array.isArray(wResp?.data?.items) ? wResp.data.items : [];
      for (const w of wItems) {
        const wName = String(w.name || '').trim().toLowerCase();
        const wRarity = Number(w.rarity);
        if (wName && wRarity >= 3 && wRarity <= 5) {
          weaponRarityByEnName.set(wName, wRarity);
        }
      }
      const cItems = Array.isArray(cResp?.data?.items) ? cResp.data.items : [];
      for (const c of cItems) {
        const cName = String(c.name || '').trim().toLowerCase();
        const cRarity = Number(c.rarity);
        if (cName && (cRarity === 4 || cRarity === 5)) {
          charRarityByEnName.set(cName, cRarity);
        }
      }
    } catch {
      // Si falla la consulta a Enciclopedia, continúa con la inferencia local
    }

    const toInsert = [];
    let skippedOverlap = 0;
    let partialBuckets = 0;

    for (const [key, bucketRows] of excelBuckets.entries()) {
      const existingCount = existingCountByBucket.get(key) || 0;
      if (existingCount >= bucketRows.length) {
        skippedOverlap += bucketRows.length;
        continue;
      }
      if (existingCount > 0) {
        partialBuckets++;
        skippedOverlap += existingCount;
      }
      const missingRows = existingCount > 0 ? bucketRows.slice(existingCount) : bucketRows;
      // El Excel viene del más nuevo al más antiguo: invertir cada bloque (10-pull)
      // para que la tirada más antigua reciba el sufijo 001 y la más nueva el 010.
      const chronologicalRows = [...missingRows].reverse();
      const tsCompact = normalizeXlsxTimestampKey(bucketRows[0].wished_at).replace(/[-:\s]/g, '');

      chronologicalRows.forEach((row, idx) => {
        const lowerName = row.item_name.toLowerCase();
        const known = knownMetaByName.get(lowerName);
        const lunarisCharRarity = charRarityByEnName.get(lowerName);
        const lunarisWeaponRarity = weaponRarityByEnName.get(lowerName);
        const meta = known
          || (lunarisCharRarity ? { item_type: 'Character', rarity: lunarisCharRarity } : null)
          || (lunarisWeaponRarity ? { item_type: 'Weapon', rarity: lunarisWeaponRarity } : null)
          || inferXlsxItemMeta(row.item_name);
        const wishId = `xlsx_${tsCompact}_${row.gacha_type}_${String(existingCount + idx + 1).padStart(3, '0')}`;
        toInsert.push({
          user_id: state.user.id,
          account_id: accountId,
          wish_id: wishId,
          gacha_type: row.gacha_type,
          banner_group: row.banner_group,
          item_name: row.item_name,
          item_type: meta.item_type,
          rarity: meta.rarity,
          wished_at: row.wished_at
        });
      });
    }

    if (toInsert.length === 0) {
      showToast(`Todo al día: las ${skippedOverlap} tiradas del Excel ya estaban cubiertas.`);
      return;
    }

    btn.textContent = `Guardando ${toInsert.length}...`;
    for (let i = 0; i < toInsert.length; i += 200) {
      const chunk = toInsert.slice(i, i + 200);
      const { error: upErr } = await supabase
        .from('wish_history')
        .upsert(chunk, { onConflict: 'account_id,wish_id', ignoreDuplicates: true });
      if (upErr) throw new Error(`Error guardando tiradas: ${upErr.message}`);
    }

    state.wishHistoryCache.delete(accountId);
    renderHistoryModule();

    const offsetMsg = bestMatches >= 3 && bestOffsetHours !== 0
      ? ` · zona horaria ajustada (${bestOffsetHours > 0 ? '+' : ''}${bestOffsetHours}h)`
      : '';
    const extraMsg = partialBuckets > 0
      ? ` (${partialBuckets} bloques con diferencia parcial completados)`
      : '';
    showToast(`✓ Importadas ${toInsert.length} tiradas nuevas desde .xlsx (${skippedOverlap} ya cubiertas omitidas)${offsetMsg}${extraMsg}.`);
  } catch (err) {
    showToast(`Error .xlsx: ${err.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

$('btn-history-xlsx-import')?.addEventListener('click', () => {
  if (!state.historyAccountId) {
    return showToast('Creá una cuenta primero en el módulo General.');
  }
  const input = $('history-xlsx-input');
  input.value = '';
  input.click();
});

$('history-xlsx-input')?.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleHistoryXlsxFile(file);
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
// MODAL RECURSOS RÁPIDOS (CARGA MANUAL)
// ============================================================================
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

function openResourcesModal(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;

  $('modal-resources-title').textContent = `Recursos · ${acc.name}`;
  $('res-account-id').value = acc.id;
  $('res-primos').value = acc.primogems ?? 0;
  $('res-genesis').value = acc.genesis_crystals ?? 0;
  $('res-intertwined').value = acc.intertwined_fates ?? 0;
  $('res-acquaint').value = acc.acquaint_fates ?? 0;

  updateResourcesPreview();
  $('modal-resources').showModal();
}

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

// ============================================================================
// ASSETS OFICIALES DESDE HOYOWIKI (SIN EMOJIS NI ÍCONOS INVENTADOS)
// ============================================================================
const ASSETS_CACHE_KEY = 'denshin_hoyowiki_assets_v1';
const ASSETS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 días
let officialAssets = {};
let assetsSyncRunning = false;

try {
  const cached = JSON.parse(localStorage.getItem(ASSETS_CACHE_KEY) || '{}');
  if (cached?.assets) officialAssets = cached.assets;
} catch {
  officialAssets = {};
}

function renderAssetIcon(key, extraClass = '') {
  const url = officialAssets[key];
  if (!url) return '';
  return `<img class="game-icon ${extraClass}" src="${escapeHtml(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`;
}

function hydrateStaticAssetIcons() {
  document.querySelectorAll('[data-asset-icon]').forEach((img) => {
    const url = officialAssets[img.dataset.assetIcon];
    if (url) img.src = url;
  });
}

async function maybeAutoSyncAssets() {
  hydrateStaticAssetIcons();
  if (assetsSyncRunning) return;

  let lastTs = 0;
  try {
    lastTs = Number(JSON.parse(localStorage.getItem(ASSETS_CACHE_KEY) || '{}')?.ts || 0);
  } catch {
    lastTs = 0;
  }

  const hasCoreIcons =
    officialAssets.intertwined_fate &&
    officialAssets.primogem &&
    officialAssets.genesis_crystal &&
    officialAssets.original_resin;

  if (hasCoreIcons && Date.now() - lastTs < ASSETS_TTL_MS) return;

  assetsSyncRunning = true;
  try {
    const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
      body: { mode: 'assets' }
    });
    if (!error && data?.ok && data.assets) {
      officialAssets = { ...officialAssets, ...data.assets };
      localStorage.setItem(
        ASSETS_CACHE_KEY,
        JSON.stringify({ ts: Date.now(), assets: officialAssets })
      );
      hydrateStaticAssetIcons();
      renderGeneralModule();
    }
  } catch {
    // Silencioso si HoYoWiki no responde temporalmente
  } finally {
    assetsSyncRunning = false;
  }
}

hydrateStaticAssetIcons();

// ============================================================================
// FONDO DE PANTALLA OFICIAL (HOYOLAB · FONDOS DE PANTALLA)
// ============================================================================
const WALLPAPER_STORAGE_KEY = 'denshin_wallpaper_pref_v1';
let wallpaperListCache = null;

function getWallpaperPref() {
  try {
    return JSON.parse(localStorage.getItem(WALLPAPER_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function applyWallpaperPref(pref) {
  const bgEl = $('app-wallpaper-bg');
  const opacityPct = Math.max(10, Math.min(75, Number(pref.opacity ?? 28)));
  document.documentElement.style.setProperty('--wallpaper-opacity', String(opacityPct / 100));

  if (pref.url) {
    bgEl.style.backgroundImage = `url("${pref.url.replace(/"/g, '\\"')}")`;
    document.body.classList.add('has-wallpaper');
  } else {
    bgEl.style.backgroundImage = '';
    document.body.classList.remove('has-wallpaper');
  }

  if ($('wp-opacity-range')) $('wp-opacity-range').value = String(opacityPct);
  if ($('wp-opacity-label')) $('wp-opacity-label').textContent = `${opacityPct}%`;
}

function saveWallpaperPref(patch) {
  const next = { ...getWallpaperPref(), ...patch };
  localStorage.setItem(WALLPAPER_STORAGE_KEY, JSON.stringify(next));
  applyWallpaperPref(next);
}

function renderWallpaperGrid(items) {
  const grid = $('wallpaper-grid');
  const currentUrl = getWallpaperPref().url || '';

  if (!items || items.length === 0) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        No se encontraron fondos automáticamente. Podés pegar arriba el enlace de la colección de HoYoLAB (<code>hoyolab.com/collection/...</code>) o cualquier imagen oficial.
      </div>
    `;
    return;
  }

  grid.innerHTML = items
    .map(
      (w) => `
      <button
        type="button"
        class="wallpaper-item ${w.url === currentUrl ? 'active' : ''}"
        data-select-wallpaper="${escapeHtml(w.url)}"
        title="${escapeHtml(w.title)}"
      >
        <img src="${escapeHtml(w.url)}" alt="${escapeHtml(w.title)}" loading="lazy" />
        <span class="wallpaper-item-title">${escapeHtml(w.title)}</span>
      </button>
    `
    )
    .join('');
}

async function loadWallpapersFromHoyolab(collectionId = null) {
  const grid = $('wallpaper-grid');
  grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Cargando fondos oficiales de HoYoLAB...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'wallpapers', collection_id: collectionId || undefined }
  });

  if (error || !data?.ok) {
    grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">No se pudieron cargar los fondos desde HoYoLAB.</div>`;
    return;
  }

  wallpaperListCache = data.wallpapers || [];
  renderWallpaperGrid(wallpaperListCache);
}

$('btn-wallpaper').addEventListener('click', () => {
  applyWallpaperPref(getWallpaperPref());
  $('modal-wallpaper').showModal();
  if (wallpaperListCache) {
    renderWallpaperGrid(wallpaperListCache);
  } else {
    loadWallpapersFromHoyolab(null);
  }
});

$('wp-opacity-range').addEventListener('input', (e) => {
  saveWallpaperPref({ opacity: Number(e.target.value) });
});

$('btn-wp-clear').addEventListener('click', () => {
  saveWallpaperPref({ url: '' });
  if (wallpaperListCache) renderWallpaperGrid(wallpaperListCache);
  showToast('Fondo quitado');
});

$('btn-wp-load-custom').addEventListener('click', () => {
  const raw = $('wp-custom-input').value.trim();
  if (!raw) return;

  // Si es una URL de colección de HoYoLAB (ej. https://www.hoyolab.com/collection/12345)
  const colMatch = raw.match(/collection\/(\d+)/i);
  if (colMatch) {
    loadWallpapersFromHoyolab(colMatch[1]);
    return;
  }

  // Si es una URL directa de imagen
  saveWallpaperPref({ url: raw });
  showToast('Fondo aplicado');
});

$('wallpaper-grid').addEventListener('click', (e) => {
  const item = e.target.closest('[data-select-wallpaper]');
  if (!item) return;
  saveWallpaperPref({ url: item.dataset.selectWallpaper });
  renderWallpaperGrid(wallpaperListCache || []);
  showToast('Fondo de pantalla aplicado');
});

// Aplicar fondo guardado al iniciar la app
applyWallpaperPref(getWallpaperPref());

// ============================================================================
// MÓDULO ENCICLOPEDIA: BUSCADOR Y LECTOR INTEGRADO (LUNARIS + HOYOWIKI)
// ============================================================================
let wikiInitialized = false;
let wikiSource = 'genshintrack'; // Por defecto: Genshin Track ('genshintrack' | 'lunaris' | 'hoyowiki')
let genshinTrackGuidesCache = null;
let wikiActiveMenuId = '2';
let lunarisActiveCat = 'char';
let lunarisVersion = '7.3.0';
const wikiEntryCache = new Map();
const lunarisEntryCache = new Map();

const LUNARIS_ASSETS_BASE = 'https://api.lunaris.moe/data/assets';

async function extractEdgeError(error, data) {
  if (data?.error) return String(data.error);
  if (error?.context && typeof error.context.json === 'function') {
    try {
      const body = await error.context.json();
      if (body?.error) return String(body.error);
    } catch {
      // ignorar
    }
  }
  return error?.message || 'Error desconocido';
}

function lunarisAsset(folder, raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  if (!str) return '';
  if (/^https?:\/\//i.test(str)) return str;
  const clean = str.replace(/^\/+/, '');
  if (clean.endsWith('.png') || clean.endsWith('.webp')) {
    return `${LUNARIS_ASSETS_BASE}/${folder}/${clean}`;
  }
  return `${LUNARIS_ASSETS_BASE}/${folder}/${clean}.webp`;
}

function formatLunarisRichText(raw) {
  if (!raw) return '';
  let text = String(raw);
  text = text.replace(/<color=#([0-9a-fA-F]{6})[0-9a-fA-F]{0,2}>/gi, '<span style="color:#$1">');
  text = text.replace(/<\/color>/gi, '</span>');
  text = text.replace(/\{LAYOUT_PC#([^}]*)\}/g, '$1');
  text = text.replace(/\{LAYOUT_[^#]+#[^}]*\}/g, '');
  text = text.replace(/\{LINK#[^}]*\}/g, '');
  text = text.replace(/\{\/LINK\}/g, '');
  text = text.replace(/\\n/g, '\n');
  text = text.replace(/\n/g, '<br>');
  return sanitizeWikiHtml(text);
}

function sanitizeWikiHtml(rawHtml) {
  if (!rawHtml) return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = String(rawHtml);

  const allowedTags = new Set(['P', 'BR', 'SPAN', 'STRONG', 'B', 'EM', 'I', 'UL', 'OL', 'LI', 'DIV', 'IMG']);
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if (!allowedTags.has(child.tagName)) {
          const text = document.createTextNode(child.textContent || '');
          child.replaceWith(text);
          continue;
        }
        for (const attr of Array.from(child.attributes)) {
          const name = attr.name.toLowerCase();
          if (child.tagName === 'IMG' && name === 'src' && /^https?:\/\//i.test(attr.value)) {
            child.setAttribute('loading', 'lazy');
            child.setAttribute('referrerpolicy', 'no-referrer');
            continue;
          }
          if (name === 'style') {
            const colorMatch = attr.value.match(/color\s*:\s*(#[0-9a-fA-F]{3,8}|rgb\([^)]+\))/i);
            if (colorMatch) child.setAttribute('style', `color:${colorMatch[1]}`);
            else child.removeAttribute('style');
            continue;
          }
          child.removeAttribute(attr.name);
        }
        walk(child);
      }
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}

function extractFilterTags(filterValues) {
  const tags = [];
  if (!filterValues || typeof filterValues !== 'object') return tags;
  for (const val of Object.values(filterValues)) {
    if (val && Array.isArray(val.values)) {
      for (const v of val.values) {
        if (v && typeof v === 'string') tags.push(v);
      }
    }
  }
  return tags;
}

function updateWikiSourceUI() {
  document.querySelectorAll('[data-wiki-source]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.wikiSource === wikiSource);
  });

  const input = $('wiki-search-input');
  const meta = $('wiki-source-meta');
  if (wikiSource === 'genshintrack') {
    input.placeholder =
      'Buscar guía de personaje en Genshin Track (ej: Arlecchino, Furina, Neuvillette...)';
    meta.textContent = 'Genshin Track · Guías de builds, armas, artefactos y equipos';
  } else if (wikiSource === 'lunaris') {
    input.placeholder =
      'Buscar en Lunaris (EN o ES automático · ej: Cazador Fantasmal, Furina, Zhongli...)';
    meta.textContent = `Lunaris v${lunarisVersion} · EN (traducción automática ES → EN)`;
  } else {
    input.placeholder =
      'Buscar en HoYoWiki (ej: Furina, Lápida del Lobo, Cazador Fantasmal, Azhdaha...)';
    meta.textContent = 'Base oficial de HoYoWiki en español';
  }
}

function renderWikiResults(items, source = wikiSource, { isCharBrowse = false } = {}) {
  const grid = $('wiki-results-grid');
  grid.classList.remove('wiki-char-grid');

  if (!items || items.length === 0) {
    const label = source === 'lunaris' ? 'Lunaris' : 'HoYoWiki';
    grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">No se encontraron resultados en ${label}.</div>`;
    return;
  }

  // Vista estética de tarjetas verticales para Personajes (en Lunaris y en HoYoWiki)
  const allAreChars =
    isCharBrowse ||
    (source === 'lunaris' && items.every((it) => it.category === 'char'));

  if (allAreChars) {
    grid.classList.add('wiki-char-grid');

    if (source === 'lunaris') {
      grid.innerHTML = items
        .map((it) => {
          const art = it.card_url || it.icon_url || '';
          const rClass = it.rarity === 5 ? 'rarity-5' : it.rarity === 4 ? 'rarity-4' : '';
          const sub = [it.element && it.element !== 'None' ? it.element : '', it.rarity ? `${it.rarity}★` : '']
            .filter(Boolean)
            .join(' · ');
          return `
            <button
              type="button"
              class="wiki-char-card ${rClass}"
              data-lunaris-cat="char"
              data-lunaris-id="${escapeHtml(it.id)}"
            >
              ${
                art
                  ? `<img class="wiki-char-art" src="${escapeHtml(art)}" alt="${escapeHtml(it.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
                  : ''
              }
              <div class="wiki-char-badges">
                ${
                  it.element_icon
                    ? `<img class="wiki-char-badge-icon" src="${escapeHtml(it.element_icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
                    : ''
                }
                ${
                  it.weapon_icon
                    ? `<img class="wiki-char-badge-icon" src="${escapeHtml(it.weapon_icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
                    : ''
                }
              </div>
              <div class="wiki-char-overlay">
                <span class="wiki-char-name">${escapeHtml(it.name)}</span>
                ${sub ? `<span class="wiki-char-sub">${escapeHtml(sub)}</span>` : ''}
              </div>
            </button>
          `;
        })
        .join('');
      return;
    }

    // HoYoWiki Personajes con la misma estética vertical
    grid.innerHTML = items
      .map((it) => {
        const tags = extractFilterTags(it.filter_values);
        const rarityTag = tags.find((t) => /5|4/.test(t)) || '';
        const rClass = rarityTag.includes('5') ? 'rarity-5' : rarityTag.includes('4') ? 'rarity-4' : '';
        const sub = tags.slice(0, 2).join(' · ');
        return `
          <button
            type="button"
            class="wiki-char-card ${rClass}"
            data-wiki-entry-id="${escapeHtml(it.entry_page_id)}"
          >
            ${
              it.icon_url
                ? `<img class="wiki-char-art" src="${escapeHtml(it.icon_url)}" alt="${escapeHtml(it.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
                : ''
            }
            <div class="wiki-char-overlay">
              <span class="wiki-char-name">${escapeHtml(it.name)}</span>
              ${sub ? `<span class="wiki-char-sub">${escapeHtml(sub)}</span>` : ''}
            </div>
          </button>
        `;
      })
      .join('');
    return;
  }

  // Vista estándar de tarjetas horizontales (Armas, Artefactos, Enemigos, Materiales o búsqueda mixta)
  if (source === 'lunaris') {
    grid.innerHTML = items
      .map((it) => {
        const subParts = [];
        if (it.category_label) subParts.push(it.category_label);
        if (it.element && it.element !== 'None') subParts.push(it.element);
        if (it.rarity) subParts.push(`${it.rarity}★`);
        const subtitle = subParts.join(' · ');
        return `
          <button
            type="button"
            class="wiki-result-card"
            data-lunaris-cat="${escapeHtml(it.category || lunarisActiveCat)}"
            data-lunaris-id="${escapeHtml(it.id)}"
          >
            ${
              it.icon_url
                ? `<img class="wiki-result-icon" src="${escapeHtml(it.icon_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
                : ''
            }
            <div class="wiki-result-info">
              <span class="wiki-result-name">${escapeHtml(it.name)}</span>
              <span class="wiki-result-sub">${escapeHtml(subtitle)}</span>
            </div>
          </button>
        `;
      })
      .join('');
    return;
  }

  grid.innerHTML = items
    .map((it) => {
      const tags = extractFilterTags(it.filter_values).slice(0, 3).join(' · ');
      const subtitle = it.menu_name || tags || (it.desc ? it.desc.replace(/<[^>]+>/g, '').slice(0, 60) : '');
      return `
        <button type="button" class="wiki-result-card" data-wiki-entry-id="${escapeHtml(it.entry_page_id)}">
          ${
            it.icon_url
              ? `<img class="wiki-result-icon" src="${escapeHtml(it.icon_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
              : ''
          }
          <div class="wiki-result-info">
            <span class="wiki-result-name">${escapeHtml(it.name)}</span>
            <span class="wiki-result-sub">${escapeHtml(subtitle)}</span>
          </div>
        </button>
      `;
    })
    .join('');
}

let gtFilterElement = 'all';
let gtFilterRarity = 'all';

const GT_ELEMENT_COLORS = {
  pyro: { accent: '#ef6a42', soft: 'rgba(239,106,66,0.16)', text: '#ff8a65', name: 'Pyro' },
  hydro: { accent: '#3898ec', soft: 'rgba(56,152,236,0.16)', text: '#6bb8ff', name: 'Hydro' },
  electro: { accent: '#a96cf0', soft: 'rgba(169,108,240,0.16)', text: '#c597ff', name: 'Electro' },
  cryo: { accent: '#22d3ee', soft: 'rgba(34,211,238,0.15)', text: '#67e8f9', name: 'Cryo' },
  anemo: { accent: '#34d399', soft: 'rgba(52,211,153,0.15)', text: '#6ee7b7', name: 'Anemo' },
  geo: { accent: '#e6c268', soft: 'rgba(230,194,104,0.16)', text: '#f3d98c', name: 'Geo' },
  dendro: { accent: '#84cc16', soft: 'rgba(132,204,22,0.16)', text: '#a3e635', name: 'Dendro' }
};

function gtCdnUrl(path) {
  const s = String(path || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return `https://cdn.genshintrack.com/${s.replace(/^\/+/, '')}`;
}

function gtFindCharMeta(name = '', slug = '') {
  const n = String(name || '').trim().toLowerCase();
  const s = String(slug || '').replace(/-/g, ' ').trim().toLowerCase();
  return (state.characters || []).find((c) => {
    const cn = String(c.name || '').trim().toLowerCase();
    return cn === n || cn === s;
  }) || null;
}

function gtParagraphs(text) {
  if (!text) return '';
  return String(text)
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function gtFormatDate(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '';
  }
}

function gtCap(s) {
  const str = String(s || '').trim();
  return str ? str[0].toUpperCase() + str.slice(1) : '';
}

function gtRoleBadge(role) {
  const r = String(role || '').toLowerCase();
  if (r === 'bis') return `<span class="gt-role-pill gt-role-bis">BiS</span>`;
  if (r === 'alt_5') return `<span class="gt-role-pill gt-role-alt5">Alt 5★</span>`;
  if (r === 'bp') return `<span class="gt-role-pill gt-role-bp">BP</span>`;
  if (r === 'f2p') return `<span class="gt-role-pill gt-role-f2p">F2P</span>`;
  return '';
}

function gtPriorityMeter(priority) {
  const p = String(priority || '').toLowerCase();
  let bars = 0;
  let label = '';
  let cls = 'gt-prio-none';
  if (p === 'low') { bars = 1; label = 'Low'; cls = 'gt-prio-low'; }
  else if (p === 'medium') { bars = 2; label = 'Medium'; cls = 'gt-prio-med'; }
  else if (p === 'high') { bars = 3; label = 'High'; cls = 'gt-prio-high'; }
  else return '';
  return `
    <div class="gt-hero-prio">
      <span class="gt-hero-prio-label">Constellation priority</span>
      <span class="gt-hero-prio-meter ${cls}">
        <span class="gt-bar ${bars >= 1 ? 'filled' : ''}"></span>
        <span class="gt-bar ${bars >= 2 ? 'filled' : ''}"></span>
        <span class="gt-bar ${bars >= 3 ? 'filled' : ''}"></span>
        <span class="gt-hero-prio-text">${label}</span>
      </span>
    </div>
  `;
}

function gtSectionCard(title, bodyHtml, { collapsible = false, open = true, id = '' } = {}) {
  const glow = `
    <div class="gt-sc-edge" aria-hidden="true">
      <div class="gt-sc-edge-line"></div>
      <div class="gt-sc-edge-glow"></div>
    </div>
  `;
  if (collapsible) {
    return `
      <div class="gt-sc ${open ? 'is-open' : ''}" data-gt-collapsible>
        ${glow}
        <button type="button" class="gt-sc-toggle" aria-expanded="${open ? 'true' : 'false'}" ${id ? `aria-controls="${id}"` : ''}>
          <span class="gt-sc-title"><span class="gt-chevron">›</span>${escapeHtml(title)}</span>
        </button>
        <div class="gt-sc-body" ${id ? `id="${id}"` : ''} ${open ? '' : 'hidden'}>${bodyHtml}</div>
      </div>
    `;
  }
  return `
    <div class="gt-sc">
      ${glow}
      <div class="gt-sc-head"><h3 class="gt-sc-title">${escapeHtml(title)}</h3></div>
      <div class="gt-sc-body">${bodyHtml}</div>
    </div>
  `;
}

function gtRenderBuildPanel(build) {
  if (!build) return `<p class="muted">No hay builds disponibles.</p>`;

  const weapons = Array.isArray(build.weaponOptions)
    ? [...build.weaponOptions].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    : [];
  const artifacts = Array.isArray(build.artifactOptions)
    ? [...build.artifactOptions].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    : [];

  const weaponsHtml = weapons.length
    ? `<div class="gt-weapons-grid">${weapons
        .map((wo) => {
          const w = wo.weapon || {};
          const rarity = Number(w.rarity) || 4;
          const isBis = String(wo.role || '').toLowerCase() === 'bis';
          const img = gtCdnUrl(w.imageUrl);
          const infoPayload = encodeURIComponent(
            JSON.stringify({
              title: w.name || wo.name || 'Weapon',
              subtitle: `${'★'.repeat(rarity)} · ${gtCap(w.type)} · ${w.substat || ''}`,
              meta: [w.source ? `Source: ${w.source}` : '', wo.recRefinement ? `Recommended: R${wo.recRefinement}` : ''].filter(Boolean).join(' · '),
              sections: [
                w.passive ? { label: 'PASSIVE EFFECT', text: w.passive } : null,
                wo.note ? { label: 'GUIDE NOTE', text: wo.note } : null,
                wo.refinementNote ? { label: 'REFINEMENT NOTE', text: wo.refinementNote } : null
              ].filter(Boolean),
              image: img,
              rarity
            })
          );
          return `
            <div class="gt-weapon-card ${isBis ? 'is-bis' : ''}" data-gt-modal="${infoPayload}" role="button" tabindex="0">
              <div class="gt-item-box gt-rar-${rarity} gt-weapon-icon">
                ${img ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(w.name || wo.name)}" referrerpolicy="no-referrer" loading="lazy" />` : ''}
              </div>
              <div class="gt-weapon-info">
                <div class="gt-weapon-top">
                  ${gtRoleBadge(wo.role)}
                  <span class="gt-stars gt-stars-${rarity}">${'★'.repeat(rarity)}</span>
                  ${wo.note || w.passive ? `<span class="gt-info-dot" title="Ver pasiva y notas">?</span>` : ''}
                </div>
                <div class="gt-item-name">${escapeHtml(w.name || wo.name)}</div>
                <div class="gt-weapon-meta">
                  <span>${escapeHtml(w.substat || '')}</span>
                  ${w.source ? `<span class="gt-dot">·</span><span>${escapeHtml(w.source)}</span>` : ''}
                  ${wo.recRefinement ? `<span class="gt-ref-pill">R${wo.recRefinement}</span>` : ''}
                </div>
              </div>
            </div>
          `;
        })
        .join('')}</div>`
    : `<p class="muted small">Sin armas listadas.</p>`;

  const firstArt = artifacts[0] || {};
  const artSetsHtml = artifacts.length
    ? `<div class="gt-artifacts-grid">${artifacts
        .map((ao, idx) => {
          const s1 = ao.set || {};
          const s2 = ao.set2 || null;
          const isRec = idx === 0;
          const img1 = gtCdnUrl(s1.imageUrl);
          const img2 = s2 ? gtCdnUrl(s2.imageUrl) : '';
          const setName = s2 ? `${s1.name || ao.setName} / ${s2.name || ao.setName2}` : (s1.name || ao.setName);
          const infoPayload = encodeURIComponent(
            JSON.stringify({
              title: setName,
              subtitle: s2 ? '2-Piece + 2-Piece' : '4-Piece Set',
              meta: s1.source ? `Domain: ${s1.source}` : '',
              sections: [
                s1.twoPieceEffect ? { label: `${s1.name || ao.setName} · 2-PIECE`, text: s1.twoPieceEffect } : null,
                !s2 && s1.fourPieceEffect ? { label: '4-PIECE EFFECT', text: s1.fourPieceEffect } : null,
                s2?.twoPieceEffect ? { label: `${s2.name || ao.setName2} · 2-PIECE`, text: s2.twoPieceEffect } : null,
                ao.notes ? { label: 'GUIDE NOTE', text: ao.notes } : null
              ].filter(Boolean),
              image: img1,
              rarity: Number(s1.rarity) || 5
            })
          );
          return `
            <div class="gt-artifact-card ${isRec ? 'is-rec' : ''}" data-gt-modal="${infoPayload}" role="button" tabindex="0">
              <div class="gt-art-icons">
                <div class="gt-item-box gt-rar-${Number(s1.rarity) || 5} gt-art-icon">
                  ${img1 ? `<img src="${escapeHtml(img1)}" alt="${escapeHtml(s1.name || ao.setName)}" referrerpolicy="no-referrer" loading="lazy" />` : ''}
                </div>
                ${img2 ? `<div class="gt-item-box gt-rar-${Number(s2.rarity) || 5} gt-art-icon gt-art-icon-2"><img src="${escapeHtml(img2)}" alt="${escapeHtml(s2.name)}" referrerpolicy="no-referrer" loading="lazy" /></div>` : ''}
              </div>
              <div class="gt-art-info">
                <div class="gt-item-name">${escapeHtml(setName)}</div>
                <div class="gt-art-pills">
                  <span class="gt-pill-neutral">${s2 ? '2pc + 2pc' : '4-Piece'}</span>
                  ${isRec ? `<span class="gt-pill-rec">Recommended</span>` : ''}
                  <span class="gt-info-dot" title="Ver bonos del set">?</span>
                </div>
              </div>
            </div>
          `;
        })
        .join('')}</div>`
    : `<p class="muted small">Sin artefactos listados.</p>`;

  const mainStatsHtml = `
    <div class="gt-mainstats-grid">
      <div class="gt-mainstat-col">
        <div class="gt-stat-label">SANDS</div>
        <div class="gt-stat-value">${escapeHtml(firstArt.sandsStat || '—')}</div>
        ${firstArt.sandsNote ? `<div class="gt-stat-note">${escapeHtml(firstArt.sandsNote)}</div>` : ''}
      </div>
      <div class="gt-mainstat-col">
        <div class="gt-stat-label">GOBLET</div>
        <div class="gt-stat-value">${escapeHtml(firstArt.gobletStat || '—')}</div>
        ${firstArt.gobletNote ? `<div class="gt-stat-note">${escapeHtml(firstArt.gobletNote)}</div>` : ''}
      </div>
      <div class="gt-mainstat-col">
        <div class="gt-stat-label">CIRCLET</div>
        <div class="gt-stat-value">${escapeHtml(firstArt.circletStat || '—')}</div>
        ${firstArt.circletNote ? `<div class="gt-stat-note">${escapeHtml(firstArt.circletNote)}</div>` : ''}
      </div>
    </div>
  `;

  const subStats = Array.isArray(firstArt.subStats) ? firstArt.subStats : [];
  const subStatsHtml = subStats.length
    ? `
      <div class="gt-substats">
        <div class="gt-stat-label">Priority Sub Stats</div>
        <div class="gt-substat-pills">
          ${subStats.map((st) => `<span class="gt-substat-pill">${escapeHtml(st)}</span>`).join('')}
        </div>
      </div>
    `
    : '';

  const priorityArr = Array.isArray(build.talentPriority) ? build.talentPriority : [];
  const talentBodyHtml = `
    ${
      priorityArr.length
        ? `<div class="gt-talent-prio">${priorityArr
            .map((tp, i) => `<span class="gt-talent-prio-pill"><span class="gt-tp-num">${i + 1}.</span>${escapeHtml(tp)}</span>`)
            .join('')}</div>`
        : ''
    }
    <div class="gt-talent-boxes">
      <div class="gt-talent-box"><div class="gt-stat-label">NORMAL ATK</div><div class="gt-talent-lvl">${build.talentNormalRec ?? '—'}</div></div>
      <div class="gt-talent-box"><div class="gt-stat-label">ELEM. SKILL</div><div class="gt-talent-lvl">${build.talentSkillRec ?? '—'}</div></div>
      <div class="gt-talent-box"><div class="gt-stat-label">ELEM. BURST</div><div class="gt-talent-lvl">${build.talentBurstRec ?? '—'}</div></div>
    </div>
    ${build.talentNotes ? `<div class="gt-prose">${gtParagraphs(build.talentNotes)}</div>` : ''}
  `;

  return `
    ${gtSectionCard(`WEAPON · Lv. ${build.recLevel || 90}`, weaponsHtml)}
    ${gtSectionCard('ARTIFACTS', artSetsHtml + mainStatsHtml + subStatsHtml)}
    <div class="gt-targets-grid">
      ${gtSectionCard('TALENT TARGETS', talentBodyHtml)}
      ${build.statThresholds ? gtSectionCard('STAT TARGETS', `<div class="gt-prose gt-stat-targets">${gtParagraphs(build.statThresholds)}</div>`) : ''}
    </div>
  `;
}

function gtShowDetailModal(payload) {
  let overlay = document.getElementById('gt-detail-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'gt-detail-overlay';
    overlay.className = 'gt-modal-overlay';
    overlay.innerHTML = `<div class="gt-modal-card" role="dialog" aria-modal="true"></div>`;
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.classList.remove('is-visible');
    });
    document.body.appendChild(overlay);
  }
  const card = overlay.querySelector('.gt-modal-card');
  const rarity = Number(payload.rarity) || 5;
  card.innerHTML = `
    <div class="gt-modal-head">
      ${payload.image ? `<div class="gt-item-box gt-rar-${rarity} gt-modal-icon"><img src="${escapeHtml(payload.image)}" alt="" referrerpolicy="no-referrer" /></div>` : ''}
      <div class="gt-modal-titles">
        <h3>${escapeHtml(payload.title || '')}</h3>
        ${payload.subtitle ? `<div class="gt-modal-sub">${escapeHtml(payload.subtitle)}</div>` : ''}
        ${payload.meta ? `<div class="gt-modal-meta">${escapeHtml(payload.meta)}</div>` : ''}
      </div>
      <button type="button" class="gt-modal-close" aria-label="Cerrar">✕</button>
    </div>
    <div class="gt-modal-body">
      ${(payload.sections || [])
        .map(
          (sec) => `
          <div class="gt-modal-sec">
            <div class="gt-stat-label">${escapeHtml(sec.label)}</div>
            <div class="gt-prose">${gtParagraphs(sec.text)}</div>
          </div>
        `
        )
        .join('')}
    </div>
  `;
  card.querySelector('.gt-modal-close').addEventListener('click', () => {
    overlay.classList.remove('is-visible');
  });
  overlay.classList.add('is-visible');
}

function gtBindGuideInteractions(container, builds) {
  // Collapsible SectionCards
  container.querySelectorAll('[data-gt-collapsible] > .gt-sc-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('[data-gt-collapsible]');
      const body = card.querySelector('.gt-sc-body');
      const isOpen = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
      card.classList.toggle('is-open', !isOpen);
      body.hidden = isOpen;
    });
  });

  // Weapon & Artifact detail modals
  const bindModals = (scope) => {
    scope.querySelectorAll('[data-gt-modal]').forEach((el) => {
      const open = () => {
        try {
          const payload = JSON.parse(decodeURIComponent(el.dataset.gtModal));
          gtShowDetailModal(payload);
        } catch {
          // ignore
        }
      };
      el.addEventListener('click', open);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });
  };
  bindModals(container);

  // Build tabs
  container.querySelectorAll('[data-gt-build-idx]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const idx = Number(tab.dataset.gtBuildIdx);
      const build = builds[idx];
      if (!build) return;
      container.querySelectorAll('[data-gt-build-idx]').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      const recLv = container.querySelector('#gt-build-reclv');
      if (recLv) recLv.textContent = String(build.recLevel || 90);
      const lvBadge = container.querySelector('#gt-build-lv90-badge');
      if (lvBadge) lvBadge.classList.toggle('hidden', !build.level90Matters);
      const target = container.querySelector('#gt-build-content');
      if (target) {
        target.innerHTML = gtRenderBuildPanel(build);
        bindModals(target);
      }
    });
  });

  // Teams single-open accordion
  const teamItems = container.querySelectorAll('[data-gt-team-item]');
  teamItems.forEach((item) => {
    const toggle = item.querySelector('.gt-team-toggle');
    const body = item.querySelector('.gt-team-body');
    toggle?.addEventListener('click', () => {
      const willOpen = toggle.getAttribute('aria-expanded') !== 'true';
      teamItems.forEach((other) => {
        const ot = other.querySelector('.gt-team-toggle');
        const ob = other.querySelector('.gt-team-body');
        const openThis = other === item && willOpen;
        ot?.setAttribute('aria-expanded', openThis ? 'true' : 'false');
        other.classList.toggle('is-open', openThis);
        if (ob) ob.hidden = !openThis;
      });
    });
  });

  // Inner rotation accordions
  container.querySelectorAll('.gt-rot-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = btn.closest('.gt-rot-box');
      const body = box.querySelector('.gt-rot-body');
      const isOpen = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
      box.classList.toggle('is-open', !isOpen);
      body.hidden = isOpen;
    });
  });

  // Team member links -> open teammate guide
  container.querySelectorAll('[data-gt-member-slug]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openGenshinTrackGuide(btn.dataset.gtMemberSlug, btn.dataset.gtMemberName || '');
    });
  });
}

function renderGenshinTrackGuideStructured(guide, url, slug) {
  const ch = guide.character || {};
  const elKey = String(ch.element || '').toLowerCase();
  const elTheme = GT_ELEMENT_COLORS[elKey] || GT_ELEMENT_COLORS.cryo;
  const rarity = Number(ch.rarity) || 5;
  const weaponType = gtCap(ch.weaponType || '');
  const splashUrl = gtCdnUrl(ch.splashUrl);
  const focusY = Number.isFinite(Number(ch.splashFocusY)) ? Number(ch.splashFocusY) : 25;
  const updatedStr = gtFormatDate(guide.lastUpdated || ch.guideUpdatedAt);

  const elIconUrl = elTheme.name ? `https://cdn.genshintrack.com/icons/elements/${elTheme.name}.svg` : '';
  const wIconUrl = weaponType ? `https://cdn.genshintrack.com/icons/weapons/${weaponType}.webp` : '';

  // SKILLS
  const skills = Array.isArray(guide.skills) ? guide.skills : [];
  const activeSkills = skills.filter((s) => ['na', 'e', 'q'].includes(String(s.slot).toLowerCase()));
  const passiveSkills = skills.filter((s) => ['a1', 'a4'].includes(String(s.slot).toLowerCase()));
  const additionalSkills = skills.filter((s) => !['na', 'e', 'q', 'a1', 'a4'].includes(String(s.slot).toLowerCase()));
  const slotLabels = {
    na: 'NORMAL ATTACK',
    e: 'ELEMENTAL SKILL',
    q: 'ELEMENTAL BURST',
    a1: '1st Ascension Passive',
    a4: '4th Ascension Passive'
  };

  const skillsHtml = `
    <div class="gt-skills-grid">
      ${activeSkills
        .map((s) => {
          const sl = String(s.slot || '').toLowerCase();
          return `
            <div class="gt-skill-card">
              <div class="gt-skill-head">
                <span class="gt-slot-badge">${escapeHtml(sl.toUpperCase())}</span>
                <span class="gt-slot-label">${escapeHtml(slotLabels[sl] || sl.toUpperCase())}</span>
              </div>
              <div class="gt-skill-name">${escapeHtml(s.name || '')}</div>
              <div class="gt-prose">${gtParagraphs(s.summary)}</div>
            </div>
          `;
        })
        .join('')}
    </div>
    ${
      passiveSkills.length
        ? `<div class="gt-passives-list">${passiveSkills
            .map((s) => {
              const sl = String(s.slot || '').toLowerCase();
              return `
                <div class="gt-passive-row">
                  <span class="gt-slot-badge">${escapeHtml(sl.toUpperCase())}</span>
                  <div class="gt-passive-text">
                    <div class="gt-skill-name">${escapeHtml(s.name || '')} <span class="gt-passive-sub">${escapeHtml(slotLabels[sl] || '')}</span></div>
                    <div class="gt-prose">${gtParagraphs(s.summary)}</div>
                  </div>
                </div>
              `;
            })
            .join('')}</div>`
        : ''
    }
    ${
      additionalSkills.length
        ? `<div class="gt-additional-wrap">
            <div class="gt-additional-title">ADDITIONAL TALENTS</div>
            <div class="gt-passives-list">${additionalSkills
              .map(
                (s) => `
                  <div class="gt-passive-row">
                    <span class="gt-slot-badge">+</span>
                    <div class="gt-passive-text">
                      <div class="gt-skill-name">${escapeHtml(s.name || '')} <span class="gt-passive-sub">Additional Talent</span></div>
                      <div class="gt-prose">${gtParagraphs(s.summary)}</div>
                    </div>
                  </div>
                `
              )
              .join('')}</div>
          </div>`
        : ''
    }
  `;

  // BUILDS
  const builds = Array.isArray(guide.builds)
    ? [...guide.builds].sort((a, b) => (a.sortOrder ?? 99) - (b.sortOrder ?? 99))
    : [];
  const firstBuild = builds[0] || null;
  const buildSectionHtml = builds.length
    ? `
      <div class="gt-build-shell">
        <div class="gt-build-bar">
          <h3 class="gt-sc-title">BUILD</h3>
          <div class="gt-build-tabs" role="tablist" aria-label="Select build">
            ${builds
              .map(
                (b, idx) => `<button type="button" class="gt-build-tab ${idx === 0 ? 'active' : ''}" role="tab" aria-selected="${idx === 0 ? 'true' : 'false'}" data-gt-build-idx="${idx}">${escapeHtml(b.label || `Build ${idx + 1}`)}</button>`
              )
              .join('')}
          </div>
          <div class="gt-build-meta">
            <span class="gt-reclv">Recommended Lv. <strong id="gt-build-reclv">${firstBuild?.recLevel || 90}</strong></span>
            <span id="gt-build-lv90-badge" class="gt-lv90-badge ${firstBuild?.level90Matters ? '' : 'hidden'}">★ Level 90 matters</span>
          </div>
        </div>
        <div id="gt-build-content" class="gt-build-content">${gtRenderBuildPanel(firstBuild)}</div>
      </div>
    `
    : '';

  // CONSTELLATIONS
  const cons = Array.isArray(guide.constellations)
    ? [...guide.constellations].sort((a, b) => (a.level ?? 0) - (b.level ?? 0))
    : [];
  const consHtml = cons.length
    ? `<div class="gt-cons-list">${cons
        .map(
          (c) => `
          <div class="gt-con-row">
            <span class="gt-con-badge">C${escapeHtml(String(c.level))}</span>
            <div class="gt-passive-text">
              <div class="gt-skill-name">${escapeHtml(c.name || '')}</div>
              <div class="gt-prose">${gtParagraphs(c.summary)}</div>
            </div>
          </div>
        `
        )
        .join('')}</div>`
    : '';

  // TEAMS
  const teams = Array.isArray(guide.teams) ? guide.teams : [];
  const teamsHtml = teams.length
    ? `<div class="gt-teams-list">${teams
        .map((t, tIdx) => {
          const isOpen = tIdx === 0;
          const rosters = Array.isArray(t.rosters) ? t.rosters : [];
          const rostersHtml = rosters
            .map((r) => {
              const members = Array.isArray(r.members)
                ? [...r.members].sort((a, b) => (a.slotOrder ?? 0) - (b.slotOrder ?? 0))
                : [];
              return `
                <div class="gt-roster-block">
                  <div class="gt-roster-grid">
                    ${members
                      .map((m) => {
                        const mEl = String(m.element || '').toLowerCase();
                        const mTheme = GT_ELEMENT_COLORS[mEl] || GT_ELEMENT_COLORS.cryo;
                        const isSelf = String(m.characterId || '').toLowerCase() === String(ch.id || slug).toLowerCase();
                        const portrait = gtCdnUrl(m.portraitUrl || `characters/${m.characterId}.png`);
                        const clickable = m.hasGuide && !isSelf;
                        return `
                          <div class="gt-member ${isSelf ? 'is-self' : ''}">
                            <${clickable ? `button type="button" data-gt-member-slug="${escapeHtml(m.characterId)}" data-gt-member-name="${escapeHtml(m.name)}"` : 'div'} class="gt-member-avatar ${isSelf ? 'is-self' : ''}" style="--m-color:${mTheme.accent};--m-soft:${mTheme.soft};">
                              ${portrait ? `<img src="${escapeHtml(portrait)}" alt="${escapeHtml(m.name)}" referrerpolicy="no-referrer" loading="lazy" />` : ''}
                            </${clickable ? 'button' : 'div'}>
                            <div class="gt-member-name ${isSelf ? 'is-self' : ''}">${escapeHtml(m.name || '')}</div>
                            <div class="gt-member-role">${escapeHtml(m.role || '')}</div>
                          </div>
                        `;
                      })
                      .join('')}
                  </div>
                  ${
                    r.rotation
                      ? `<div class="gt-rot-box">
                          <button type="button" class="gt-rot-toggle" aria-expanded="false">
                            <span class="gt-chevron">›</span><span>ROTATION</span>
                          </button>
                          <div class="gt-rot-body" hidden>${gtParagraphs(r.rotation)}</div>
                        </div>`
                      : ''
                  }
                </div>
              `;
            })
            .join('');
          return `
            <div class="gt-team-item ${isOpen ? 'is-open' : ''}" data-gt-team-item>
              <button type="button" class="gt-team-toggle" aria-expanded="${isOpen ? 'true' : 'false'}">
                <span class="gt-chevron">›</span>
                <span class="gt-team-name">${escapeHtml(t.name || 'Team')}</span>
                ${t.archetype ? `<span class="gt-team-arch">${escapeHtml(t.archetype)}</span>` : ''}
              </button>
              <div class="gt-team-body" ${isOpen ? '' : 'hidden'}>
                ${rostersHtml}
                ${t.notes ? `<div class="gt-team-notes"><div class="gt-sc-title" style="margin-bottom:6px;">NOTES</div><div class="gt-prose">${gtParagraphs(t.notes)}</div></div>` : ''}
              </div>
            </div>
          `;
        })
        .join('')}</div>`
    : '';

  // FARMING MATERIALS
  const mats = guide.materials || {};
  const renderMatCol = (label, list) => {
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length) return '';
    return `
      <div class="gt-mat-col">
        <div class="gt-stat-label">${escapeHtml(label)}</div>
        <div class="gt-mat-rows">
          ${arr
            .map((grp) => {
              const tiers = Array.isArray(grp.tiers) ? grp.tiers : [];
              const rots = tiers.length === 4 ? [-6, -2, 2, 6] : tiers.length === 3 ? [-6, 0, 6] : [0];
              const fanHtml = tiers
                .map((tr, i) => {
                  const rot = rots[i] ?? 0;
                  const img = gtCdnUrl(tr.imageUrl);
                  return `<div class="gt-mat-icon" style="transform:rotate(${rot}deg);z-index:${i + 1};">${img ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(tr.name || '')}" title="${escapeHtml(tr.name || '')}" referrerpolicy="no-referrer" loading="lazy" />` : ''}</div>`;
                })
                .join('');
              const days = Array.isArray(grp.days) ? grp.days : [];
              return `
                <div class="gt-mat-row">
                  <div class="gt-mat-fan">${fanHtml}</div>
                  <div class="gt-mat-text">
                    <div class="gt-mat-label">${escapeHtml(grp.label || '')}</div>
                    ${grp.caption ? `<div class="gt-mat-cap">${escapeHtml(grp.caption)}</div>` : ''}
                  </div>
                  ${days.length ? `<div class="gt-mat-days">${days.map((d) => `<span class="gt-day-pill">${escapeHtml(d)}</span>`).join('')}</div>` : ''}
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  };
  const materialsHtml =
    (Array.isArray(mats.talent) && mats.talent.length) || (Array.isArray(mats.ascension) && mats.ascension.length)
      ? `<div class="gt-mats-grid">${renderMatCol('TALENT LEVELING', mats.talent)}${renderMatCol('ASCENSION', mats.ascension)}</div>`
      : '';

  return `
    <div class="gt-sheet" style="--gt-accent:${elTheme.accent};--gt-accent-soft:${elTheme.soft};--gt-accent-text:${elTheme.text};">
      <div class="gt-hero">
        ${splashUrl ? `<img class="gt-hero-splash" src="${escapeHtml(splashUrl)}" alt="" style="object-position:center ${focusY}%;" referrerpolicy="no-referrer" />` : ''}
        <div class="gt-hero-fade-x"></div>
        <div class="gt-hero-fade-y"></div>
        <div class="gt-hero-content">
          <div class="gt-hero-left">
            <div class="gt-hero-kicker">BUILD GUIDE</div>
            <h2 class="gt-hero-title">${escapeHtml(ch.name || slug)}</h2>
            <div class="gt-hero-meta">
              <span class="gt-stars gt-stars-${rarity}">${'★'.repeat(rarity)}</span>
              ${elIconUrl ? `<span class="gt-hero-chip"><img src="${escapeHtml(elIconUrl)}" alt="" referrerpolicy="no-referrer" /><span class="gt-el-text">${escapeHtml(elTheme.name)}</span></span>` : ''}
              ${wIconUrl ? `<span class="gt-hero-chip"><img src="${escapeHtml(wIconUrl)}" alt="" referrerpolicy="no-referrer" class="gt-w-icon" /><span>${escapeHtml(weaponType)}</span></span>` : ''}
            </div>
            <div class="gt-hero-author">
              By <a href="https://www.youtube.com/@Doro44c" target="_blank" rel="noopener">Doro44</a> and his team ·
              <a href="${escapeHtml(url)}" target="_blank" rel="noopener">Genshin Track ↗</a>
            </div>
          </div>
          ${gtPriorityMeter(ch.constellationPriority)}
        </div>
      </div>
      ${updatedStr ? `<div class="gt-updated-bar"><span class="gt-accent-label">Last updated:</span> ${escapeHtml(updatedStr)}</div>` : ''}
      <div class="gt-sections">
        ${ch.overview ? gtSectionCard('OVERVIEW', `<div class="gt-prose">${gtParagraphs(ch.overview)}</div>`) : ''}
        ${skills.length ? gtSectionCard('SKILLS', skillsHtml, { collapsible: true, open: true, id: 'gt-skills-body' }) : ''}
        ${buildSectionHtml}
        ${consHtml ? gtSectionCard('CONSTELLATIONS', consHtml, { collapsible: true, open: false, id: 'gt-cons-body' }) : ''}
        ${teamsHtml ? gtSectionCard('TEAMS', teamsHtml, { collapsible: true, open: true, id: 'gt-teams-body' }) : ''}
        ${materialsHtml ? gtSectionCard('FARMING MATERIALS', materialsHtml) : ''}
      </div>
    </div>
  `;
}

async function openGenshinTrackGuide(slug, name = '', meta = null) {
  $('wiki-browse-view').classList.add('hidden');
  $('wiki-entry-view').classList.remove('hidden');
  $('wiki-entry-content').innerHTML = `<div class="empty-state">Cargando guía de <strong>${escapeHtml(name || slug)}</strong> desde Genshin Track...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'genshintrack_guide', slug }
  });

  if (error || !data?.ok) {
    const msg = await extractEdgeError(error, data);
    $('wiki-entry-content').innerHTML = `<div class="empty-state">No se pudo cargar la guía de Genshin Track: ${escapeHtml(msg)}</div>`;
    return;
  }

  if (data.guide && data.guide.character) {
    const container = $('wiki-entry-content');
    container.innerHTML = renderGenshinTrackGuideStructured(
      data.guide,
      data.url || `https://genshintrack.com/dashboard/guides/${slug}`,
      slug
    );
    gtBindGuideInteractions(container, Array.isArray(data.guide.builds)
      ? [...data.guide.builds].sort((a, b) => (a.sortOrder ?? 99) - (b.sortOrder ?? 99))
      : []);
    return;
  }

  // Fallback limpio si la Edge Function aún no se actualizó a __data.json
  const charMeta = meta || gtFindCharMeta(name, slug);
  const el = charMeta?.element || '';
  const rarity = Number(charMeta?.rarity) === 5 ? 5 : Number(charMeta?.rarity) === 4 ? 4 : 0;
  const elClass = el ? `gt-el-${el.toLowerCase()}` : '';
  const portraitUrl = `https://cdn.genshintrack.com/characters/${slug}.png`;
  const starsHtml = rarity ? `<span class="gt-stars gt-stars-${rarity}">${'★'.repeat(rarity)}</span>` : '';

  $('wiki-entry-content').innerHTML = `
    <div class="gt-guide-shell">
      <div class="gt-guide-hero ${elClass}">
        <img class="gt-guide-hero-portrait" src="${escapeHtml(portraitUrl)}" alt="${escapeHtml(data.title || name || slug)}" referrerpolicy="no-referrer" onerror="this.style.display='none'" />
        <div class="gt-guide-hero-info">
          <div class="gt-guide-hero-kicker">BUILD GUIDE</div>
          <h2>${escapeHtml(data.title || name || slug)}</h2>
          <div class="gt-guide-hero-meta">
            ${starsHtml}
            ${el ? `<span class="gt-badge">${escapeHtml(el)}</span>` : ''}
            <a class="gt-source-link" href="${escapeHtml(data.url || `https://genshintrack.com/dashboard/guides/${slug}`)}" target="_blank" rel="noopener">Ver en Genshin Track ↗</a>
          </div>
          <p class="small muted" style="margin:6px 0 0;">Actualizá la Edge Function <code>hoyolab-sync</code> en Supabase para activar la vista interactiva completa.</p>
        </div>
      </div>
      <div class="kqm-guide-body genshintrack-guide-body">${data.html || '<p class="muted">Sin contenido disponible.</p>'}</div>
    </div>
  `;
}

async function runWikiSearch({
  keyword = '',
  menu_id = wikiActiveMenuId,
  category = lunarisActiveCat
} = {}) {
  $('wiki-entry-view').classList.add('hidden');
  $('wiki-browse-view').classList.remove('hidden');

  const banner = $('wiki-translation-banner');
  banner.classList.add('hidden');
  banner.textContent = '';

  const grid = $('wiki-results-grid');
  grid.classList.remove('wiki-char-grid', 'gt-guides-grid');
  const kw = keyword.trim();

  if (wikiSource === 'genshintrack') {
    if (!genshinTrackGuidesCache) {
      grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Cargando guías de Genshin Track...</div>`;
      const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
        body: { mode: 'genshintrack_list' }
      });
      if (error || !data?.ok) {
        const msg = await extractEdgeError(error, data);
        grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Error consultando Genshin Track: ${escapeHtml(msg)}</div>`;
        return;
      }
      genshinTrackGuidesCache = Array.isArray(data.guides) ? data.guides : [];
    }

    const enriched = genshinTrackGuidesCache.map((g) => {
      const m = gtFindCharMeta(g.name, g.slug);
      return {
        ...g,
        element: g.element || m?.element || '',
        rarity: Number(g.rarity) || (Number(m?.rarity) === 5 ? 5 : Number(m?.rarity) === 4 ? 4 : 0)
      };
    });

    const q = kw.toLowerCase();
    const filtered = enriched.filter((g) => {
      if (q && !g.name.toLowerCase().includes(q) && !g.slug.toLowerCase().includes(q)) return false;
      if (gtFilterElement !== 'all' && g.element.toLowerCase() !== gtFilterElement.toLowerCase()) return false;
      if (gtFilterRarity !== 'all' && String(g.rarity) !== gtFilterRarity) return false;
      return true;
    });

    // Barra de filtros estilo Genshin Track (Elemento + Rareza)
    const elements = ['all', 'Pyro', 'Hydro', 'Electro', 'Cryo', 'Anemo', 'Geo', 'Dendro'];
    const filterBarHtml = `
      <div class="gt-filter-bar" style="grid-column: 1 / -1;">
        <div class="gt-filter-group">
          ${elements
            .map(
              (el) => `<button type="button" class="gt-filter-pill ${gtFilterElement === el ? 'active' : ''}" data-gt-el="${el}">${el === 'all' ? 'Todos' : el}</button>`
            )
            .join('')}
        </div>
        <div class="gt-filter-group">
          <button type="button" class="gt-filter-pill ${gtFilterRarity === 'all' ? 'active' : ''}" data-gt-rarity="all">Todas ★</button>
          <button type="button" class="gt-filter-pill ${gtFilterRarity === '5' ? 'active' : ''}" data-gt-rarity="5">5 ★</button>
          <button type="button" class="gt-filter-pill ${gtFilterRarity === '4' ? 'active' : ''}" data-gt-rarity="4">4 ★</button>
        </div>
      </div>
    `;

    const cardsHtml = filtered.length
      ? filtered
          .map((g) => {
            const elClass = g.element ? `gt-el-${g.element.toLowerCase()}` : '';
            const stars = g.rarity ? `<span class="gt-stars gt-stars-${g.rarity}">${'★'.repeat(g.rarity)}</span>` : '';
            return `
              <button type="button" class="gt-guide-card ${elClass}" data-gt-slug="${escapeHtml(g.slug)}" data-gt-name="${escapeHtml(g.name)}">
                <div class="gt-guide-portrait">
                  <img src="${escapeHtml(g.icon_url)}" alt="${escapeHtml(g.name)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.opacity='0.2'" />
                </div>
                <div class="gt-guide-card-footer">
                  <div class="gt-guide-card-name">${escapeHtml(g.name)}</div>
                  ${stars}
                </div>
              </button>
            `;
          })
          .join('')
      : `<div class="empty-state" style="grid-column: 1 / -1;">No se encontraron guías con los filtros actuales.</div>`;

    grid.classList.add('gt-guides-grid');
    grid.innerHTML = filterBarHtml + cardsHtml;

    grid.querySelectorAll('[data-gt-el]').forEach((btn) => {
      btn.addEventListener('click', () => {
        gtFilterElement = btn.dataset.gtEl;
        runWikiSearch({ keyword: kw });
      });
    });
    grid.querySelectorAll('[data-gt-rarity]').forEach((btn) => {
      btn.addEventListener('click', () => {
        gtFilterRarity = btn.dataset.gtRarity;
        runWikiSearch({ keyword: kw });
      });
    });
    grid.querySelectorAll('[data-gt-slug]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openGenshinTrackGuide(btn.dataset.gtSlug, btn.dataset.gtName);
      });
    });
    return;
  }

  if (wikiSource === 'lunaris') {
    grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Consultando Lunaris...</div>`;

    const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
      body: {
        mode: 'lunaris_search',
        keyword: kw || undefined,
        category: kw ? undefined : category
      }
    });

    if (error || !data?.ok) {
      const msg = await extractEdgeError(error, data);
      grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Error consultando Lunaris: ${escapeHtml(msg)}</div>`;
      return;
    }

    if (data.version) {
      lunarisVersion = String(data.version);
      updateWikiSourceUI();
    }

    if (data.translated_to) {
      banner.textContent = `Traducido vía HoYoWiki: "${data.translated_from}" → "${data.translated_to}"`;
      banner.classList.remove('hidden');
    }

    renderWikiResults(data.items || [], 'lunaris', {
      isCharBrowse: !kw && category === 'char'
    });
    return;
  }

  grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Consultando HoYoWiki...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: {
      mode: 'wiki_search',
      keyword: kw || undefined,
      menu_id: kw ? undefined : menu_id
    }
  });

  if (error || !data?.ok) {
    const msg = await extractEdgeError(error, data);
    grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Error consultando HoYoWiki: ${escapeHtml(msg)}</div>`;
    return;
  }

  renderWikiResults(data.items || [], 'hoyowiki', {
    isCharBrowse: !kw && String(menu_id) === '2'
  });
}

function renderWikiComponent(comp) {
  let parsed = null;
  try {
    parsed = typeof comp.data === 'string' ? JSON.parse(comp.data) : comp.data;
  } catch {
    return '';
  }
  if (!parsed || typeof parsed !== 'object') return '';

  if (Array.isArray(parsed.list) && parsed.list.length > 0 && 'key' in parsed.list[0] && 'value' in parsed.list[0]) {
    const rows = parsed.list
      .map((item) => {
        const val = Array.isArray(item.value) ? item.value.join(', ') : String(item.value || '');
        if (!val.trim()) return '';
        return `
          <div class="wiki-kv-row">
            <span class="wiki-kv-key">${escapeHtml(item.key)}</span>
            <span class="wiki-kv-val">${sanitizeWikiHtml(val)}</span>
          </div>
        `;
      })
      .filter(Boolean)
      .join('');
    return rows ? `<div class="wiki-kv-grid">${rows}</div>` : '';
  }

  if (Array.isArray(parsed.list) && parsed.list.length > 0) {
    const cards = parsed.list
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const title = item.title || item.name || item.key || '';
        const desc = item.desc || item.content || item.text || '';
        const icon = item.icon_url || item.icon || '';
        if (!title && !desc) return '';
        return `
          <div class="wiki-subcard">
            ${icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
            <div style="flex:1; min-width:0;">
              ${title ? `<div style="font-weight:700; margin-bottom:4px;">${escapeHtml(title)}</div>` : ''}
              ${desc ? `<div class="wiki-rich-text">${sanitizeWikiHtml(desc)}</div>` : ''}
            </div>
          </div>
        `;
      })
      .filter(Boolean)
      .join('');
    if (cards) return `<div class="wiki-item-list">${cards}</div>`;
  }

  const directBlocks = [];
  if (parsed.two_set_effect) {
    directBlocks.push(`<div class="wiki-subcard"><div class="wiki-rich-text"><strong>Conjunto de 2 piezas:</strong> ${sanitizeWikiHtml(parsed.two_set_effect)}</div></div>`);
  }
  if (parsed.four_set_effect) {
    directBlocks.push(`<div class="wiki-subcard"><div class="wiki-rich-text"><strong>Conjunto de 4 piezas:</strong> ${sanitizeWikiHtml(parsed.four_set_effect)}</div></div>`);
  }
  if (parsed.desc || parsed.content || parsed.text) {
    directBlocks.push(`<div class="wiki-rich-text">${sanitizeWikiHtml(parsed.desc || parsed.content || parsed.text)}</div>`);
  }
  return directBlocks.join('');
}

function renderWikiEntryPage(page) {
  const tags = extractFilterTags(page.filter_values);
  const tagsHtml = tags.map((t) => `<span class="badge badge-archived">${escapeHtml(t)}</span>`).join('');

  const modulesHtml = (page.modules || [])
    .map((mod) => {
      const compsHtml = (mod.components || [])
        .map((c) => renderWikiComponent(c))
        .filter(Boolean)
        .join('');
      if (!compsHtml) return '';
      return `
        <section class="wiki-section">
          <h4 class="wiki-section-title">${escapeHtml(mod.name || 'Información')}</h4>
          ${compsHtml}
        </section>
      `;
    })
    .filter(Boolean)
    .join('');

  const isCharPage = String(page.menu_id || '') === '2' || String(page.menu_name || '').toLowerCase().includes('personaje');
  const heroHtml = isCharPage
    ? `
      <div class="wiki-char-hero">
        <div class="wiki-char-watermark">${escapeHtml(page.name || '')}</div>
        ${
          page.icon_url
            ? `<img class="wiki-char-hero-avatar" src="${escapeHtml(page.icon_url)}" alt="${escapeHtml(page.name || '')}" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
            : ''
        }
        <h3 class="wiki-char-hero-name">${escapeHtml(page.name || '')}</h3>
        ${tagsHtml ? `<div class="wiki-tag-list" style="position:relative; z-index:1; justify-content:center;">${tagsHtml}</div>` : ''}
        ${page.desc ? `<div class="wiki-char-hero-quote">${sanitizeWikiHtml(page.desc)}</div>` : ''}
      </div>
    `
    : `
      <div class="wiki-article-head">
        ${
          page.icon_url
            ? `<img class="wiki-article-icon" src="${escapeHtml(page.icon_url)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
            : ''
        }
        <div class="wiki-article-title-wrap">
          <h3>${escapeHtml(page.name || '')}</h3>
          ${tagsHtml ? `<div class="wiki-tag-list">${tagsHtml}</div>` : ''}
          ${page.desc ? `<div class="wiki-rich-text muted">${sanitizeWikiHtml(page.desc)}</div>` : ''}
        </div>
      </div>
    `;

  $('wiki-entry-content').innerHTML = `
    <article class="wiki-article-card">
      ${heroHtml}
      ${modulesHtml || '<div class="small muted">Esta entrada no tiene módulos adicionales disponibles.</div>'}
    </article>
  `;
}

const lunarisMaterialsMap = new Map();

function parseLunarisRarityClient(raw) {
  if (typeof raw === 'number' && raw >= 1 && raw <= 5) return raw;
  const s = String(raw || '').toUpperCase();
  if (s.includes('ORANGE') || s === '5') return 5;
  if (s.includes('PURPLE') || s === '4') return 4;
  if (s.includes('BLUE') || s === '3') return 3;
  if (s.includes('GREEN') || s === '2') return 2;
  if (s.includes('WHITE') || s === '1') return 1;
  return null;
}

function renderMaterialChipHtml(matId, count, fallbackIcon = '') {
  const idStr = String(matId || '');
  const meta = lunarisMaterialsMap.get(idStr);
  const name = meta?.enName || `Material #${idStr}`;
  const iconName = meta?.icon || fallbackIcon || `UI_ItemIcon_${idStr}`;
  const iconUrl = lunarisAsset('items', iconName);
  const countHtml =
    count !== undefined && count !== null && count !== ''
      ? `<span>×${escapeHtml(Number(count).toLocaleString('es-AR'))}</span>`
      : `<span>${escapeHtml(name)}</span>`;
  return `
    <button
      type="button"
      class="wiki-mat-chip"
      data-material-id="${escapeHtml(idStr)}"
      data-tooltip="${escapeHtml(name)}"
      title="${escapeHtml(name)}"
    >
      <img src="${escapeHtml(iconUrl)}" alt="${escapeHtml(name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />
      ${countHtml}
    </button>
  `;
}

function renderMaterialMapChips(matMap) {
  if (!matMap || typeof matMap !== 'object') return '';
  const chips = [];
  for (const [matId, count] of Object.entries(matMap)) {
    if (typeof count === 'number' || typeof count === 'string') {
      chips.push(renderMaterialChipHtml(matId, count));
    } else if (count && typeof count === 'object') {
      chips.push(renderMaterialMapChips(count));
    }
  }
  return chips.join('');
}

function renderSkillMultipliersTable(multipliers) {
  if (!multipliers || typeof multipliers !== 'object') return '';
  const entries = Object.entries(multipliers).filter(([, arr]) => Array.isArray(arr) && arr.length > 0);
  if (!entries.length) return '';

  const maxLen = Math.max(...entries.map(([, a]) => a.length));
  const cols = [1, 6, 8, 9, 10, 13].filter((lv) => lv <= maxLen);
  if (cols.length === 0) cols.push(1);

  const headCells = cols.map((lv) => `<th>Nv.${lv}</th>`).join('');
  const bodyRows = entries
    .map(([label, vals]) => {
      const tds = cols.map((lv) => `<td>${escapeHtml(String(vals[lv - 1] ?? '—'))}</td>`).join('');
      return `<tr><td><strong>${escapeHtml(label)}</strong></td>${tds}</tr>`;
    })
    .join('');

  return `
    <div class="wiki-table-wrap" style="margin-top:8px;">
      <table class="wiki-data-table">
        <thead><tr><th>Atributo</th>${headCells}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

function renderLunarisCharacterEntry(entry) {
  const info = entry.info || {};
  const name = String(info.name || entry.name || 'Personaje');
  const defaultCostume = Array.isArray(entry.costumes)
    ? entry.costumes.find((c) => c.isDefault) || entry.costumes[0]
    : null;
  const avatarIcon = defaultCostume?.icon ? lunarisAsset('avataricon', defaultCostume.icon) : '';
  const gachaImg = defaultCostume?.gachaImg ? lunarisAsset('gachaimg', defaultCostume.gachaImg) : '';

  const tags = [`Lunaris v${lunarisVersion}`];
  if (info.rarity) tags.push(`${info.rarity}★`);
  if (info.element && info.element !== 'None') tags.push(String(info.element));
  if (info.weapon) tags.push(String(info.weapon));
  const tagsHtml = tags.map((t) => `<span class="badge badge-archived">${escapeHtml(t)}</span>`).join('');

  // --- TAB 1: INFORMACIÓN GENERAL ---
  const kvRows = [];
  const addKv = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    kvRows.push(`
      <div class="wiki-kv-row">
        <span class="wiki-kv-key">${escapeHtml(k)}</span>
        <span class="wiki-kv-val">${escapeHtml(String(v))}</span>
      </div>
    `);
  };
  addKv('Título', info.title);
  addKv('Afiliación', info.affiliation);
  addKv('Constelación', info.constellation);
  addKv('Cumpleaños', info.birthday);
  addKv('Elemento', info.element);
  addKv('Arma', info.weapon);
  addKv('Rareza', info.rarity ? `${info.rarity}★` : '');
  if (info.cv) {
    addKv('CV (EN)', info.cv.EN);
    addKv('CV (JP)', info.cv.JP);
    addKv('CV (CHS)', info.cv.CHS);
    addKv('CV (KR)', info.cv.KR);
  }

  let statsTableHtml = '';
  if (Array.isArray(info.attributes) && info.attributes.length > 0) {
    const sample = info.attributes[info.attributes.length - 1] || {};
    const extraKey = Object.keys(sample).find(
      (k) => !['level', 'ascension', 'hp', 'atk', 'def'].includes(k)
    );
    const milestones = info.attributes.filter((a) =>
      [1, 20, 40, 50, 60, 70, 80, 90].includes(Number(a.level))
    );
    const rowsToShow = milestones.length > 0 ? milestones : info.attributes.slice(0, 10);
    statsTableHtml = `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Estadísticas base por nivel</h4>
        <div class="wiki-table-wrap">
          <table class="wiki-data-table">
            <thead>
              <tr>
                <th>Nivel</th>
                <th>Asc.</th>
                <th>HP</th>
                <th>ATQ</th>
                <th>DEF</th>
                ${extraKey ? `<th>${escapeHtml(extraKey)}</th>` : ''}
              </tr>
            </thead>
            <tbody>
              ${rowsToShow
                .map(
                  (a) => `
                <tr>
                  <td>Nv.${escapeHtml(String(a.level))}</td>
                  <td>A${escapeHtml(String(a.ascension ?? 0))}</td>
                  <td>${escapeHtml(String(Math.round(Number(a.hp || 0))))}</td>
                  <td>${escapeHtml(String(Math.round(Number(a.atk || 0))))}</td>
                  <td>${escapeHtml(String(Math.round(Number(a.def || 0))))}</td>
                  ${extraKey ? `<td>${escapeHtml(String(a[extraKey] ?? '—'))}</td>` : ''}
                </tr>
              `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  const ascChips = renderMaterialMapChips(entry.ascension);
  const talentChips = renderMaterialMapChips(entry.skills?.leveling);

  const tabInfoHtml = `
    <div class="wiki-char-hero">
      <div class="wiki-char-watermark">${escapeHtml(name)}</div>
      ${
        avatarIcon
          ? `<img class="wiki-char-hero-avatar" src="${escapeHtml(avatarIcon)}" alt="${escapeHtml(name)}" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
          : ''
      }
      <h3 class="wiki-char-hero-name">${escapeHtml(name)}</h3>
      <div class="wiki-tag-list" style="position:relative; z-index:1; justify-content:center;">${tagsHtml}</div>
      ${info.description ? `<div class="wiki-char-hero-quote">${formatLunarisRichText(info.description)}</div>` : ''}
    </div>

    ${
      kvRows.length
        ? `<section class="wiki-section"><h4 class="wiki-section-title">Perfil</h4><div class="wiki-kv-grid">${kvRows.join('')}</div></section>`
        : ''
    }
    ${statsTableHtml}
    ${
      ascChips
        ? `<section class="wiki-section"><h4 class="wiki-section-title">Materiales de ascensión</h4><div class="wiki-mat-chips">${ascChips}</div></section>`
        : ''
    }
    ${
      talentChips
        ? `<section class="wiki-section"><h4 class="wiki-section-title">Materiales de talentos</h4><div class="wiki-mat-chips">${talentChips}</div></section>`
        : ''
    }
  `;

  // --- TAB 2: HABILIDADES Y PASIVAS ---
  const skillKeys = [
    ['normalattack', 'Ataque Normal'],
    ['elementalskill', 'Habilidad Elemental'],
    ['elementalburst', 'Habilidad Definitiva']
  ];
  const activeSkillsHtml = skillKeys
    .map(([key, kindLabel]) => {
      const sk = entry.skills?.[key];
      if (!sk) return '';
      const icon = lunarisAsset('skills', sk.icon);
      return `
        <div class="wiki-subcard" style="flex-direction:column;">
          <div style="display:flex; gap:10px; align-items:flex-start; width:100%;">
            ${icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
            <div style="flex:1; min-width:0;">
              <div style="font-weight:700; margin-bottom:2px;">${escapeHtml(sk.name || kindLabel)}</div>
              <div class="small muted" style="margin-bottom:6px;">${escapeHtml(kindLabel)}</div>
              <div class="wiki-rich-text">${formatLunarisRichText(sk.description || '')}</div>
            </div>
          </div>
          ${renderSkillMultipliersTable(sk.multipliers)}
        </div>
      `;
    })
    .filter(Boolean)
    .join('');

  const passivesList = entry.passives ? Object.values(entry.passives).filter(Boolean) : [];
  const passivesHtml = passivesList
    .map((p) => {
      const icon = lunarisAsset('skills', p.icon);
      return `
        <div class="wiki-subcard">
          ${icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div style="flex:1; min-width:0;">
            <div style="font-weight:700; margin-bottom:4px;">${escapeHtml(p.name || 'Pasiva')}</div>
            <div class="wiki-rich-text">${formatLunarisRichText(p.description || '')}</div>
          </div>
        </div>
      `;
    })
    .join('');

  const hyperlinksHtml = Array.isArray(entry.hyperlinks) && entry.hyperlinks.length > 0
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Términos y mecánicas</h4>
        <div class="wiki-item-list">
          ${entry.hyperlinks
            .map(
              (h) => `
            <div class="wiki-subcard">
              <div style="flex:1;">
                <div style="font-weight:700; margin-bottom:4px;">${escapeHtml(h.name || '')}</div>
                <div class="wiki-rich-text">${formatLunarisRichText(h.description || '')}</div>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
    : '';

  const tabSkillsHtml = `
    ${activeSkillsHtml ? `<section class="wiki-section"><h4 class="wiki-section-title">Talentos de combate</h4><div class="wiki-item-list">${activeSkillsHtml}</div></section>` : ''}
    ${passivesHtml ? `<section class="wiki-section"><h4 class="wiki-section-title">Talentos pasivos</h4><div class="wiki-item-list">${passivesHtml}</div></section>` : ''}
    ${hyperlinksHtml}
  `;

  // --- TAB 3: CONSTELACIONES ---
  const constEntries = entry.constellations ? Object.values(entry.constellations).filter(Boolean) : [];
  const tabConstHtml = constEntries.length
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Constelaciones</h4>
        <div class="wiki-item-list">
          ${constEntries
            .map((c, idx) => {
              const icon = lunarisAsset('skills', c.icon);
              return `
                <div class="wiki-subcard">
                  ${icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
                  <div style="flex:1; min-width:0;">
                    <div style="font-weight:700; margin-bottom:4px;">C${idx + 1} · ${escapeHtml(c.name || '')}</div>
                    <div class="wiki-rich-text">${formatLunarisRichText(c.description || '')}</div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    `
    : '<div class="small muted">Sin constelaciones disponibles.</div>';

  // --- TAB 4: VESTUARIOS Y ECO ---
  const costumesHtml = Array.isArray(entry.costumes) && entry.costumes.length > 0
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Vestuarios</h4>
        <div class="wiki-item-list">
          ${entry.costumes
            .map((cos) => {
              const icon = lunarisAsset('avataricon', cos.icon);
              return `
                <div class="wiki-subcard">
                  ${icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
                  <div style="flex:1; min-width:0;">
                    <div style="font-weight:700; margin-bottom:4px;">${escapeHtml(cos.name || 'Vestuario')}</div>
                    <div class="wiki-rich-text">${formatLunarisRichText(cos.description || '')}</div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    `
    : '';

  const echo = entry.envisagedEcho && entry.envisagedEcho.name ? entry.envisagedEcho : null;
  const echoHtml = echo
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Eco (Envisaged Echo)</h4>
        <div class="wiki-subcard">
          ${echo.icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(lunarisAsset('items', echo.icon))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div style="flex:1; min-width:0;">
            <div style="font-weight:700; margin-bottom:4px;">${escapeHtml(echo.name)}</div>
            <div class="wiki-rich-text">${formatLunarisRichText(echo.description || '')}</div>
          </div>
        </div>
      </section>
    `
    : '';

  const tabCostumesHtml = costumesHtml + echoHtml || '<div class="small muted">Sin vestuarios ni ecos registrados.</div>';

  // --- TAB 5: HISTORIAS ---
  const storiesList = entry.stories ? Object.values(entry.stories).filter((s) => s?.storyText) : [];
  const tabStoriesHtml = storiesList.length
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Historias (${storiesList.length})</h4>
        <div class="wiki-item-list">
          ${storiesList
            .map(
              (st) => `
            <div class="wiki-subcard">
              <div style="flex:1; min-width:0;">
                <div style="font-weight:700; margin-bottom:4px;">${escapeHtml(st.storyTitle || 'Historia')}</div>
                <div class="wiki-rich-text">${formatLunarisRichText(st.storyText || '')}</div>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
    : '<div class="small muted">Sin historias disponibles.</div>';

  // --- TAB 6: FRASES (VOICELINES) ---
  const quotesList = entry.quotes ? Object.values(entry.quotes).filter((q) => q?.quoteText) : [];
  const tabQuotesHtml = quotesList.length
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Frases / Voicelines (${quotesList.length})</h4>
        <div class="wiki-item-list">
          ${quotesList
            .map(
              (q) => `
            <div class="wiki-subcard">
              <div style="flex:1; min-width:0;">
                <div style="font-weight:700; margin-bottom:4px;">${escapeHtml(q.quoteTitle || 'Frase')}</div>
                <div class="wiki-rich-text">${formatLunarisRichText(q.quoteText || '')}</div>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
    : '<div class="small muted">Sin frases disponibles.</div>';

  // --- TAB 7: IMÁGENES / ASSETS (ENLACES REMOTOS, SIN DESCARGAR) ---
  const assetItems = [];
  if (gachaImg) assetItems.push({ label: 'Splash Art (Gacha)', url: gachaImg });
  if (avatarIcon) assetItems.push({ label: 'Retrato (Avatar Icon)', url: avatarIcon });
  if (defaultCostume?.sideIcon) {
    assetItems.push({ label: 'Ícono Lateral', url: lunarisAsset('avatarside', defaultCostume.sideIcon) });
  }
  if (Array.isArray(entry.costumes)) {
    entry.costumes.forEach((cos) => {
      if (!cos.isDefault && cos.gachaImg) {
        assetItems.push({ label: cos.name || 'Splash Vestuario', url: lunarisAsset('gachaimg', cos.gachaImg) });
      }
    });
  }
  const tabAssetsHtml = assetItems.length
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Imágenes oficiales (carga remota)</h4>
        <div class="wiki-assets-grid">
          ${assetItems
            .map(
              (a) => `
            <div class="wiki-asset-card">
              <img src="${escapeHtml(a.url)}" alt="${escapeHtml(a.label)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.closest('.wiki-asset-card').style.display='none'" />
              <span class="wiki-asset-label">${escapeHtml(a.label)}</span>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
    : '<div class="small muted">Sin imágenes adicionales.</div>';

  const tabs = [
    { id: 'info', label: 'Información', html: tabInfoHtml },
    { id: 'skills', label: 'Habilidades', html: tabSkillsHtml },
    { id: 'const', label: 'Constelaciones', html: tabConstHtml },
    { id: 'costumes', label: 'Vestuarios / Eco', html: tabCostumesHtml },
    { id: 'stories', label: 'Historias', html: tabStoriesHtml },
    { id: 'quotes', label: 'Frases', html: tabQuotesHtml },
    { id: 'assets', label: 'Imágenes', html: tabAssetsHtml }
  ];

  $('wiki-entry-content').innerHTML = `
    <article class="wiki-article-card">
      <div class="wiki-detail-tabs" role="tablist">
        ${tabs
          .map(
            (t, i) => `
          <button type="button" class="wiki-detail-tab ${i === 0 ? 'active' : ''}" data-char-tab="${t.id}">
            ${escapeHtml(t.label)}
          </button>
        `
          )
          .join('')}
      </div>

      ${tabs
        .map(
          (t, i) => `
        <div class="wiki-detail-panel ${i === 0 ? '' : 'hidden'}" data-char-panel="${t.id}">
          <div style="display:flex; flex-direction:column; gap:14px;">${t.html}</div>
        </div>
      `
        )
        .join('')}
    </article>
  `;
}

function renderLunarisEntry(entry, category) {
  if (!entry || typeof entry !== 'object') {
    $('wiki-entry-content').innerHTML = `<div class="empty-state">Entrada de Lunaris vacía.</div>`;
    return;
  }

  // 1. PERSONAJES (ficha completa con pestañas)
  if (category === 'char' || entry.info?.attributes || entry.skills?.normalattack) {
    renderLunarisCharacterEntry(entry);
    return;
  }

  // 2. ARTEFACTOS (esquema: entry.info = { setName, setIcon, qualityType, setBonuses, pieces })
  if (category === 'artifact' || entry.info?.setName) {
    const info = entry.info || entry;
    const iconUrl = lunarisAsset('artifacts', info.setIcon);
    const bonuses = info.setBonuses || {};
    const bonusCards = Object.entries(bonuses)
      .map(([k, v]) => {
        const desc = typeof v === 'string' ? v : v?.description || '';
        if (!desc) return '';
        return `
          <div class="wiki-subcard">
            <div style="flex:1;">
              <div style="font-weight:700; margin-bottom:4px;">Conjunto (${escapeHtml(k)})</div>
              <div class="wiki-rich-text">${formatLunarisRichText(desc)}</div>
            </div>
          </div>
        `;
      })
      .filter(Boolean)
      .join('');

    const pieces = info.pieces ? Object.values(info.pieces).filter(Boolean) : [];
    const piecesHtml = pieces
      .map((p) => {
        const pIcon = lunarisAsset('artifacts', p.icon);
        return `
          <div class="wiki-subcard">
            ${pIcon ? `<img class="wiki-subcard-icon" src="${escapeHtml(pIcon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
            <div style="flex:1; font-weight:600; align-self:center;">${escapeHtml(p.name || '')}</div>
          </div>
        `;
      })
      .join('');

    $('wiki-entry-content').innerHTML = `
      <article class="wiki-article-card">
        <div class="wiki-article-head">
          ${iconUrl ? `<img class="wiki-article-icon" src="${escapeHtml(iconUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div class="wiki-article-title-wrap">
            <h3>${escapeHtml(info.setName || 'Artefacto')}</h3>
            <div class="wiki-tag-list">
              <span class="badge badge-archived">Lunaris v${escapeHtml(lunarisVersion)}</span>
              ${info.qualityType ? `<span class="badge badge-archived">${escapeHtml(String(info.qualityType))}★</span>` : ''}
            </div>
          </div>
        </div>
        ${bonusCards ? `<section class="wiki-section"><h4 class="wiki-section-title">Efectos del conjunto</h4><div class="wiki-item-list">${bonusCards}</div></section>` : ''}
        ${piecesHtml ? `<section class="wiki-section"><h4 class="wiki-section-title">Piezas del set</h4><div class="wiki-item-list">${piecesHtml}</div></section>` : ''}
      </article>
    `;
    return;
  }

  // 3. ARMAS (esquema: name, qualityType, weaponType, weaponDesc, weaponIcon, stats, passive, ascension)
  if (category === 'weapon' || entry.weaponIcon) {
    const iconUrl = lunarisAsset('weaponicon', entry.weaponIcon);
    const statsObj = entry.stats || {};
    const statLevels = ['1', '20', '40', '50', '60', '70', '80', '90'].filter((lv) => statsObj[lv]);
    const sampleStat = statsObj['90'] || statsObj[statLevels[statLevels.length - 1]] || {};
    const subKey = Object.keys(sampleStat).find((k) => k !== 'atk');

    const statsTableHtml = statLevels.length
      ? `
        <section class="wiki-section">
          <h4 class="wiki-section-title">Estadísticas por nivel</h4>
          <div class="wiki-table-wrap">
            <table class="wiki-data-table">
              <thead><tr><th>Nivel</th><th>ATQ Base</th>${subKey ? `<th>${escapeHtml(subKey)}</th>` : ''}</tr></thead>
              <tbody>
                ${statLevels
                  .map(
                    (lv) => `
                  <tr>
                    <td>Nv.${lv}</td>
                    <td>${escapeHtml(String(Math.round(Number(statsObj[lv]?.atk || 0))))}</td>
                    ${subKey ? `<td>${escapeHtml(String(statsObj[lv]?.[subKey] ?? '—'))}</td>` : ''}
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `
      : '';

    const refs = entry.passive?.refinements ? Object.entries(entry.passive.refinements) : [];
    const passiveHtml = refs.length
      ? `
        <section class="wiki-section">
          <h4 class="wiki-section-title">Pasiva · ${escapeHtml(entry.passive.name || '')}</h4>
          <div class="wiki-item-list">
            ${refs
              .map(
                ([r, obj]) => `
              <div class="wiki-subcard">
                <div style="flex:1;">
                  <div style="font-weight:700; margin-bottom:4px;">Refinamiento R${escapeHtml(r)}</div>
                  <div class="wiki-rich-text">${formatLunarisRichText(obj?.description || '')}</div>
                </div>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      `
      : '';

    const ascHtml = Array.isArray(entry.ascension) && entry.ascension.length > 0
      ? `
        <section class="wiki-section">
          <h4 class="wiki-section-title">Materiales de ascensión</h4>
          <div class="wiki-mat-chips">
            ${entry.ascension
              .map((a) => {
                const m = String(a.icon || '').match(/UI_ItemIcon_(\d+)/);
                const matId = a.id || (m ? m[1] : '');
                if (matId) return renderMaterialChipHtml(matId, a.count, a.icon);
                return `
                  <span class="wiki-mat-chip">
                    ${a.icon ? `<img src="${escapeHtml(lunarisAsset('items', a.icon))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
                    <span>×${escapeHtml(Number(a.count || 0).toLocaleString('es-AR'))}</span>
                  </span>
                `;
              })
              .join('')}
          </div>
        </section>
      `
      : '';

    const wRarity = parseLunarisRarityClient(entry.qualityType);
    $('wiki-entry-content').innerHTML = `
      <article class="wiki-article-card">
        <div class="wiki-article-head">
          ${iconUrl ? `<img class="wiki-article-icon" src="${escapeHtml(iconUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div class="wiki-article-title-wrap">
            <h3>${escapeHtml(entry.name || 'Arma')}</h3>
            <div class="wiki-tag-list">
              <span class="badge badge-archived">Lunaris v${escapeHtml(lunarisVersion)}</span>
              ${wRarity ? `<span class="badge badge-archived">${wRarity}★</span>` : ''}
              ${entry.weaponType ? `<span class="badge badge-archived">${escapeHtml(entry.weaponType)}</span>` : ''}
            </div>
            ${entry.weaponDesc ? `<div class="wiki-rich-text muted">${formatLunarisRichText(entry.weaponDesc)}</div>` : ''}
          </div>
        </div>
        ${statsTableHtml}
        ${passiveHtml}
        ${ascHtml}
      </article>
    `;
    return;
  }

  // 4. ENEMIGOS (esquema: name, specialName, subType, description, icon, elementalRes, variants, rewards)
  if (category === 'monster' || entry.elementalRes) {
    const iconUrl = lunarisAsset('monstericon', entry.icon);
    const resRows = entry.elementalRes
      ? Object.entries(entry.elementalRes)
          .map(
            ([el, val]) => `
          <div class="wiki-kv-row">
            <span class="wiki-kv-key">${escapeHtml(el.toUpperCase())}</span>
            <span class="wiki-kv-val">${escapeHtml(`${Math.round(Number(val) * 100)}%`)}</span>
          </div>
        `
          )
          .join('')
      : '';

    const rewardsHtml = Array.isArray(entry.rewards) && entry.rewards.length > 0
      ? `
        <section class="wiki-section">
          <h4 class="wiki-section-title">Recompensas / Drops</h4>
          <div class="wiki-mat-chips">
            ${entry.rewards.map((rid) => renderMaterialChipHtml(rid, '')).join('')}
          </div>
        </section>
      `
      : '';

    $('wiki-entry-content').innerHTML = `
      <article class="wiki-article-card">
        <div class="wiki-article-head">
          ${iconUrl ? `<img class="wiki-article-icon" src="${escapeHtml(iconUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div class="wiki-article-title-wrap">
            <h3>${escapeHtml(entry.name || 'Enemigo')}</h3>
            <div class="wiki-tag-list">
              <span class="badge badge-archived">Lunaris v${escapeHtml(lunarisVersion)}</span>
              ${entry.subType ? `<span class="badge badge-archived">${escapeHtml(entry.subType)}</span>` : ''}
              ${entry.specialName ? `<span class="badge badge-archived">${escapeHtml(entry.specialName)}</span>` : ''}
            </div>
            ${entry.description ? `<div class="wiki-rich-text muted">${formatLunarisRichText(entry.description)}</div>` : ''}
          </div>
        </div>
        ${resRows ? `<section class="wiki-section"><h4 class="wiki-section-title">Resistencias elementales</h4><div class="wiki-kv-grid">${resRows}</div></section>` : ''}
        ${rewardsHtml}
      </article>
    `;
    return;
  }

  // 5. MATERIALES (esquema embebido de materiallist.json: enName, enDescription, enSources, icon, qualityType, type)
  const iconUrl = lunarisAsset('items', entry.icon);
  const mRarity = parseLunarisRarityClient(entry.qualityType);
  const sources = Array.isArray(entry.enSources) ? entry.enSources.filter(Boolean) : [];
  const sourcesHtml = sources.length
    ? `
      <section class="wiki-section">
        <h4 class="wiki-section-title">Cómo obtenerlo</h4>
        <div class="wiki-item-list">
          ${sources.map((s) => `<div class="wiki-subcard"><div class="wiki-rich-text">${formatLunarisRichText(s)}</div></div>`).join('')}
        </div>
      </section>
    `
    : '';

  $('wiki-entry-content').innerHTML = `
    <article class="wiki-article-card">
      <div class="wiki-article-head">
        ${iconUrl ? `<img class="wiki-article-icon" src="${escapeHtml(iconUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
        <div class="wiki-article-title-wrap">
          <h3>${escapeHtml(entry.enName || entry.name || 'Material')}</h3>
          <div class="wiki-tag-list">
            <span class="badge badge-archived">Lunaris v${escapeHtml(lunarisVersion)}</span>
            ${mRarity ? `<span class="badge badge-archived">${mRarity}★</span>` : ''}
            ${entry.type ? `<span class="badge badge-archived">${escapeHtml(entry.type)}</span>` : ''}
          </div>
          ${entry.enDescription ? `<div class="wiki-rich-text muted">${formatLunarisRichText(entry.enDescription)}</div>` : ''}
        </div>
      </div>
      ${sourcesHtml}
    </article>
  `;
}

function renderMaterialDetailBody(mat) {
  const iconUrl = lunarisAsset('items', mat.icon || `UI_ItemIcon_${mat.id}`);
  const rarity = parseLunarisRarityClient(mat.qualityType);
  const sources = Array.isArray(mat.enSources) ? mat.enSources.filter(Boolean) : [];
  const monsters = Array.isArray(mat.source_monsters) ? mat.source_monsters : [];

  $('modal-material-title').textContent = mat.esName || mat.enName || mat.name || `Material #${mat.id}`;
  $('modal-material-body').innerHTML = `
    <div style="display:flex; flex-direction:column; gap:14px;">
      <div class="wiki-article-head">
        ${iconUrl ? `<img class="wiki-article-icon" style="width:84px; height:84px;" src="${escapeHtml(iconUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
        <div class="wiki-article-title-wrap">
          <div class="wiki-tag-list">
            ${rarity ? `<span class="badge badge-archived">${rarity}★</span>` : ''}
            ${mat.type ? `<span class="badge badge-archived">${escapeHtml(mat.type)}</span>` : ''}
          </div>
          ${mat.enDescription ? `<div class="wiki-rich-text">${formatLunarisRichText(mat.enDescription)}</div>` : ''}
        </div>
      </div>
      ${
        monsters.length
          ? `
            <div class="wiki-section">
              <h4 class="wiki-section-title">Enemigos / Jefes</h4>
              <div class="planner-enemy-row">
                ${monsters
                  .map(
                    (mon) => `
                  <span class="planner-enemy-pill">
                    <img src="${escapeHtml(mon.icon_url)}" alt="${escapeHtml(mon.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />
                    <span>${escapeHtml(mon.name)}</span>
                  </span>
                `
                  )
                  .join('')}
              </div>
            </div>
          `
          : ''
      }
      ${
        sources.length
          ? `
            <div class="wiki-section">
              <h4 class="wiki-section-title">Cómo obtenerlo</h4>
              <div class="wiki-item-list">
                ${sources.map((s) => `<div class="wiki-subcard"><div class="wiki-rich-text">${formatLunarisRichText(translateMaterialSourceEs(s))}</div></div>`).join('')}
              </div>
            </div>
          `
          : ''
      }
    </div>
  `;
}

async function openMaterialDetailModal(matId) {
  const idStr = String(matId || '').trim();
  if (!idStr) return;

  const dialog = $('modal-material-detail');
  if (lunarisMaterialsMap.has(idStr)) {
    renderMaterialDetailBody(lunarisMaterialsMap.get(idStr));
    dialog.showModal();
    return;
  }

  $('modal-material-title').textContent = `Material #${idStr}`;
  $('modal-material-body').innerHTML = `<div class="empty-state">Cargando detalle del material...</div>`;
  dialog.showModal();

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: {
      mode: 'lunaris_entry',
      category: 'material',
      item_id: idStr,
      version: lunarisVersion
    }
  });

  if (error || !data?.ok || !data.entry) {
    const msg = await extractEdgeError(error, data);
    $('modal-material-body').innerHTML = `<div class="empty-state">No se pudo cargar este material: ${escapeHtml(msg)}</div>`;
    return;
  }

  lunarisMaterialsMap.set(idStr, data.entry);
  renderMaterialDetailBody(data.entry);
}

async function openWikiEntry(entryPageId) {
  $('wiki-browse-view').classList.add('hidden');
  $('wiki-entry-view').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'instant' });

  if (wikiEntryCache.has(entryPageId)) {
    renderWikiEntryPage(wikiEntryCache.get(entryPageId));
    return;
  }

  $('wiki-entry-content').innerHTML = `<div class="empty-state">Cargando artículo desde HoYoWiki...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'wiki_entry', entry_page_id: entryPageId }
  });

  if (error || !data?.ok || !data.page) {
    const msg = await extractEdgeError(error, data);
    $('wiki-entry-content').innerHTML = `
      <div class="empty-state">
        No se pudo cargar esta entrada: ${escapeHtml(msg)}
      </div>
    `;
    return;
  }

  wikiEntryCache.set(entryPageId, data.page);
  renderWikiEntryPage(data.page);
}

async function openLunarisEntry(category, itemId) {
  $('wiki-browse-view').classList.add('hidden');
  $('wiki-entry-view').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'instant' });

  const cacheKey = `${lunarisVersion}:${category}:${itemId}`;
  if (lunarisEntryCache.has(cacheKey)) {
    renderLunarisEntry(lunarisEntryCache.get(cacheKey), category);
    return;
  }

  $('wiki-entry-content').innerHTML = `<div class="empty-state">Cargando entrada desde Lunaris...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: {
      mode: 'lunaris_entry',
      category,
      item_id: itemId,
      version: lunarisVersion
    }
  });

  if (error || !data?.ok || !data.entry) {
    const msg = await extractEdgeError(error, data);
    $('wiki-entry-content').innerHTML = `
      <div class="empty-state">
        No se pudo cargar esta entrada de Lunaris: ${escapeHtml(msg)}
      </div>
    `;
    return;
  }

  if (data.materials_meta && typeof data.materials_meta === 'object') {
    for (const [mid, m] of Object.entries(data.materials_meta)) {
      lunarisMaterialsMap.set(String(mid), m);
    }
  }

  lunarisEntryCache.set(cacheKey, data.entry);
  renderLunarisEntry(data.entry, category);
}

function ensureWikiInitialized() {
  if (wikiInitialized) return;
  wikiInitialized = true;
  updateWikiSourceUI();
  runWikiSearch({ menu_id: wikiActiveMenuId, category: lunarisActiveCat });
}

document.querySelectorAll('[data-wiki-source]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextSource = btn.dataset.wikiSource;
    if (!nextSource || nextSource === wikiSource) return;
    wikiSource = nextSource;
    updateWikiSourceUI();
    const kw = $('wiki-search-input').value.trim();
    runWikiSearch({
      keyword: kw,
      menu_id: wikiActiveMenuId,
      category: lunarisActiveCat
    });
  });
});

$('wiki-search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const kw = $('wiki-search-input').value.trim();
  if (kw) {
    document.querySelectorAll('#wiki-category-pills .pill').forEach((p) => p.classList.remove('active'));
    runWikiSearch({ keyword: kw });
  } else {
    runWikiSearch({ menu_id: wikiActiveMenuId, category: lunarisActiveCat });
  }
});

$('wiki-category-pills').addEventListener('click', (e) => {
  const pill = e.target.closest('[data-wiki-menu]');
  if (!pill) return;
  wikiActiveMenuId = pill.dataset.wikiMenu;
  lunarisActiveCat = pill.dataset.lunarisCat || 'char';
  $('wiki-search-input').value = '';
  document.querySelectorAll('#wiki-category-pills .pill').forEach((p) => p.classList.toggle('active', p === pill));
  runWikiSearch({ menu_id: wikiActiveMenuId, category: lunarisActiveCat });
});

$('wiki-results-grid').addEventListener('click', (e) => {
  const lunarisCard = e.target.closest('[data-lunaris-id]');
  if (lunarisCard) {
    openLunarisEntry(lunarisCard.dataset.lunarisCat || lunarisActiveCat, lunarisCard.dataset.lunarisId);
    return;
  }
  const card = e.target.closest('[data-wiki-entry-id]');
  if (card) openWikiEntry(card.dataset.wikiEntryId);
});

$('wiki-entry-content').addEventListener('click', (e) => {
  const matBtn = e.target.closest('[data-material-id]');
  if (matBtn) {
    openMaterialDetailModal(matBtn.dataset.materialId);
    return;
  }
  const tabBtn = e.target.closest('[data-char-tab]');
  if (!tabBtn) return;
  const target = tabBtn.dataset.charTab;
  const root = $('wiki-entry-content');
  root.querySelectorAll('[data-char-tab]').forEach((b) => b.classList.toggle('active', b === tabBtn));
  root.querySelectorAll('[data-char-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.charPanel !== target));
});

$('btn-wiki-back').addEventListener('click', () => {
  $('wiki-entry-view').classList.add('hidden');
  $('wiki-browse-view').classList.remove('hidden');
});

// ============================================================================
// MÓDULO THEORYCRAFTING: OPTIMIZER · GC SIM · KQM
// ============================================================================
const tcState = {
  initialized: false,
  activeTab: 'optimizer',
  buildsByAccount: new Map(), // accountId -> { builds, property_map }
  importedGoodArtifacts: [],
  gcsimLoaded: false,
  gcsimTeams: [],
  gcsimDetailCache: new Map(),
  kqmLoaded: false,
  kqmGuides: [],
  kqmGuideCache: new Map()
};

const HOYO_PROP_MAP = {
  2: { key: 'hp', label: 'HP', pct: false },
  3: { key: 'hp_', label: 'HP%', pct: true },
  5: { key: 'atk', label: 'ATQ', pct: false },
  6: { key: 'atk_', label: 'ATQ%', pct: true },
  8: { key: 'def', label: 'DEF', pct: false },
  9: { key: 'def_', label: 'DEF%', pct: true },
  20: { key: 'critRate_', label: 'Prob. CRIT', pct: true },
  22: { key: 'critDMG_', label: 'Daño CRIT', pct: true },
  23: { key: 'enerRech_', label: 'Recarga de Energía', pct: true },
  26: { key: 'heal_', label: 'Bono Curación', pct: true },
  28: { key: 'eleMas', label: 'Maestría Elemental', pct: false },
  30: { key: 'physical_dmg_', label: 'Bono Daño Físico', pct: true },
  40: { key: 'pyro_dmg_', label: 'Bono Daño Pyro', pct: true },
  41: { key: 'electro_dmg_', label: 'Bono Daño Electro', pct: true },
  42: { key: 'hydro_dmg_', label: 'Bono Daño Hydro', pct: true },
  43: { key: 'dendro_dmg_', label: 'Bono Daño Dendro', pct: true },
  44: { key: 'anemo_dmg_', label: 'Bono Daño Anemo', pct: true },
  45: { key: 'geo_dmg_', label: 'Bono Daño Geo', pct: true },
  46: { key: 'cryo_dmg_', label: 'Bono Daño Cryo', pct: true }
};

const SLOT_KEY_BY_POS = {
  1: 'flower',
  2: 'plume',
  3: 'sands',
  4: 'goblet',
  5: 'circlet'
};

const SLOT_LABEL = {
  flower: 'Flor',
  plume: 'Pluma',
  sands: 'Reloj',
  goblet: 'Cáliz',
  circlet: 'Tiara'
};

function parsePropNumber(val) {
  if (typeof val === 'number') return val;
  const s = String(val || '0').replace('%', '').replace(',', '.').trim();
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function normalizeCharNameKey(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function findCatalogIconByName(name) {
  const target = normalizeCharNameKey(name);
  if (!target) return '';
  const match = state.characters.find((c) => {
    const cn = normalizeCharNameKey(c.name);
    return cn === target || cn.includes(target) || target.includes(cn);
  });
  return match?.icon_url || '';
}

function populateTcAccountSelects() {
  const opts = state.accounts
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join('');
  ['tc-opt-account', 'tc-gcsim-account'].forEach((id) => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = opts || '<option value="">Sin cuentas</option>';
    if (prev && state.accounts.some((a) => a.id === prev)) sel.value = prev;
  });
}

function switchTcTab(tab) {
  tcState.activeTab = tab;
  document.querySelectorAll('[data-tc-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tcTab === tab);
  });
  $('tc-panel-optimizer').classList.toggle('hidden', tab !== 'optimizer');
  $('tc-panel-gcsim').classList.toggle('hidden', tab !== 'gcsim');
  $('tc-panel-kqm').classList.toggle('hidden', tab !== 'kqm');

  if (tab === 'gcsim' && !tcState.gcsimLoaded) {
    tcState.gcsimLoaded = true;
    runGcsimSearch();
  } else if (tab === 'kqm' && !tcState.kqmLoaded) {
    tcState.kqmLoaded = true;
    loadKqmList();
  }
}

function ensureTcInitialized() {
  populateTcAccountSelects();
  if (!tcState.initialized) {
    tcState.initialized = true;
    loadCachedAccountBuilds($('tc-opt-account').value);
  }
}

// ----------------------------------------------------------------------------
// PESTAÑA 1: OPTIMIZER (HoYoLAB Builds + Evaluación + Optimización + GOOD)
// ----------------------------------------------------------------------------
function normalizeHoyoRelic(relic, ownerName) {
  const slot = SLOT_KEY_BY_POS[Number(relic.pos)] || 'flower';
  const mainInfo = HOYO_PROP_MAP[Number(relic.main_property?.property_type)] || {
    key: 'atk_',
    label: 'Stat',
    pct: true
  };
  const mainVal = parsePropNumber(relic.main_property?.value);
  const subs = (relic.sub_property_list || []).map((sp) => {
    const info = HOYO_PROP_MAP[Number(sp.property_type)] || {
      key: `p${sp.property_type}`,
      label: `Prop ${sp.property_type}`,
      pct: String(sp.value || '').includes('%')
    };
    return {
      key: info.key,
      label: info.label,
      pct: info.pct,
      value: parsePropNumber(sp.value)
    };
  });

  return {
    id: String(relic.id || `${ownerName}-${slot}-${Math.random().toString(36).slice(2, 7)}`),
    slot,
    name: relic.name || SLOT_LABEL[slot],
    setName: relic.set?.name || 'Set',
    level: Number(relic.level || 0),
    rarity: Number(relic.rarity || 5),
    icon: relic.icon || '',
    owner: ownerName,
    source: 'hoyolab',
    mainStatKey: mainInfo.key,
    mainStatLabel: mainInfo.label,
    mainStatPct: mainInfo.pct,
    mainStatVal: mainVal,
    substats: subs
  };
}

function computeArtifactCV(art) {
  let cv = 0;
  for (const s of art.substats || []) {
    if (s.key === 'critRate_') cv += s.value * 2;
    else if (s.key === 'critDMG_') cv += s.value;
  }
  return cv;
}

function getArtifactStatTotals(arts) {
  const totals = {
    hp: 0, hp_: 0, atk: 0, atk_: 0, def: 0, def_: 0,
    eleMas: 0, critRate_: 0, critDMG_: 0, enerRech_: 0, dmgBonus_: 0
  };
  const addStat = (key, val) => {
    if (key in totals) totals[key] += val;
    else if (key.endsWith('_dmg_')) totals.dmgBonus_ += val;
  };
  for (const a of arts) {
    if (!a) continue;
    addStat(a.mainStatKey, a.mainStatVal);
    for (const s of a.substats || []) addStat(s.key, s.value);
  }
  return totals;
}

function extractBaseStatsFromDetail(detail) {
  const props = detail?.selected_properties || detail?.base_properties || [];
  const byType = new Map();
  for (const p of props) {
    byType.set(Number(p.property_type), parsePropNumber(p.final || p.base || 0));
  }
  const baseProps = detail?.base_properties || [];
  const baseByType = new Map();
  for (const p of baseProps) {
    baseByType.set(Number(p.property_type), parsePropNumber(p.base || p.final || 0));
  }
  const baseHp = baseByType.get(1) || byType.get(2000) * 0.5 || 12000;
  const baseAtk = baseByType.get(4) || 850;
  const baseDef = baseByType.get(7) || 750;
  const finalHp = byType.get(2000) || baseHp;
  const finalAtk = byType.get(2001) || baseAtk;
  const finalDef = byType.get(2002) || baseDef;
  const finalEm = byType.get(28) || 0;
  const finalCr = byType.get(20) || 5;
  const finalCd = byType.get(22) || 50;
  const finalEr = byType.get(23) || 100;

  let elemBonus = 0;
  for (const t of [30, 40, 41, 42, 43, 44, 45, 46]) {
    const v = byType.get(t) || 0;
    if (v > elemBonus) elemBonus = v;
  }

  return {
    baseHp, baseAtk, baseDef,
    finalHp, finalAtk, finalDef, finalEm, finalCr, finalCd, finalEr, elemBonus
  };
}

function computeDamageScore(stats, scaling, reaction) {
  const cr = Math.min(1, Math.max(0.05, stats.cr / 100));
  const cd = Math.max(0.5, stats.cd / 100);
  const dmgMult = 1 + Math.max(0, stats.dmgBonus / 100);
  const critMult = 1 + cr * cd;
  const em = Math.max(0, stats.em);

  let reactMult = 1;
  if (reaction === 'amp') {
    reactMult = 1.5 * (1 + (2.78 * em) / (em + 1400));
  } else if (reaction === 'quicken') {
    reactMult = 1 + (5 * em) / (em + 1200) * 0.35;
  }

  let scaleVal = stats.atk;
  if (scaling === 'hp') scaleVal = stats.hp;
  else if (scaling === 'def') scaleVal = stats.def;
  else if (scaling === 'em') scaleVal = 500 + em * 3.5;

  return scaleVal * dmgMult * critMult * reactMult;
}

function buildCombinedArtifactPool(accountId) {
  const cached = tcState.buildsByAccount.get(accountId);
  const pool = [];
  if (cached?.builds) {
    for (const b of cached.builds) {
      const charName = b.base?.name || 'Personaje';
      for (const r of b.relics || []) {
        pool.push(normalizeHoyoRelic(r, charName));
      }
    }
  }
  for (const g of tcState.importedGoodArtifacts) {
    pool.push(g);
  }
  return pool;
}

function loadCachedAccountBuilds(accountId) {
  if (!accountId) return;
  if (!tcState.buildsByAccount.has(accountId)) {
    try {
      const raw = localStorage.getItem(`denshin_tc_builds_${accountId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.builds)) {
          tcState.buildsByAccount.set(accountId, parsed);
        }
      }
    } catch {
      // ignorar
    }
  }
  populateTcCharSelect(accountId);
}

function populateTcCharSelect(accountId) {
  const sel = $('tc-opt-char');
  const cached = tcState.buildsByAccount.get(accountId);
  if (!cached || !cached.builds?.length) {
    sel.innerHTML = '<option value="">Cargá tus builds para elegir personaje...</option>';
    $('tc-opt-output').innerHTML = `
      <div class="empty-state">
        Tocá <strong>↻ Leer builds de HoYoLAB</strong> para analizar los artefactos equipados de esta cuenta.
      </div>
    `;
    return;
  }

  const prev = sel.value;
  const sorted = [...cached.builds].sort((a, b) => (b.base?.level || 0) - (a.base?.level || 0));
  sel.innerHTML = sorted
    .map(
      (b) => `
      <option value="${escapeHtml(String(b.base?.id || ''))}">
        ${escapeHtml(b.base?.name || 'Personaje')} (Nv.${b.base?.level || 1} · C${b.base?.actived_constellation_num || 0})
      </option>
    `
    )
    .join('');

  if (prev && sorted.some((b) => String(b.base?.id) === prev)) {
    sel.value = prev;
  }
  const poolCount = buildCombinedArtifactPool(accountId).length;
  $('tc-opt-status').textContent = `${cached.builds.length} personajes cargados · ${poolCount} artefactos disponibles en el pool del Optimizer.`;
  renderTcOptimizerCharacter();
}

function renderTcOptimizerCharacter(optResult = null) {
  const accountId = $('tc-opt-account').value;
  const charId = $('tc-opt-char').value;
  const cached = tcState.buildsByAccount.get(accountId);
  const detail = cached?.builds?.find((b) => String(b.base?.id) === String(charId));
  if (!detail) return;

  const scaling = $('tc-opt-scaling').value;
  const reaction = $('tc-opt-reaction').value;
  const charName = detail.base?.name || 'Personaje';
  const relics = (detail.relics || []).map((r) => normalizeHoyoRelic(r, charName));
  const totalCV = relics.reduce((sum, r) => sum + computeArtifactCV(r), 0);
  const cvTier = totalCV >= 220 ? 'S+' : totalCV >= 190 ? 'S' : totalCV >= 155 ? 'A' : totalCV >= 120 ? 'B' : 'C';

  const st = extractBaseStatsFromDetail(detail);
  const curStats = {
    hp: st.finalHp,
    atk: st.finalAtk,
    def: st.finalDef,
    em: st.finalEm,
    cr: st.finalCr,
    cd: st.finalCd,
    er: st.finalEr,
    dmgBonus: st.elemBonus
  };
  const baseScore = computeDamageScore(curStats, scaling, reaction);

  // Prioridad de Substats (+1 roll promedio)
  const rollTests = [
    { label: 'Prob. CRIT (+3.3%)', delta: { cr: 3.3 } },
    { label: 'Daño CRIT (+6.6%)', delta: { cd: 6.6 } },
    { label: 'ATQ% (+5.0%)', delta: { atk: st.baseAtk * 0.05 } },
    { label: 'HP% (+5.0%)', delta: { hp: st.baseHp * 0.05 } },
    { label: 'DEF% (+6.2%)', delta: { def: st.baseDef * 0.062 } },
    { label: 'Maestría (+19.8)', delta: { em: 19.8 } }
  ]
    .map((t) => {
      const next = { ...curStats };
      for (const [k, v] of Object.entries(t.delta)) next[k] += v;
      const gainPct = ((computeDamageScore(next, scaling, reaction) - baseScore) / Math.max(1, baseScore)) * 100;
      return { label: t.label, gainPct };
    })
    .sort((a, b) => b.gainPct - a.gainPct);

  const maxGain = Math.max(0.1, ...rollTests.map((r) => r.gainPct));

  const weapon = detail.weapon;
  const optBlockHtml = optResult
    ? `
      <section class="wiki-section" style="border-color: rgba(230, 194, 120, 0.45);">
        <h4 class="wiki-section-title">Resultado de Optimización (${optResult.gainPct >= 0 ? '+' : ''}${optResult.gainPct.toFixed(1)}% daño esperado)</h4>
        <div class="wiki-kv-grid">
          <div class="wiki-kv-row"><span class="wiki-kv-key">Crit Value optimizado</span><span class="wiki-kv-val">${optResult.cv.toFixed(1)} CV (actual: ${totalCV.toFixed(1)})</span></div>
          <div class="wiki-kv-row"><span class="wiki-kv-key">ER% estimado</span><span class="wiki-kv-val">${optResult.stats.er.toFixed(1)}%</span></div>
          <div class="wiki-kv-row"><span class="wiki-kv-key">CRIT estimado</span><span class="wiki-kv-val">${optResult.stats.cr.toFixed(1)}% / ${optResult.stats.cd.toFixed(1)}%</span></div>
          <div class="wiki-kv-row"><span class="wiki-kv-key">Piezas evaluadas</span><span class="wiki-kv-val">${optResult.poolSize} artefactos</span></div>
        </div>
        <div class="tc-artifact-grid" style="margin-top:8px;">
          ${optResult.artifacts
            .map((a) => {
              const cv = computeArtifactCV(a);
              const changed = a.owner !== charName;
              return `
                <div class="tc-art-card" style="${changed ? 'border-color: rgba(102, 217, 154, 0.55);' : ''}">
                  <div class="tc-art-head">
                    ${a.icon ? `<img class="tc-art-icon" src="${escapeHtml(a.icon)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
                    <div style="min-width:0; flex:1;">
                      <div style="font-weight:700; font-size:0.84rem;">${escapeHtml(SLOT_LABEL[a.slot] || a.slot)} · +${a.level}</div>
                      <div class="small muted" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(a.setName)}</div>
                      <div class="small" style="color:${changed ? '#66d99a' : 'var(--gold)'}; font-weight:700;">
                        ${changed ? `Tomar de: ${escapeHtml(a.owner)}` : 'Ya equipada'} · ${cv.toFixed(1)} CV
                      </div>
                    </div>
                  </div>
                  <div class="small" style="font-weight:700;">${escapeHtml(a.mainStatLabel)}: ${a.mainStatVal}${a.mainStatPct ? '%' : ''}</div>
                  <div class="tc-art-substats">
                    ${(a.substats || []).map((s) => `<span>${escapeHtml(s.label)} +${s.value}${s.pct ? '%' : ''}</span>`).join('')}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    `
    : '';

  $('tc-opt-output').innerHTML = `
    <div class="wiki-article-card">
      <div class="wiki-article-head">
        ${detail.base?.icon ? `<img class="wiki-article-icon" src="${escapeHtml(detail.base.icon)}" alt="" referrerpolicy="no-referrer" />` : ''}
        <div class="wiki-article-title-wrap">
          <h3>${escapeHtml(charName)}</h3>
          <div class="wiki-tag-list">
            <span class="badge badge-archived">Nv.${detail.base?.level || 1}</span>
            <span class="badge badge-archived">C${detail.base?.actived_constellation_num || 0}</span>
            <span class="badge badge-active">Crit Value: ${totalCV.toFixed(1)} (${cvTier})</span>
            ${weapon ? `<span class="badge badge-archived">${escapeHtml(weapon.name)} R${weapon.affix_level || 1} (Nv.${weapon.level || 1})</span>` : ''}
          </div>
        </div>
      </div>

      ${optBlockHtml}

      <div class="tc-opt-grid">
        <section class="wiki-section">
          <h4 class="wiki-section-title">Estadísticas actuales (HoYoLAB)</h4>
          <div class="wiki-kv-grid">
            <div class="wiki-kv-row"><span class="wiki-kv-key">HP</span><span class="wiki-kv-val">${Math.round(curStats.hp).toLocaleString('es-AR')}</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">ATQ</span><span class="wiki-kv-val">${Math.round(curStats.atk).toLocaleString('es-AR')}</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">DEF</span><span class="wiki-kv-val">${Math.round(curStats.def).toLocaleString('es-AR')}</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">Maestría</span><span class="wiki-kv-val">${Math.round(curStats.em)}</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">Prob. CRIT</span><span class="wiki-kv-val">${curStats.cr.toFixed(1)}%</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">Daño CRIT</span><span class="wiki-kv-val">${curStats.cd.toFixed(1)}%</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">Recarga Energía</span><span class="wiki-kv-val">${curStats.er.toFixed(1)}%</span></div>
            <div class="wiki-kv-row"><span class="wiki-kv-key">Bono Elemental</span><span class="wiki-kv-val">${curStats.dmgBonus.toFixed(1)}%</span></div>
          </div>
        </section>

        <section class="wiki-section">
          <h4 class="wiki-section-title">Prioridad de Substats (+1 roll promedio)</h4>
          <div style="display:flex; flex-direction:column; gap:8px;">
            ${rollTests
              .map(
                (r) => `
              <div class="tc-bar-row">
                <span>${escapeHtml(r.label)}</span>
                <div class="tc-bar-track"><div class="tc-bar-fill" style="width:${Math.max(2, (r.gainPct / maxGain) * 100)}%;"></div></div>
                <span style="text-align:right; font-weight:700; color:var(--gold);">+${r.gainPct.toFixed(2)}%</span>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      </div>

      <section class="wiki-section">
        <h4 class="wiki-section-title">Artefactos equipados (${relics.length}/5)</h4>
        <div class="tc-artifact-grid">
          ${relics
            .map((a) => {
              const cv = computeArtifactCV(a);
              return `
                <div class="tc-art-card">
                  <div class="tc-art-head">
                    ${a.icon ? `<img class="tc-art-icon" src="${escapeHtml(a.icon)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
                    <div style="min-width:0; flex:1;">
                      <div style="font-weight:700; font-size:0.84rem;">${escapeHtml(SLOT_LABEL[a.slot] || a.slot)} · +${a.level}</div>
                      <div class="small muted" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(a.setName)}</div>
                      <div class="small" style="color:var(--gold); font-weight:700;">${cv.toFixed(1)} CV</div>
                    </div>
                  </div>
                  <div class="small" style="font-weight:700;">${escapeHtml(a.mainStatLabel)}: ${a.mainStatVal}${a.mainStatPct ? '%' : ''}</div>
                  <div class="tc-art-substats">
                    ${(a.substats || []).map((s) => `<span>${escapeHtml(s.label)} +${s.value}${s.pct ? '%' : ''}</span>`).join('')}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    </div>
  `;
}

function runTcArtifactOptimizer() {
  const accountId = $('tc-opt-account').value;
  const charId = $('tc-opt-char').value;
  const cached = tcState.buildsByAccount.get(accountId);
  const detail = cached?.builds?.find((b) => String(b.base?.id) === String(charId));
  if (!detail) {
    showToast('Primero cargá las builds de HoYoLAB y elegí un personaje.');
    return;
  }

  const scaling = $('tc-opt-scaling').value;
  const reaction = $('tc-opt-reaction').value;
  const minER = Math.max(100, Number($('tc-opt-min-er').value || 100));
  const charName = detail.base?.name || 'Personaje';

  const curRelics = (detail.relics || []).map((r) => normalizeHoyoRelic(r, charName));
  const curArtTotals = getArtifactStatTotals(curRelics);
  const st = extractBaseStatsFromDetail(detail);

  // Restar artefactos actuales para obtener stats "desnudas" (personaje + arma)
  const naked = {
    hp: st.finalHp - (st.baseHp * curArtTotals.hp_ / 100 + curArtTotals.hp),
    atk: st.finalAtk - (st.baseAtk * curArtTotals.atk_ / 100 + curArtTotals.atk),
    def: st.finalDef - (st.baseDef * curArtTotals.def_ / 100 + curArtTotals.def),
    em: st.finalEm - curArtTotals.eleMas,
    cr: st.finalCr - curArtTotals.critRate_,
    cd: st.finalCd - curArtTotals.critDMG_,
    er: st.finalEr - curArtTotals.enerRech_,
    dmgBonus: st.elemBonus - curArtTotals.dmgBonus_
  };

  const curScore = computeDamageScore(
    {
      hp: st.finalHp, atk: st.finalAtk, def: st.finalDef, em: st.finalEm,
      cr: st.finalCr, cd: st.finalCd, er: st.finalEr, dmgBonus: st.elemBonus
    },
    scaling,
    reaction
  );

  const pool = buildCombinedArtifactPool(accountId);
  const bySlot = { flower: [], plume: [], sands: [], goblet: [], circlet: [] };
  for (const a of pool) {
    if (bySlot[a.slot]) bySlot[a.slot].push(a);
  }

  const pieceHeuristic = (a) => {
    const t = getArtifactStatTotals([a]);
    let score = t.critRate_ * 2 + t.critDMG_ + t.dmgBonus_ * 1.4;
    if (scaling === 'atk') score += t.atk_ * 1.1 + t.atk * 0.04;
    if (scaling === 'hp') score += t.hp_ * 1.1 + t.hp * 0.005;
    if (scaling === 'def') score += t.def_ * 1.1 + t.def * 0.05;
    if (scaling === 'em' || reaction !== 'none') score += t.eleMas * 0.25;
    if (minER > 105) score += t.enerRech_ * 0.7;
    return score;
  };

  const slots = ['flower', 'plume', 'sands', 'goblet', 'circlet'];
  const topPerSlot = {};
  for (const sl of slots) {
    const sorted = [...bySlot[sl]].sort((a, b) => pieceHeuristic(b) - pieceHeuristic(a)).slice(0, 7);
    const curPiece = curRelics.find((r) => r.slot === sl);
    if (curPiece && !sorted.some((x) => x.id === curPiece.id)) sorted.push(curPiece);
    topPerSlot[sl] = sorted.length > 0 ? sorted : [null];
  }

  let bestScore = -1;
  let bestCombo = null;
  let bestStats = null;

  for (const f of topPerSlot.flower) {
    for (const p of topPerSlot.plume) {
      for (const s of topPerSlot.sands) {
        for (const g of topPerSlot.goblet) {
          for (const c of topPerSlot.circlet) {
            const combo = [f, p, s, g, c].filter(Boolean);
            const t = getArtifactStatTotals(combo);
            const er = naked.er + t.enerRech_;
            if (er < minER) continue;
            const stats = {
              hp: naked.hp + st.baseHp * (t.hp_ / 100) + t.hp,
              atk: naked.atk + st.baseAtk * (t.atk_ / 100) + t.atk,
              def: naked.def + st.baseDef * (t.def_ / 100) + t.def,
              em: naked.em + t.eleMas,
              cr: naked.cr + t.critRate_,
              cd: naked.cd + t.critDMG_,
              er,
              dmgBonus: naked.dmgBonus + t.dmgBonus_
            };
            const sc = computeDamageScore(stats, scaling, reaction);
            if (sc > bestScore) {
              bestScore = sc;
              bestCombo = combo;
              bestStats = stats;
            }
          }
        }
      }
    }
  }

  if (!bestCombo) {
    showToast(`No se encontró una combinación que alcance ${minER}% de Recarga de Energía.`);
    return;
  }

  const gainPct = ((bestScore - curScore) / Math.max(1, curScore)) * 100;
  const cv = bestCombo.reduce((sum, a) => sum + computeArtifactCV(a), 0);
  renderTcOptimizerCharacter({
    artifacts: bestCombo,
    stats: bestStats,
    gainPct,
    cv,
    poolSize: pool.length
  });
}

function exportGoodJson() {
  const accountId = $('tc-opt-account').value;
  const cached = tcState.buildsByAccount.get(accountId);
  if (!cached?.builds?.length) {
    showToast('Primero cargá tus builds de HoYoLAB para exportar a GOOD.');
    return;
  }

  const toPascal = (s) =>
    String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9 ]/g, '')
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join('');

  const characters = [];
  const weapons = [];
  const artifacts = [];

  for (const b of cached.builds) {
    const cKey = toPascal(b.base?.name || 'Character');
    characters.push({
      key: cKey,
      level: Number(b.base?.level || 1),
      constellation: Number(b.base?.actived_constellation_num || 0),
      ascension: Math.min(6, Math.floor(Number(b.base?.level || 1) / 15)),
      talent: {
        auto: Number(b.skills?.[0]?.level || 1),
        skill: Number(b.skills?.[1]?.level || 1),
        burst: Number(b.skills?.[2]?.level || 1)
      }
    });
    if (b.weapon) {
      weapons.push({
        key: toPascal(b.weapon.name),
        level: Number(b.weapon.level || 1),
        ascension: Math.min(6, Math.floor(Number(b.weapon.level || 1) / 15)),
        refinement: Number(b.weapon.affix_level || 1),
        location: cKey,
        lock: true
      });
    }
    for (const r of b.relics || []) {
      const norm = normalizeHoyoRelic(r, cKey);
      artifacts.push({
        setKey: toPascal(norm.setName),
        slotKey: norm.slot,
        level: norm.level,
        rarity: norm.rarity,
        mainStatKey: norm.mainStatKey,
        location: cKey,
        lock: true,
        substats: norm.substats.map((s) => ({ key: s.key, value: s.value }))
      });
    }
  }

  const good = {
    format: 'GOOD',
    version: 2,
    source: 'Denshin',
    characters,
    weapons,
    artifacts
  };

  const accName = state.accounts.find((a) => a.id === accountId)?.name || 'cuenta';
  const blob = new Blob([JSON.stringify(good, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `denshin_good_${accName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast(`Exportado GOOD con ${characters.length} personajes y ${artifacts.length} artefactos.`);
}

// ----------------------------------------------------------------------------
// PESTAÑA 2: GC SIM (db.kqm.gg — Equipos, DPS y Rotaciones)
// ----------------------------------------------------------------------------
function getOwnedNameSetForAccount(accountId) {
  const set = new Set();
  if (!accountId) return set;
  const charById = new Map(state.characters.map((c) => [c.id, c]));
  for (const r of state.roster) {
    if (r.account_id === accountId && r.owned) {
      const ch = charById.get(r.character_id);
      if (ch?.name) set.add(normalizeCharNameKey(ch.name));
    }
  }
  return set;
}

function renderGcsimTeams() {
  const grid = $('tc-gcsim-grid');
  const accountId = $('tc-gcsim-account').value;
  const ownedOnly = $('tc-gcsim-owned-only').checked;
  const ownedSet = getOwnedNameSetForAccount(accountId);

  const isOwnedChar = (gcName) => {
    const nk = normalizeCharNameKey(gcName);
    if (!nk) return false;
    if (ownedSet.has(nk)) return true;
    for (const ow of ownedSet) {
      if (ow.includes(nk) || nk.includes(ow)) return true;
    }
    return false;
  };

  let list = tcState.gcsimTeams;
  if (ownedOnly) {
    list = list.filter((t) => (t.char_names || []).every((cn) => isOwnedChar(cn)));
  }

  $('tc-gcsim-count').textContent = `${list.length} equipos mostrados`;

  if (!list.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">No se encontraron equipos con esos filtros.</div>`;
    return;
  }

  grid.innerHTML = list
    .map((t) => {
      const members = (t.team && t.team.length ? t.team : (t.char_names || []).map((n) => ({ name: n })));
      return `
        <button type="button" class="tc-team-card" data-gcsim-id="${escapeHtml(t.id)}">
          <div class="tc-team-top">
            <span class="tc-dps-badge">${Math.round(t.mean_dps_per_target || 0).toLocaleString('es-AR')} DPS</span>
            <span class="small muted">${t.target_count || 1} obj · ${(t.duration_mean || 0).toFixed(1)}s</span>
          </div>
          <div class="tc-team-members">
            ${members
              .map((m) => {
                const icon = findCatalogIconByName(m.name);
                const owned = isOwnedChar(m.name);
                const label = m.name ? m.name[0].toUpperCase() + m.name.slice(1) : '';
                return `
                  <div class="tc-member-mini ${owned ? 'owned' : ''}">
                    ${icon ? `<img src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
                    <span>${escapeHtml(label)}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
          ${t.description ? `<div class="small muted" style="display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;">${escapeHtml(t.description)}</div>` : ''}
        </button>
      `;
    })
    .join('');
}

async function runGcsimSearch() {
  $('tc-gcsim-detail-view').classList.add('hidden');
  $('tc-gcsim-browse').classList.remove('hidden');
  $('tc-gcsim-grid').innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">Consultando base de datos GC SIM (db.kqm.gg)...</div>`;

  const kw = $('tc-gcsim-search').value.trim();
  const sort = $('tc-gcsim-sort').value;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'gcsim_search', keyword: kw || undefined, sort, limit: 36 }
  });

  if (error || !data?.ok) {
    const msg = await extractEdgeError(error, data);
    $('tc-gcsim-grid').innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">Error consultando GC SIM: ${escapeHtml(msg)}</div>`;
    return;
  }

  tcState.gcsimTeams = data.teams || [];
  renderGcsimTeams();
}

async function openGcsimDetail(simId) {
  $('tc-gcsim-browse').classList.add('hidden');
  $('tc-gcsim-detail-view').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'instant' });

  const renderDetail = (detail) => {
    const stats = detail.statistics || {};
    const meanDps = stats.dps?.mean || 0;
    const chars = detail.character_details || [];
    const charDps = stats.character_dps || [];
    const totalCharDps = charDps.reduce((s, x) => s + (x?.mean || 0), 0) || meanDps || 1;

    const dpsBarsHtml = chars
      .map((c, idx) => {
        const d = charDps[idx]?.mean || 0;
        const pct = (d / totalCharDps) * 100;
        const label = c.name ? c.name[0].toUpperCase() + c.name.slice(1) : `PJ ${idx + 1}`;
        return `
          <div class="tc-bar-row">
            <span>${escapeHtml(label)}</span>
            <div class="tc-bar-track"><div class="tc-bar-fill" style="width:${Math.max(2, pct)}%;"></div></div>
            <span style="text-align:right; font-weight:700; color:var(--gold);">${Math.round(d).toLocaleString('es-AR')}</span>
          </div>
        `;
      })
      .join('');

    const buildsHtml = chars
      .map((c) => {
        const icon = findCatalogIconByName(c.name);
        const sets = c.sets
          ? Object.entries(c.sets)
              .map(([k, v]) => `${k} (${v}pc)`)
              .join(' · ')
          : '';
        const w = c.weapon ? `${c.weapon.name} R${c.weapon.refine || 1} (Nv.${c.weapon.level || 90})` : '';
        const t = c.talents ? `${c.talents.attack}/${c.talents.skill}/${c.talents.burst}` : '';
        return `
          <div class="wiki-subcard">
            ${icon ? `<img class="wiki-subcard-icon" src="${escapeHtml(icon)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
            <div style="flex:1; min-width:0;">
              <div style="font-weight:700;">${escapeHtml(c.name || '')} · Nv.${c.level || 90} ${c.cons !== undefined ? `· C${c.cons}` : ''} ${t ? `· Talentos ${t}` : ''}</div>
              ${w ? `<div class="small muted">Arma: ${escapeHtml(w)}</div>` : ''}
              ${sets ? `<div class="small muted">Sets: ${escapeHtml(sets)}</div>` : ''}
            </div>
          </div>
        `;
      })
      .join('');

    $('tc-gcsim-detail-content').innerHTML = `
      <article class="wiki-article-card">
        <div class="tc-team-top" style="flex-wrap:wrap;">
          <h3 style="margin:0;">Simulación GC SIM</h3>
          <span class="tc-dps-badge">${Math.round(meanDps).toLocaleString('es-AR')} DPS promedio</span>
        </div>
        <div class="wiki-kv-grid">
          <div class="wiki-kv-row"><span class="wiki-kv-key">Duración promedio</span><span class="wiki-kv-val">${(stats.duration?.mean || 0).toFixed(1)}s</span></div>
          <div class="wiki-kv-row"><span class="wiki-kv-key">Iteraciones</span><span class="wiki-kv-val">${Number(stats.iterations || 0).toLocaleString('es-AR')}</span></div>
          <div class="wiki-kv-row"><span class="wiki-kv-key">DPS Min / Max</span><span class="wiki-kv-val">${Math.round(stats.dps?.min || 0).toLocaleString('es-AR')} / ${Math.round(stats.dps?.max || 0).toLocaleString('es-AR')}</span></div>
          <div class="wiki-kv-row"><span class="wiki-kv-key">Versión sim</span><span class="wiki-kv-val">${escapeHtml(detail.sim_version || '—')}</span></div>
        </div>

        <section class="wiki-section">
          <h4 class="wiki-section-title">Contribución de DPS por personaje</h4>
          <div style="display:flex; flex-direction:column; gap:8px;">${dpsBarsHtml}</div>
        </section>

        <section class="wiki-section">
          <h4 class="wiki-section-title">Builds del equipo</h4>
          <div class="wiki-item-list">${buildsHtml}</div>
        </section>

        <section class="wiki-section">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <h4 class="wiki-section-title">Rotación y configuración (gcsim config)</h4>
            <button type="button" id="btn-copy-gcsim-cfg" class="btn btn-secondary btn-sm">Copiar config</button>
          </div>
          <pre class="tc-code-block">${escapeHtml(detail.config_file || '')}</pre>
        </section>
      </article>
    `;

    const copyBtn = $('btn-copy-gcsim-cfg');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(detail.config_file || '');
        showToast('Configuración de gcsim copiada.');
      });
    }
  };

  if (tcState.gcsimDetailCache.has(simId)) {
    renderDetail(tcState.gcsimDetailCache.get(simId));
    return;
  }

  $('tc-gcsim-detail-content').innerHTML = `<div class="empty-state">Cargando simulación completa desde db.kqm.gg...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'gcsim_detail', sim_id: simId }
  });

  if (error || !data?.ok || !data.detail) {
    const msg = await extractEdgeError(error, data);
    $('tc-gcsim-detail-content').innerHTML = `<div class="empty-state">No se pudo cargar la simulación: ${escapeHtml(msg)}</div>`;
    return;
  }

  tcState.gcsimDetailCache.set(simId, data.detail);
  renderDetail(data.detail);
}

// ----------------------------------------------------------------------------
// PESTAÑA 3: KQM (KeqingMains Quick Guides dentro de Denshin)
// ----------------------------------------------------------------------------
function sanitizeKqmHtml(rawHtml) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(rawHtml || '');
  const allowed = new Set([
    'H1', 'H2', 'H3', 'H4', 'P', 'BR', 'SPAN', 'STRONG', 'B', 'EM', 'I',
    'UL', 'OL', 'LI', 'DIV', 'SECTION', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'IMG', 'FIGURE', 'FIGCAPTION', 'BLOCKQUOTE', 'HR'
  ]);
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if (!allowed.has(child.tagName)) {
          if (['SCRIPT', 'STYLE', 'NAV', 'FORM', 'BUTTON'].includes(child.tagName)) {
            child.remove();
          } else {
            const frag = document.createDocumentFragment();
            while (child.firstChild) frag.appendChild(child.firstChild);
            walk(frag);
            child.replaceWith(frag);
          }
          continue;
        }
        for (const attr of Array.from(child.attributes)) {
          const n = attr.name.toLowerCase();
          if (child.tagName === 'IMG' && (n === 'src' || n === 'data-src') && /^https?:\/\//i.test(attr.value)) {
            if (n === 'data-src' && !child.getAttribute('src')) {
              child.setAttribute('src', attr.value);
            }
            child.setAttribute('loading', 'lazy');
            child.setAttribute('referrerpolicy', 'no-referrer');
            continue;
          }
          if (n === 'colspan' || n === 'rowspan') continue;
          child.removeAttribute(attr.name);
        }
        walk(child);
      }
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}

function renderKqmGrid() {
  const grid = $('tc-kqm-grid');
  const q = normalizeCharNameKey($('tc-kqm-search').value);
  const filtered = q
    ? tcState.kqmGuides.filter((g) => normalizeCharNameKey(g.name).includes(q) || normalizeCharNameKey(g.slug).includes(q))
    : tcState.kqmGuides;

  $('tc-kqm-meta').textContent = `${filtered.length} Quick Guides oficiales de KeqingMains`;

  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">No se encontraron guías de KQM para esa búsqueda.</div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((g) => {
      const icon = findCatalogIconByName(g.name);
      return `
        <button type="button" class="wiki-result-card" data-kqm-slug="${escapeHtml(g.slug)}">
          ${icon ? `<img class="wiki-result-icon" src="${escapeHtml(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div class="wiki-result-info">
            <span class="wiki-result-name">${escapeHtml(g.name)}</span>
            <span class="wiki-result-sub">KQM Quick Guide</span>
          </div>
        </button>
      `;
    })
    .join('');
}

async function loadKqmList() {
  $('tc-kqm-grid').innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">Cargando índice de Quick Guides desde KeqingMains...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'kqm_list' }
  });

  if (error || !data?.ok) {
    const msg = await extractEdgeError(error, data);
    $('tc-kqm-grid').innerHTML = `<div class="empty-state" style="grid-column:1 / -1;">Error cargando KQM: ${escapeHtml(msg)}</div>`;
    return;
  }

  tcState.kqmGuides = data.guides || [];
  renderKqmGrid();
}

async function openKqmGuide(slug) {
  $('tc-kqm-browse').classList.add('hidden');
  $('tc-kqm-reader-view').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'instant' });

  const renderGuide = (g) => {
    $('tc-kqm-reader-meta').textContent = `Fuente: keqingmains.com/q/${g.slug}/`;
    $('tc-kqm-reader-content').innerHTML = `
      <article class="wiki-article-card tc-kqm-article">
        <h3 style="margin:0;">${escapeHtml(g.title || g.slug)}</h3>
        <div>${sanitizeKqmHtml(g.html)}</div>
      </article>
    `;
  };

  if (tcState.kqmGuideCache.has(slug)) {
    renderGuide(tcState.kqmGuideCache.get(slug));
    return;
  }

  $('tc-kqm-reader-content').innerHTML = `<div class="empty-state">Cargando Quick Guide de KeqingMains...</div>`;

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'kqm_guide', slug }
  });

  if (error || !data?.ok || !data.html) {
    const msg = await extractEdgeError(error, data);
    $('tc-kqm-reader-content').innerHTML = `<div class="empty-state">No se pudo cargar la guía: ${escapeHtml(msg)}</div>`;
    return;
  }

  tcState.kqmGuideCache.set(slug, data);
  renderGuide(data);
}

// Event listeners del módulo Theorycrafting
document.querySelectorAll('[data-tc-tab]').forEach((btn) => {
  btn.addEventListener('click', () => switchTcTab(btn.dataset.tcTab));
});

$('tc-opt-account').addEventListener('change', (e) => {
  loadCachedAccountBuilds(e.target.value);
});

$('tc-opt-char').addEventListener('change', () => renderTcOptimizerCharacter());
$('tc-opt-scaling').addEventListener('change', () => renderTcOptimizerCharacter());
$('tc-opt-reaction').addEventListener('change', () => renderTcOptimizerCharacter());
$('btn-tc-run-opt').addEventListener('click', () => runTcArtifactOptimizer());
$('btn-tc-export-good').addEventListener('click', () => exportGoodJson());

$('btn-tc-load-builds').addEventListener('click', async () => {
  const accountId = $('tc-opt-account').value;
  if (!accountId) {
    showToast('Seleccioná una cuenta primero.');
    return;
  }
  const btn = $('btn-tc-load-builds');
  btn.disabled = true;
  btn.textContent = 'Leyendo HoYoLAB...';
  $('tc-opt-status').textContent = 'Leyendo armas y artefactos equipados desde HoYoLAB (en lotes seguros de 8)...';

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'account_builds', account_id: accountId }
  });

  btn.disabled = false;
  btn.textContent = '↻ Leer builds de HoYoLAB';

  if (error || !data?.ok) {
    const msg = await extractEdgeError(error, data);
    $('tc-opt-status').textContent = `Error leyendo builds: ${msg}`;
    showToast(`Error: ${msg}`);
    return;
  }

  const payload = { builds: data.builds || [], property_map: data.property_map || {} };
  tcState.buildsByAccount.set(accountId, payload);
  try {
    localStorage.setItem(`denshin_tc_builds_${accountId}`, JSON.stringify(payload));
  } catch {
    // localStorage lleno: mantener en memoria
  }
  populateTcCharSelect(accountId);
  showToast(`Se cargaron ${payload.builds.length} builds equipadas de HoYoLAB.`);
});

$('tc-import-good-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const json = JSON.parse(await file.text());
    const arts = Array.isArray(json?.artifacts) ? json.artifacts : [];
    const propLabelByKey = Object.fromEntries(
      Object.values(HOYO_PROP_MAP).map((p) => [p.key, p])
    );
    tcState.importedGoodArtifacts = arts.map((a, idx) => {
      const mInfo = propLabelByKey[a.mainStatKey] || { label: a.mainStatKey, pct: String(a.mainStatKey || '').endsWith('_') };
      return {
        id: `good-${idx}`,
        slot: a.slotKey || 'flower',
        name: a.setKey || 'Artefacto',
        setName: a.setKey || 'Set GOOD',
        level: Number(a.level || 0),
        rarity: Number(a.rarity || 5),
        icon: '',
        owner: a.location ? `${a.location} (GOOD)` : 'Mochila (GOOD)',
        source: 'good',
        mainStatKey: a.mainStatKey,
        mainStatLabel: mInfo.label,
        mainStatPct: mInfo.pct,
        mainStatVal: Number(a.mainStatVal || 0),
        substats: (a.substats || []).map((s) => {
          const sInfo = propLabelByKey[s.key] || { label: s.key, pct: String(s.key || '').endsWith('_') };
          return { key: s.key, label: sInfo.label, pct: sInfo.pct, value: Number(s.value || 0) };
        })
      };
    });
    const accId = $('tc-opt-account').value;
    const total = buildCombinedArtifactPool(accId).length;
    $('tc-opt-status').textContent = `GOOD importado (+${tcState.importedGoodArtifacts.length} artefactos). Total en pool: ${total}.`;
    showToast(`Se importaron ${tcState.importedGoodArtifacts.length} artefactos desde GOOD.`);
  } catch {
    showToast('El archivo seleccionado no es un JSON GOOD válido.');
  }
  e.target.value = '';
});

$('tc-gcsim-form').addEventListener('submit', (e) => {
  e.preventDefault();
  runGcsimSearch();
});

$('tc-gcsim-sort').addEventListener('change', () => runGcsimSearch());
$('tc-gcsim-account').addEventListener('change', () => renderGcsimTeams());
$('tc-gcsim-owned-only').addEventListener('change', () => renderGcsimTeams());

$('tc-gcsim-grid').addEventListener('click', (e) => {
  const card = e.target.closest('[data-gcsim-id]');
  if (card) openGcsimDetail(card.dataset.gcsimId);
});

$('btn-tc-gcsim-back').addEventListener('click', () => {
  $('tc-gcsim-detail-view').classList.add('hidden');
  $('tc-gcsim-browse').classList.remove('hidden');
});

$('tc-kqm-search').addEventListener('input', () => renderKqmGrid());

$('tc-kqm-grid').addEventListener('click', (e) => {
  const card = e.target.closest('[data-kqm-slug]');
  if (card) openKqmGuide(card.dataset.kqmSlug);
});

$('btn-tc-kqm-back').addEventListener('click', () => {
  $('tc-kqm-reader-view').classList.add('hidden');
  $('tc-kqm-browse').classList.remove('hidden');
});

// ============================================================================
// MÓDULO PLANNER: CALCULADORA DE MATERIALES DE PERSONAJES Y LISTA DE FARMEO
// ============================================================================
const PLANNER_QUEUE_KEY = 'denshin_planner_queue_v1';

const PLANNER_LEVEL_STEPS = [
  { key: '1', label: 'Nv. 1', exp: 0, asc: 0 },
  { key: '20', label: 'Nv. 20', exp: 120175, asc: 0 },
  { key: '20+', label: 'Nv. 20+', exp: 120175, asc: 1 },
  { key: '40', label: 'Nv. 40', exp: 698500, asc: 1 },
  { key: '40+', label: 'Nv. 40+', exp: 698500, asc: 2 },
  { key: '50', label: 'Nv. 50', exp: 1277600, asc: 2 },
  { key: '50+', label: 'Nv. 50+', exp: 1277600, asc: 3 },
  { key: '60', label: 'Nv. 60', exp: 2131725, asc: 3 },
  { key: '60+', label: 'Nv. 60+', exp: 2131725, asc: 4 },
  { key: '70', label: 'Nv. 70', exp: 3327650, asc: 4 },
  { key: '70+', label: 'Nv. 70+', exp: 3327650, asc: 5 },
  { key: '80', label: 'Nv. 80', exp: 4939525, asc: 5 },
  { key: '80+', label: 'Nv. 80+', exp: 4939525, asc: 6 },
  { key: '90', label: 'Nv. 90', exp: 8362650, asc: 6 }
];

// Costos exactos por cada ascensión (índice 1..6)
const ASCENSION_COSTS = [
  null,
  { mora: 20000, gemTier: 0, gemQty: 1, spec: 3, commonTier: 0, commonQty: 3, boss: 0 },
  { mora: 40000, gemTier: 1, gemQty: 3, spec: 10, commonTier: 0, commonQty: 15, boss: 2 },
  { mora: 60000, gemTier: 1, gemQty: 6, spec: 20, commonTier: 1, commonQty: 12, boss: 4 },
  { mora: 80000, gemTier: 2, gemQty: 3, spec: 30, commonTier: 1, commonQty: 18, boss: 8 },
  { mora: 100000, gemTier: 2, gemQty: 6, spec: 45, commonTier: 2, commonQty: 12, boss: 12 },
  { mora: 120000, gemTier: 3, gemQty: 6, spec: 60, commonTier: 2, commonQty: 24, boss: 20 }
];

// Costos exactos por cada nivel de talento (1->2 hasta 9->10, índice 2..10)
const TALENT_COSTS = {
  2: { mora: 12500, bookTier: 0, bookQty: 3, commonTier: 0, commonQty: 6, weekly: 0, crown: 0 },
  3: { mora: 17500, bookTier: 1, bookQty: 2, commonTier: 1, commonQty: 3, weekly: 0, crown: 0 },
  4: { mora: 25000, bookTier: 1, bookQty: 4, commonTier: 1, commonQty: 4, weekly: 0, crown: 0 },
  5: { mora: 30000, bookTier: 1, bookQty: 6, commonTier: 1, commonQty: 6, weekly: 0, crown: 0 },
  6: { mora: 37500, bookTier: 1, bookQty: 9, commonTier: 1, commonQty: 9, weekly: 0, crown: 0 },
  7: { mora: 120000, bookTier: 2, bookQty: 4, commonTier: 2, commonQty: 4, weekly: 1, crown: 0 },
  8: { mora: 260000, bookTier: 2, bookQty: 6, commonTier: 2, commonQty: 6, weekly: 1, crown: 0 },
  9: { mora: 450000, bookTier: 2, bookQty: 12, commonTier: 2, commonQty: 9, weekly: 2, crown: 0 },
  10: { mora: 700000, bookTier: 2, bookQty: 16, commonTier: 2, commonQty: 12, weekly: 2, crown: 1 }
};

const plannerState = {
  initialized: false,
  chars: [],
  charEntryCache: new Map(), // charId -> entry
  queue: [] // [{ uid, charId, charName, icon, lvFrom, lvTo, aaFrom, aaTo, eFrom, eTo, qFrom, qTo }]
};

function loadPlannerQueue() {
  try {
    const raw = localStorage.getItem(PLANNER_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    plannerState.queue = Array.isArray(parsed) ? parsed : [];
  } catch {
    plannerState.queue = [];
  }
}

function savePlannerQueue() {
  try {
    localStorage.setItem(PLANNER_QUEUE_KEY, JSON.stringify(plannerState.queue));
  } catch {
    // ignorar
  }
}

function initPlannerSelectOptions() {
  const lvOpts = PLANNER_LEVEL_STEPS.map(
    (s) => `<option value="${s.key}">${s.label}</option>`
  ).join('');
  $('planner-lv-from').innerHTML = lvOpts;
  $('planner-lv-to').innerHTML = lvOpts;
  $('planner-lv-from').value = '1';
  $('planner-lv-to').value = '90';

  const talOpts = Array.from({ length: 10 }, (_, i) => i + 1)
    .map((n) => `<option value="${n}">Nv. ${n}</option>`)
    .join('');
  ['planner-aa-from', 'planner-aa-to', 'planner-e-from', 'planner-e-to', 'planner-q-from', 'planner-q-to'].forEach((id) => {
    $(id).innerHTML = talOpts;
  });
  $('planner-aa-from').value = '1';
  $('planner-aa-to').value = '9';
  $('planner-e-from').value = '1';
  $('planner-e-to').value = '9';
  $('planner-q-from').value = '1';
  $('planner-q-to').value = '9';
}

function populatePlannerCharSelect(filterText = '') {
  const sel = $('planner-char-select');
  const prev = sel.value;
  const q = normalizeCharNameKey(filterText);
  const filtered = q
    ? plannerState.chars.filter((c) => normalizeCharNameKey(c.name).includes(q))
    : plannerState.chars;

  if (!filtered.length) {
    sel.innerHTML = '<option value="">Sin coincidencias...</option>';
    return;
  }

  sel.innerHTML = filtered
    .map(
      (c) => `
      <option value="${escapeHtml(c.id)}">
        ${escapeHtml(c.name)}${c.element && c.element !== 'None' ? ` · ${escapeHtml(c.element)}` : ''}${c.rarity ? ` (${c.rarity}★)` : ''}
      </option>
    `
    )
    .join('');

  if (prev && filtered.some((c) => c.id === prev)) {
    sel.value = prev;
  }
}

async function fetchPlannerCharEntry(charId) {
  if (!charId) return null;
  if (plannerState.charEntryCache.has(charId)) {
    return plannerState.charEntryCache.get(charId);
  }
  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: {
      mode: 'lunaris_entry',
      category: 'char',
      item_id: charId,
      version: lunarisVersion
    }
  });
  if (error || !data?.ok || !data.entry) {
    return null;
  }
  if (data.materials_meta && typeof data.materials_meta === 'object') {
    for (const [mid, m] of Object.entries(data.materials_meta)) {
      lunarisMaterialsMap.set(String(mid), m);
    }
  }
  plannerState.charEntryCache.set(charId, data.entry);
  return data.entry;
}

function sortMatIdsByTier(obj) {
  if (!obj || typeof obj !== 'object') return [];
  return Object.keys(obj)
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b));
}

function computeCharacterPlanMaterials(entry, plan) {
  const fromStep = PLANNER_LEVEL_STEPS.find((s) => s.key === plan.lvFrom) || PLANNER_LEVEL_STEPS[0];
  const toStep = PLANNER_LEVEL_STEPS.find((s) => s.key === plan.lvTo) || PLANNER_LEVEL_STEPS[PLANNER_LEVEL_STEPS.length - 1];

  const asc = entry?.ascension || {};
  const lev = entry?.skills?.leveling || {};

  const gemIds = sortMatIdsByTier(asc.elemental);
  const commonIds = sortMatIdsByTier(asc.worldmonster || lev.worldmonster);
  const bossIds = sortMatIdsByTier(asc.elitemonster);
  const specIds = sortMatIdsByTier(asc.speciality);
  const bookIds = sortMatIdsByTier(lev.books);
  const weeklyIds = sortMatIdsByTier(lev.weekly);
  const crownIds = sortMatIdsByTier(lev.crown);

  const qtyById = new Map();
  const addQty = (id, amount, group) => {
    if (!id || !amount || amount <= 0) return;
    const key = String(id);
    const prev = qtyById.get(key) || { id: key, qty: 0, group };
    prev.qty += amount;
    qtyById.set(key, prev);
  };

  let totalMora = 0;
  let totalExp = 0;

  // 1. EXP + Mora por nivel
  if (toStep.exp > fromStep.exp) {
    totalExp = toStep.exp - fromStep.exp;
    const wits = Math.ceil(totalExp / 20000);
    addQty('104003', wits, 'Nivel y Mora');
    totalMora += Math.round(totalExp / 5);
  }

  // 2. Ascensiones
  if (toStep.asc > fromStep.asc) {
    for (let a = fromStep.asc + 1; a <= toStep.asc; a++) {
      const c = ASCENSION_COSTS[a];
      if (!c) continue;
      totalMora += c.mora;
      if (gemIds[c.gemTier]) addQty(gemIds[c.gemTier], c.gemQty, 'Ascensión');
      if (bossIds[0] && c.boss > 0) addQty(bossIds[0], c.boss, 'Ascensión');
      if (specIds[0] && c.spec > 0) addQty(specIds[0], c.spec, 'Ascensión');
      if (commonIds[c.commonTier]) addQty(commonIds[c.commonTier], c.commonQty, 'Enemigos');
    }
  }

  // 3. Talentos (AA, E, Q)
  const talentRanges = [
    [Number(plan.aaFrom || 1), Number(plan.aaTo || 1)],
    [Number(plan.eFrom || 1), Number(plan.eTo || 1)],
    [Number(plan.qFrom || 1), Number(plan.qTo || 1)]
  ];

  for (const [tf, tt] of talentRanges) {
    if (tt <= tf) continue;
    for (let lv = tf + 1; lv <= tt; lv++) {
      const c = TALENT_COSTS[lv];
      if (!c) continue;
      totalMora += c.mora;
      if (bookIds[c.bookTier]) addQty(bookIds[c.bookTier], c.bookQty, 'Talentos');
      if (commonIds[c.commonTier]) addQty(commonIds[c.commonTier], c.commonQty, 'Enemigos');
      if (weeklyIds[0] && c.weekly > 0) addQty(weeklyIds[0], c.weekly, 'Talentos');
      if (c.crown > 0) addQty(crownIds[0] || '104319', c.crown, 'Talentos');
    }
  }

  if (totalMora > 0) {
    addQty('202', totalMora, 'Nivel y Mora');
  }

  // Estimación orientativa de Resina Original
  const bossQty = bossIds[0] ? (qtyById.get(bossIds[0])?.qty || 0) : 0;
  const witsQty = qtyById.get('104003')?.qty || 0;
  const bookT1 = bookIds[0] ? (qtyById.get(bookIds[0])?.qty || 0) : 0;
  const bookT2 = bookIds[1] ? (qtyById.get(bookIds[1])?.qty || 0) : 0;
  const bookT3 = bookIds[2] ? (qtyById.get(bookIds[2])?.qty || 0) : 0;
  const greenEqBooks = bookT1 + bookT2 * 3 + bookT3 * 9;
  const weeklyQty = weeklyIds[0] ? (qtyById.get(weeklyIds[0])?.qty || 0) : 0;

  const estResin =
    Math.ceil(bossQty / 2.5) * 40 +
    Math.ceil(witsQty / 5) * 20 +
    Math.ceil(totalMora / 60000) * 20 +
    Math.ceil(greenEqBooks / 9) * 20 +
    Math.ceil(weeklyQty / 2.2) * 30;

  return {
    items: Array.from(qtyById.values()),
    totalMora,
    witsQty,
    estResin
  };
}

function translateMaterialSourceEs(src) {
  let s = String(src || '').trim();
  if (!s) return '';
  const rules = [
    [/Check the Enemies Tab in the Adventurer Handbook/gi, 'Manual del Aventurero → Enemigos'],
    [/Obtained from the Crafting Bench Conversion Tab/gi, 'Conversión en mesa de fabricación'],
    [/Domain of Mastery:/gi, 'Dominio de la Maestría:'],
    [/Domain of Forgery:/gi, 'Dominio de la Forja:'],
    [/Dropped by Lv\.\s*(\d+)\+\s*/gi, 'Obtenido de (Nv.$1+): '],
    [/Dropped by\s+/gi, 'Obtenido de: '],
    [/Lv\.\s*(\d+)\+\s*(.+?)\s+Challenge Reward/gi, 'Recompensa de jefe semanal Nv.$1+: $2'],
    [/Challenge Reward/gi, 'Recompensa de desafío'],
    [/Recommendation:\s*Found in\s*/gi, 'Recomendado: '],
    [/Found in the wild/gi, 'Recolección en el mundo abierto'],
    [/Found in\s+/gi, 'Encontrado en '],
    [/Grown in the Serenitea Pot/gi, 'Cultivable en la Relajatetera'],
    [/Exchanged in the Gift Shop/gi, 'Canjeable en la Tienda de regalos'],
    [/Stardust Exchange/gi, 'Canje de Polvo estelar'],
    [/Crafted/gi, 'Sintetizado en mesa de fabricación']
  ];
  for (const [rx, rep] of rules) {
    s = s.replace(rx, rep);
  }
  return s;
}

function getMaterialSourceSummary(matId) {
  const idStr = String(matId);
  if (idStr === '202') return 'Flor de la Riqueza (Líneas Ley), misiones, eventos y exploración.';
  if (idStr === '104003') return 'Flor de la Revelación (Líneas Ley), eventos y cofres.';
  if (idStr === '104319') return 'Eventos limitados y árboles/fuentes de ofrendas regionales.';

  const meta = lunarisMaterialsMap.get(idStr);
  const sources = Array.isArray(meta?.enSources) ? meta.enSources.filter(Boolean) : [];
  if (sources.length > 0) {
    return sources.slice(0, 2).map(translateMaterialSourceEs).join(' · ');
  }
  return 'Tocá para ver detalles y cómo obtenerlo.';
}

function renderPlannerMaterialCards(items) {
  if (!items.length) {
    return '<div class="small muted">No se necesitan materiales para el rango seleccionado (el objetivo es igual o menor al nivel actual).</div>';
  }

  const groupOrder = ['Nivel y Mora', 'Ascensión', 'Talentos', 'Enemigos'];
  const grouped = new Map();
  for (const it of items) {
    const g = it.group || 'Otros';
    if (!grouped.has(g)) grouped.set(g, []);
    grouped.get(g).push(it);
  }

  return groupOrder
    .filter((g) => grouped.has(g))
    .map((g) => {
      const list = grouped.get(g);
      return `
        <section class="wiki-section">
          <h4 class="wiki-section-title">${escapeHtml(g)}</h4>
          <div class="planner-mat-grid">
            ${list
              .map((it) => {
                const meta = lunarisMaterialsMap.get(it.id);
                const name =
                  it.id === '202'
                    ? 'Mora'
                    : it.id === '104003'
                      ? 'Ingenio del Héroe'
                      : meta?.esName || meta?.enName || `Material #${it.id}`;
                const iconUrl = lunarisAsset('items', meta?.icon || `UI_ItemIcon_${it.id}`);
                const sourceText = getMaterialSourceSummary(it.id);
                const monsters = Array.isArray(meta?.source_monsters) ? meta.source_monsters : [];
                const monstersHtml = monsters.length
                  ? `
                    <div class="planner-enemy-row">
                      ${monsters
                        .map(
                          (mon) => `
                        <span class="planner-enemy-pill">
                          <img src="${escapeHtml(mon.icon_url)}" alt="${escapeHtml(mon.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />
                          <span>${escapeHtml(mon.name)}</span>
                        </span>
                      `
                        )
                        .join('')}
                    </div>
                  `
                  : '';

                return `
                  <button type="button" class="planner-mat-card" data-planner-mat-id="${escapeHtml(it.id)}">
                    <div class="planner-mat-icon-wrap">
                      <img src="${escapeHtml(iconUrl)}" alt="${escapeHtml(name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />
                    </div>
                    <div class="planner-mat-info">
                      <div class="planner-mat-top">
                        <span class="planner-mat-name">${escapeHtml(name)}</span>
                        <span class="planner-mat-qty-badge">×${it.qty.toLocaleString('es-AR')}</span>
                      </div>
                      <span class="planner-mat-source">${escapeHtml(sourceText)}</span>
                      ${monstersHtml}
                    </div>
                  </button>
                `;
              })
              .join('')}
          </div>
        </section>
      `;
    })
    .join('');
}

function getCurrentPlannerFormValues() {
  return {
    charId: $('planner-char-select').value,
    lvFrom: $('planner-lv-from').value,
    lvTo: $('planner-lv-to').value,
    aaFrom: Number($('planner-aa-from').value || 1),
    aaTo: Number($('planner-aa-to').value || 1),
    eFrom: Number($('planner-e-from').value || 1),
    eTo: Number($('planner-e-to').value || 1),
    qFrom: Number($('planner-q-from').value || 1),
    qTo: Number($('planner-q-to').value || 1)
  };
}

async function renderPlannerCalculation() {
  const plan = getCurrentPlannerFormValues();
  const out = $('planner-calc-output');
  if (!plan.charId) {
    out.innerHTML = `<div class="empty-state">Elegí un personaje para calcular sus materiales de ascensión y talentos.</div>`;
    return;
  }

  out.innerHTML = `<div class="empty-state">Calculando materiales del personaje...</div>`;
  const entry = await fetchPlannerCharEntry(plan.charId);
  if (!entry) {
    out.innerHTML = `<div class="empty-state">No se pudieron cargar los materiales de este personaje desde Lunaris.</div>`;
    return;
  }

  const info = entry.info || {};
  const defaultCostume = Array.isArray(entry.costumes)
    ? entry.costumes.find((c) => c.isDefault) || entry.costumes[0]
    : null;
  const avatarIcon = defaultCostume?.icon ? lunarisAsset('avataricon', defaultCostume.icon) : '';
  const calc = computeCharacterPlanMaterials(entry, plan);

  out.innerHTML = `
    <article class="wiki-article-card">
      <div class="wiki-article-head">
        ${avatarIcon ? `<img class="wiki-article-icon" src="${escapeHtml(avatarIcon)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
        <div class="wiki-article-title-wrap">
          <h3>${escapeHtml(info.name || 'Personaje')}</h3>
          <div class="wiki-tag-list">
            <span class="badge badge-archived">Nivel ${escapeHtml(plan.lvFrom)} → ${escapeHtml(plan.lvTo)}</span>
            <span class="badge badge-archived">Talentos ${plan.aaFrom}/${plan.eFrom}/${plan.qFrom} → ${plan.aaTo}/${plan.eTo}/${plan.qTo}</span>
            <span class="badge badge-active">Mora: ${calc.totalMora.toLocaleString('es-AR')}</span>
            <span class="badge badge-archived">Resina est.: ~${calc.estResin.toLocaleString('es-AR')} (~${Math.ceil(calc.estResin / 180)} días)</span>
          </div>
          <p class="small muted" style="margin:0;">Tocá cualquier material para abrir su ficha completa con descripción y todas las formas de obtención.</p>
        </div>
      </div>

      ${renderPlannerMaterialCards(calc.items)}
    </article>
  `;
}

async function renderPlannerQueue() {
  const wrap = $('planner-queue-section');
  if (!plannerState.queue.length) {
    wrap.innerHTML = '';
    return;
  }

  const combined = new Map();
  let combinedResin = 0;
  let combinedMora = 0;

  for (const qItem of plannerState.queue) {
    const entry = await fetchPlannerCharEntry(qItem.charId);
    if (!entry) continue;
    const calc = computeCharacterPlanMaterials(entry, qItem);
    combinedResin += calc.estResin;
    combinedMora += calc.totalMora;
    for (const it of calc.items) {
      const prev = combined.get(it.id) || { id: it.id, qty: 0, group: it.group };
      prev.qty += it.qty;
      combined.set(it.id, prev);
    }
  }

  wrap.innerHTML = `
    <article class="wiki-article-card">
      <div class="tc-team-top" style="flex-wrap:wrap;">
        <div>
          <h3 style="margin:0;">Mi lista de farmeo (${plannerState.queue.length} personajes)</h3>
          <p class="small muted" style="margin:2px 0 0;">
            Total consolidado · Mora: <strong>${combinedMora.toLocaleString('es-AR')}</strong> · Resina estimada: <strong>~${combinedResin.toLocaleString('es-AR')}</strong> (~${Math.ceil(combinedResin / 180)} días)
          </p>
        </div>
        <button type="button" id="btn-planner-clear-queue" class="btn btn-ghost btn-sm">Vaciar lista</button>
      </div>

      <div class="planner-queue-chips">
        ${plannerState.queue
          .map(
            (q) => `
          <span class="planner-queue-chip">
            ${q.icon ? `<img src="${escapeHtml(q.icon)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
            <span><strong>${escapeHtml(q.charName)}</strong> · ${escapeHtml(q.lvFrom)}→${escapeHtml(q.lvTo)} (${q.aaTo}/${q.eTo}/${q.qTo})</span>
            <button type="button" class="btn-icon" data-planner-remove-uid="${escapeHtml(q.uid)}" aria-label="Quitar">✕</button>
          </span>
        `
          )
          .join('')}
      </div>

      ${renderPlannerMaterialCards(Array.from(combined.values()))}
    </article>
  `;
}

async function ensurePlannerInitialized() {
  if (plannerState.initialized) return;
  plannerState.initialized = true;
  initPlannerSelectOptions();
  loadPlannerQueue();

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { mode: 'lunaris_search', category: 'char' }
  });

  if (error || !data?.ok) {
    const msg = await extractEdgeError(error, data);
    $('planner-calc-output').innerHTML = `<div class="empty-state">Error cargando personajes: ${escapeHtml(msg)}</div>`;
    return;
  }

  if (data.version) lunarisVersion = String(data.version);
  plannerState.chars = (data.items || []).sort((a, b) => a.name.localeCompare(b.name));
  populatePlannerCharSelect('');
  await renderPlannerCalculation();
  await renderPlannerQueue();
}

// Event listeners del módulo Planner
$('planner-char-search').addEventListener('input', (e) => {
  populatePlannerCharSelect(e.target.value);
  renderPlannerCalculation();
});

[
  'planner-char-select',
  'planner-lv-from',
  'planner-lv-to',
  'planner-aa-from',
  'planner-aa-to',
  'planner-e-from',
  'planner-e-to',
  'planner-q-from',
  'planner-q-to'
].forEach((id) => {
  $(id).addEventListener('change', () => renderPlannerCalculation());
});

document.querySelectorAll('[data-planner-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const p = btn.dataset.plannerPreset;
    if (p === '90_999') {
      $('planner-lv-from').value = '1';
      $('planner-lv-to').value = '90';
      $('planner-aa-from').value = '1'; $('planner-aa-to').value = '9';
      $('planner-e-from').value = '1'; $('planner-e-to').value = '9';
      $('planner-q-from').value = '1'; $('planner-q-to').value = '9';
    } else if (p === '90_101010') {
      $('planner-lv-from').value = '1';
      $('planner-lv-to').value = '90';
      $('planner-aa-from').value = '1'; $('planner-aa-to').value = '10';
      $('planner-e-from').value = '1'; $('planner-e-to').value = '10';
      $('planner-q-from').value = '1'; $('planner-q-to').value = '10';
    } else if (p === '80a_199') {
      $('planner-lv-from').value = '1';
      $('planner-lv-to').value = '80+';
      $('planner-aa-from').value = '1'; $('planner-aa-to').value = '1';
      $('planner-e-from').value = '1'; $('planner-e-to').value = '9';
      $('planner-q-from').value = '1'; $('planner-q-to').value = '9';
    } else if (p === '80_90') {
      $('planner-lv-from').value = '80';
      $('planner-lv-to').value = '90';
      $('planner-aa-from').value = '1'; $('planner-aa-to').value = '1';
      $('planner-e-from').value = '1'; $('planner-e-to').value = '1';
      $('planner-q-from').value = '1'; $('planner-q-to').value = '1';
    }
    renderPlannerCalculation();
  });
});

$('btn-planner-add-queue').addEventListener('click', async () => {
  const plan = getCurrentPlannerFormValues();
  if (!plan.charId) return;
  const charMeta = plannerState.chars.find((c) => c.id === plan.charId);
  plannerState.queue.push({
    uid: `${plan.charId}-${Date.now()}`,
    charName: charMeta?.name || 'Personaje',
    icon: charMeta?.card_url || charMeta?.icon_url || '',
    ...plan
  });
  savePlannerQueue();
  await renderPlannerQueue();
  showToast(`${charMeta?.name || 'Personaje'} agregado a tu lista de farmeo.`);
});

$('module-planner').addEventListener('click', async (e) => {
  const matCard = e.target.closest('[data-planner-mat-id]');
  if (matCard) {
    openMaterialDetailModal(matCard.dataset.plannerMatId);
    return;
  }
  const remBtn = e.target.closest('[data-planner-remove-uid]');
  if (remBtn) {
    plannerState.queue = plannerState.queue.filter((q) => q.uid !== remBtn.dataset.plannerRemoveUid);
    savePlannerQueue();
    await renderPlannerQueue();
    return;
  }
  if (e.target.closest('#btn-planner-clear-queue')) {
    plannerState.queue = [];
    savePlannerQueue();
    await renderPlannerQueue();
    showToast('Lista de farmeo vaciada.');
  }
});
