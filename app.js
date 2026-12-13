import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

// ============================================================================
// ESTADO GLOBAL
// ============================================================================
const state = {
  user: null,
  activeModule: 'accounts',
  accounts: [],
  syncStatusMap: new Map(), // account_id -> { has_hoyolab_credentials, credentials_updated_at }
  characters: [],
  accountCharacters: new Map(), // `${account_id}:${character_id}` -> row
  filters: {
    accountStatus: 'all',
    rosterSearch: '',
    rosterElement: 'all',
    rosterAccount: 'all',
    rosterOwned: 'all',
    showTraveler: false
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
  const [accRes, syncRes, charRes, acRes] = await Promise.all([
    supabase.from('accounts').select('*').order('sort_order', { ascending: true }).order('name', { ascending: true }),
    supabase.from('account_sync_status').select('*'),
    supabase.from('characters').select('*').order('name', { ascending: true }),
    supabase.from('account_characters').select('*')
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

  renderAccountsModule();
  renderRosterModule();
}

// ============================================================================
// NAVEGACIÓN ENTRE LOS 2 MÓDULOS
// ============================================================================
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mod = btn.dataset.module;
    state.activeModule = mod;
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
    $('module-accounts').classList.toggle('hidden', mod !== 'accounts');
    $('module-roster').classList.toggle('hidden', mod !== 'roster');
  });
});

// ============================================================================
// MÓDULO 1: CUENTAS, RECURSOS EN MANO Y PITY
// ============================================================================
function renderAccountsModule() {
  const activeAccounts = state.accounts.filter((a) => a.status === 'active');
  const totalWishesActive = activeAccounts.reduce((sum, a) => sum + (a.wishes_available || 0), 0);
  const totalWishesAll = state.accounts.reduce((sum, a) => sum + (a.wishes_available || 0), 0);
  const configuredSync = state.accounts.filter(
    (a) => state.syncStatusMap.get(a.id)?.has_hoyolab_credentials
  ).length;

  $('accounts-summary').innerHTML = `
    <div class="summary-card">
      <div class="summary-label">Cuentas activas</div>
      <div class="summary-value">${activeAccounts.length} / ${state.accounts.length}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Deseos (activas)</div>
      <div class="summary-value">${totalWishesActive}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Deseos (total)</div>
      <div class="summary-value">${totalWishesAll}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">HoYoLAB vinculado</div>
      <div class="summary-value">${configuredSync}</div>
    </div>
  `;

  const filtered = state.accounts.filter(
    (a) => state.filters.accountStatus === 'all' || a.status === state.filters.accountStatus
  );

  if (filtered.length === 0) {
    $('accounts-grid').innerHTML = `
      <div class="empty-state">
        No hay cuentas para mostrar. Tocá <strong>+ Nueva cuenta</strong> para agregar tu primera cuenta.
      </div>
    `;
    return;
  }

  $('accounts-grid').innerHTML = filtered.map((acc) => renderAccountCard(acc)).join('');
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

function renderAccountCard(acc) {
  const syncInfo = state.syncStatusMap.get(acc.id);
  const hasCreds = Boolean(syncInfo?.has_hoyolab_credentials);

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

  const lastSync = acc.last_hoyolab_sync_at
    ? `Sync HoYoLAB: ${new Date(acc.last_hoyolab_sync_at).toLocaleDateString('es-AR')}`
    : 'Sin sync HoYoLAB';

  return `
    <article class="account-card status-${escapeHtml(acc.status)}">
      <div class="account-head">
        <div>
          <h3 class="account-title">${escapeHtml(acc.name)}</h3>
          <div class="account-meta">
            ${acc.uid ? `UID ${escapeHtml(acc.uid)}` : 'Sin UID'} · ${escapeHtml(lastSync)}
          </div>
        </div>
        <span class="badge badge-${escapeHtml(acc.status)}">
          ${escapeHtml(STATUS_LABELS[acc.status] || acc.status)}
        </span>
      </div>

      <div class="resources-box">
        <div>
          <div class="small muted">Deseos en mano</div>
          <div class="wishes-big">${acc.wishes_available ?? 0}</div>
        </div>
        <div class="target-chip">
          <div class="small muted">Próximo objetivo</div>
          <strong>${escapeHtml(acc.next_target || acc.status_note || '—')}</strong>
        </div>
      </div>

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
          ${hasCreds ? 'Cookies HoYoLAB ✓' : 'Configurar HoYoLAB'}
        </button>
        ${
          hasCreds && acc.uid
            ? `<button class="btn btn-primary btn-sm" data-sync-hoyolab="${acc.id}">Sincronizar HoYoLAB</button>`
            : ''
        }
      </div>
    </article>
  `;
}

$('accounts-status-filter').addEventListener('change', (e) => {
  state.filters.accountStatus = e.target.value;
  renderAccountsModule();
});

$('accounts-grid').addEventListener('click', (e) => {
  const editBtn = e.target.closest('[data-edit-account]');
  if (editBtn) return openAccountModal(editBtn.dataset.editAccount);

  const credsBtn = e.target.closest('[data-hoyolab-creds]');
  if (credsBtn) return openHoyolabModal(credsBtn.dataset.hoyolabCreds);

  const syncBtn = e.target.closest('[data-sync-hoyolab]');
  if (syncBtn) return syncAccountWithHoyolab(syncBtn.dataset.syncHoyolab, syncBtn);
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

async function syncAccountWithHoyolab(accountId, btnEl) {
  const originalText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = 'Sincronizando...';

  const { data, error } = await supabase.functions.invoke('hoyolab-sync', {
    body: { account_id: accountId }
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

  showToast(`Sincronizado: ${data.synced_count} personajes actualizados`);
  await loadAllData();
}

// ============================================================================
// MÓDULO 2: ROSTER DE PERSONAJES Y CONSTELACIONES MULTI-CUENTA
// ============================================================================
function renderRosterModule() {
  // Actualizar selector de cuentas
  const selectEl = $('roster-account-filter');
  const prevVal = state.filters.rosterAccount;
  selectEl.innerHTML =
    `<option value="all">Todas las cuentas</option>` +
    state.accounts.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  selectEl.value = state.accounts.some((a) => a.id === prevVal) ? prevVal : 'all';

  // Barra de botones de sincronización manual por cuenta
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
    : `<span class="small muted">Para sincronizar automáticamente desde HoYoLAB, configurá UID y cookies en una cuenta desde el Módulo 1.</span>`;

  const visibleAccounts =
    state.filters.rosterAccount === 'all'
      ? state.accounts
      : state.accounts.filter((a) => a.id === state.filters.rosterAccount);

  const search = state.filters.rosterSearch.trim().toLowerCase();
  const filteredChars = state.characters.filter((ch) => {
    if (!state.filters.showTraveler && ch.is_traveler) return false;
    if (state.filters.rosterElement !== 'all' && ch.element !== state.filters.rosterElement) return false;
    if (search && !ch.name.toLowerCase().includes(search)) return false;

    if (state.filters.rosterOwned !== 'all' && visibleAccounts.length > 0) {
      const cells = visibleAccounts.map((a) => state.accountCharacters.get(`${a.id}:${ch.id}`));
      if (state.filters.rosterOwned === 'owned' && !cells.some((c) => c?.owned)) return false;
      if (state.filters.rosterOwned === 'missing' && !cells.some((c) => !c?.owned)) return false;
      if (state.filters.rosterOwned === 'c6' && !cells.some((c) => c?.owned && c.constellation === 6)) return false;
    }
    return true;
  });

  if (state.accounts.length === 0) {
    $('roster-matrix-wrap').innerHTML = `<div class="empty-state">Creá al menos una cuenta en el Módulo 1 para ver la matriz.</div>`;
    return;
  }

  if (filteredChars.length === 0) {
    $('roster-matrix-wrap').innerHTML = `
      <div class="empty-state">
        No hay personajes para mostrar todavía. Sincronizá una cuenta con HoYoLAB o agregá un personaje manualmente.
      </div>
    `;
    return;
  }

  const headerCols = visibleAccounts.map((a) => `<th>${escapeHtml(a.name)}</th>`).join('');
  const bodyRows = filteredChars
    .map((ch) => {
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
        <tr>
          <td>
            <div class="char-cell">
              ${ch.icon_url ? `<img class="char-avatar" src="${escapeHtml(ch.icon_url)}" alt="" loading="lazy" />` : ''}
              <span>${escapeHtml(ch.name)}</span>
            </div>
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
          <th>Personaje (${filteredChars.length})</th>
          <th>Elemento</th>
          ${headerCols}
        </tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>
  `;
}

// Ciclar constelación manualmente: Sin obtener -> C0 -> C1 -> ... -> C6 -> Sin obtener
$('roster-matrix-wrap').addEventListener('click', async (e) => {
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
  renderRosterModule();
});

$('roster-sync-bar').addEventListener('click', (e) => {
  const syncBtn = e.target.closest('[data-sync-hoyolab]');
  if (syncBtn) syncAccountWithHoyolab(syncBtn.dataset.syncHoyolab, syncBtn);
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

$('roster-show-traveler').addEventListener('change', (e) => {
  state.filters.showTraveler = e.target.checked;
  renderRosterModule();
});

// Agregar personaje manual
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

// Cierre genérico de modales
document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => $(btn.dataset.closeModal).close());
});

// Arrancar
initAuth();
