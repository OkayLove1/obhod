/* ============================================================
   Обход — Telegram Mini App (логика)
   - хранит конфиги в Telegram CloudStorage (+ localStorage)
   - проверяет, через какую страну выходит трафик
   - передаёт выбранный ключ в Hiddify / v2rayNG по deep-link
   ============================================================ */
(() => {
  'use strict';

  /* ── Telegram WebApp ─────────────────────────────────── */
  const tg = (window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
  const platform = String((tg && tg.platform) || '').toLowerCase();
  const isIOS = platform === 'ios' || /iphone|ipad|ipod/i.test(navigator.userAgent);

  // Вне Telegram SDK сообщает версию 6.0; проверяем поддержку методов, чтобы не сыпать предупреждениями.
  function tgSupports(ver) {
    try {
      if (!tg) return false;
      return typeof tg.isVersionAtLeast === 'function' ? tg.isVersionAtLeast(ver) : true;
    } catch (e) { return false; }
  }

  const cloud = (() => {
    try {
      if (tg && tg.CloudStorage && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.9'))) return tg.CloudStorage;
    } catch (e) { /* ignore */ }
    return null;
  })();

  /* ── Утилиты ─────────────────────────────────────────── */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const icon = (name, cls = '') =>
    `<svg class="icon${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  /* ── Локальное хранилище + CloudStorage ──────────────── */
  const LS_IDS = 'obhod_ids';
  const LS_ACTIVE = 'obhod_active';
  const lsCfgKey = (id) => 'obhod_cfg_' + id;

  function lsSet(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* ignore */ } }
  function lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function lsDel(key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } }

  const cloudGet = (key) => new Promise((resolve, reject) => {
    try { cloud.getItem(key, (err, val) => (err ? reject(err) : resolve(val))); }
    catch (e) { reject(e); }
  });
  const cloudSet = (key, val) => new Promise((resolve, reject) => {
    try { cloud.setItem(key, val, (err, ok) => (err ? reject(err) : resolve(ok))); }
    catch (e) { reject(e); }
  });
  const cloudDel = (key) => new Promise((resolve, reject) => {
    try { cloud.removeItem(key, (err, ok) => (err ? reject(err) : resolve(ok))); }
    catch (e) { reject(e); }
  });

  function withTimeout(promise, ms, fallback) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; resolve(fallback); } }, ms);
      promise.then(
        (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
        () => { if (!done) { done = true; clearTimeout(timer); resolve(fallback); } }
      );
    });
  }

  /* ── База серверов: настройки ────────────────────────── */
  // Откуда брать обновляемую базу. Приложение пробует адреса по порядку.
  // По умолчанию — servers.json рядом с index.html; если сайт и база на разных
  // хостингах, добавьте сюда полный URL (например, raw-ссылку GitHub).
  const SERVERS_DB_URLS = ['./servers.json'];
  const SERVERS_CACHE_KEY = 'obhod_servers_cache_v1';
  const SERVERS_CACHE_TTL = 30 * 60 * 1000; // перезапрашивать базу не чаще, чем раз в 30 минут
  const SERVERS_LIMIT = 60;                 // максимум серверов из базы в памяти

  /* ── Состояние ───────────────────────────────────────── */
  const state = {
    configs: [],      // [{ id, name, value, kind, createdAt }]
    activeId: null,
    check: { status: 'idle' },
    db: {
      status: 'idle', // idle | loading | ready | error
      data: null,     // нормализованная база { updatedAt, updatedRaw, checker, counts, servers }
      error: null,
      stale: false,   // сеть недоступна, показана сохранённая копия
      fetchedAt: 0,   // когда база последний раз успешно загружена/подтверждена
      filter: 'all',
      busy: false
    }
  };

  const activeConfig = () => state.configs.find((c) => c.id === state.activeId) || null;

  async function storePutConfig(cfg) {
    const raw = JSON.stringify(cfg);
    lsSet(lsCfgKey(cfg.id), raw);
    if (cloud) { try { await withTimeout(cloudSet(lsCfgKey(cfg.id), raw), 2500, null); } catch (e) { /* ignore */ } }
  }

  async function storeDeleteConfig(id) {
    lsDel(lsCfgKey(id));
    if (cloud) { try { await withTimeout(cloudDel(lsCfgKey(id)), 2500, null); } catch (e) { /* ignore */ } }
  }

  async function storeSaveMeta() {
    const ids = JSON.stringify(state.configs.map((c) => c.id));
    const active = state.activeId || '';
    lsSet(LS_IDS, ids);
    lsSet(LS_ACTIVE, active);
    if (cloud) {
      try {
        await withTimeout(Promise.all([
          cloudSet(LS_IDS, ids),
          cloudSet(LS_ACTIVE, active)
        ]), 2500, null);
      } catch (e) { /* ignore */ }
    }
  }

  async function loadState() {
    let ids = null;
    if (cloud) {
      const raw = await withTimeout(cloudGet(LS_IDS), 1800, null);
      if (raw) { try { ids = JSON.parse(raw); } catch (e) { /* ignore */ } }
    }
    if (!Array.isArray(ids)) {
      const raw = lsGet(LS_IDS);
      if (raw) { try { ids = JSON.parse(raw); } catch (e) { /* ignore */ } }
    }
    ids = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];

    const configs = [];
    for (const id of ids) {
      let cfg = null;
      if (cloud) {
        const raw = await withTimeout(cloudGet(lsCfgKey(id)), 1500, null);
        if (raw) { try { cfg = JSON.parse(raw); } catch (e) { /* ignore */ } }
      }
      if (!cfg) {
        const raw = lsGet(lsCfgKey(id));
        if (raw) { try { cfg = JSON.parse(raw); } catch (e) { /* ignore */ } }
      }
      if (cfg && typeof cfg.value === 'string' && cfg.value) {
        cfg.id = id;
        if (!cfg.kind) cfg.kind = detectKind(cfg.value) || 'config';
        if (!cfg.name) cfg.name = autoName(cfg.value, cfg.kind, configs.length);
        configs.push(cfg);
      }
    }
    state.configs = configs;

    let active = null;
    if (cloud) active = await withTimeout(cloudGet(LS_ACTIVE), 1500, null);
    if (!active) active = lsGet(LS_ACTIVE);
    state.activeId = configs.some((c) => c.id === active) ? active : (configs[0] ? configs[0].id : null);
  }

  /* ── Разбор конфигов ─────────────────────────────────── */
  const ALLOWED_SCHEMES = ['http', 'https', 'vless', 'vmess', 'trojan', 'ss', 'ssd', 'socks', 'socks5', 'wg', 'wireguard', 'hysteria', 'hysteria2', 'hy2', 'tuic', 'anytls'];

  const KIND_LABELS = {
    sub: 'Подписка', vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan',
    ss: 'Shadowsocks', ssd: 'Shadowsocks', hysteria: 'Hysteria', hysteria2: 'Hysteria2',
    tuic: 'TUIC', anytls: 'AnyTLS', wireguard: 'WireGuard', socks: 'SOCKS', socks5: 'SOCKS5'
  };

  function detectKind(value) {
    const m = String(value).match(/^([a-z0-9+.-]+):\/\//i);
    if (!m) return null;
    const scheme = m[1].toLowerCase();
    if (!ALLOWED_SCHEMES.includes(scheme)) return null;
    if (scheme === 'http' || scheme === 'https') return 'sub';
    if (scheme === 'hy2') return 'hysteria2';
    if (scheme === 'wg') return 'wireguard';
    return scheme;
  }

  const kindLabel = (kind) => KIND_LABELS[kind] || String(kind || 'Ключ').toUpperCase();

  const isSubscription = (value) => /^https?:\/\//i.test(String(value).trim());

  function autoName(value, kind, index) {
    let name = '';
    const hash = value.indexOf('#');
    if (hash !== -1) {
      const frag = value.slice(hash + 1);
      try { name = decodeURIComponent(frag); } catch (e) { name = frag; }
    }
    if (!name && kind === 'sub') {
      try { name = new URL(value).hostname.replace(/^www\./i, ''); } catch (e) { /* ignore */ }
    }
    if (!name) {
      const m = value.match(/^[a-z0-9+.-]+:\/\/(?:[^@/?#]*@)?\[?([^\]/:?#]+)\]?/i);
      if (m) name = m[1];
    }
    name = name.replace(/\s+/g, ' ').trim();
    if (!name) name = 'Конфиг ' + (index + 1);
    if (name.length > 40) name = name.slice(0, 39) + '…';
    return name;
  }

  function maskValue(value) {
    const v = String(value);
    if (v.length <= 46) return v;
    return v.slice(0, 30) + '…' + v.slice(-10);
  }

  /* ── Буфер обмена ────────────────────────────────────── */
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fallback ниже */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ── Тост и вибро ────────────────────────────────────── */
  let toastTimer = null;
  function toast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function haptic(type) {
    try {
      if (!tg || !tg.HapticFeedback || !tgSupports('6.1')) return;
      if (type === 'select') tg.HapticFeedback.selectionChanged();
      else tg.HapticFeedback.impactOccurred(type === 'medium' || type === 'heavy' ? type : 'light');
    } catch (e) { /* ignore */ }
  }

  /* ── Вкладки ─────────────────────────────────────────── */
  const TABS = ['home', 'servers', 'configs', 'help'];
  let currentTab = 'home';

  function setTab(tab) {
    if (!TABS.includes(tab)) tab = 'home';
    currentTab = tab;
    $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + tab));
    $$('.tab').forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (tg && tg.BackButton && tgSupports('6.1')) {
      try { tab === 'home' ? tg.BackButton.hide() : tg.BackButton.show(); } catch (e) { /* ignore */ }
    }
    if (tab !== 'home') haptic('select');
    try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
    // Открыли «Серверы» — подтягиваем свежую базу, если она устарела или ещё не загружена
    if (tab === 'servers' && dbNeedsRefresh()) loadServersDB(false);
  }

  /* ── Проверка сети / IP ──────────────────────────────── */
  async function fetchJson(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store', credentials: 'omit' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function firstSuccess(attempts) {
    return new Promise((resolve, reject) => {
      let pending = attempts.length;
      let settled = false;
      if (!pending) { reject(new Error('no attempts')); return; }
      attempts.forEach((run) => {
        Promise.resolve().then(run).then((value) => {
          if (!settled) { settled = true; resolve(value); }
        }).catch((err) => {
          pending -= 1;
          if (pending === 0 && !settled) reject(err);
        });
      });
    });
  }

  async function probeNetwork() {
    // Все geo-сервисы опрашиваются параллельно: побеждает первый успешный ответ.
    const geoAttempts = [
      async () => {
        const d = await fetchJson('https://get.geojs.io/v1/ip/geo.json', 6000);
        if (!d || !d.ip) throw new Error('bad geojs response');
        return {
          ip: d.ip,
          code: d.country_code ? String(d.country_code).toUpperCase() : null,
          country: d.country || null,
          isp: d.organization_name || d.organization || null
        };
      },
      async () => {
        const d = await fetchJson('https://ipinfo.io/json', 6000);
        if (!d || !d.ip) throw new Error('bad ipinfo response');
        return {
          ip: d.ip,
          code: d.country ? String(d.country).toUpperCase() : null,
          country: d.country ? String(d.country).toUpperCase() : null,
          isp: d.org || null
        };
      },
      async () => {
        const d = await fetchJson('https://ipwho.is/', 6000);
        if (!d || !d.success || !d.ip) throw new Error('bad ipwho response');
        return {
          ip: d.ip,
          code: d.country_code ? String(d.country_code).toUpperCase() : null,
          country: d.country || null,
          isp: (d.connection && (d.connection.isp || d.connection.org)) || null
        };
      },
      async () => {
        const d = await fetchJson('https://ipapi.co/json/', 6000);
        if (!d || !d.ip) throw new Error('bad ipapi response');
        return {
          ip: d.ip,
          code: d.country_code ? String(d.country_code).toUpperCase() : null,
          country: d.country_name || null,
          isp: d.org || null
        };
      }
    ];

    try {
      return await firstSuccess(geoAttempts);
    } catch (e) { /* пробуем запасной вариант только с IP */ }

    const d = await fetchJson('https://api.ipify.org?format=json', 5000);
    if (!d || !d.ip) throw new Error('bad ipify response');
    return { ip: d.ip, code: null, country: null, isp: null };
  }

  function flagEmoji(code) {
    if (!code || code.length !== 2) return '';
    try {
      return String.fromCodePoint(...[...code.toUpperCase()].map((ch) => 0x1F1E6 + ch.charCodeAt(0) - 65));
    } catch (e) { return ''; }
  }

  function renderCheck(chk) {
    const card = $('#statusCard');
    const title = $('#statusTitle');
    const sub = $('#statusSub');
    const meta = $('#statusMeta');
    const checkBtn = $('#checkBtn');
    if (!card || !title || !sub || !meta || !checkBtn) return;

    const status = chk.status || 'checking';
    card.dataset.status = status;

    if (status === 'checking' || status === 'idle') {
      title.textContent = 'Проверяем соединение…';
      sub.textContent = 'Смотрим, через какую страну вы выходите в сеть';
      meta.hidden = true;
      checkBtn.disabled = true;
      checkBtn.innerHTML = icon('refresh', 'spin') + '<span>Проверяем…</span>';
      return;
    }

    checkBtn.disabled = false;
    checkBtn.innerHTML = icon('refresh') + '<span>Проверить снова</span>';

    if (status === 'offline') {
      title.textContent = 'Не удалось проверить';
      sub.textContent = 'Сервисы проверки не ответили. Проверьте интернет или нажмите «Проверить снова».';
      meta.hidden = true;
      return;
    }

    if (status === 'vpn') {
      title.textContent = 'VPN работает';
      sub.textContent = `Выход в интернет через ${chk.country || chk.code}. Блокировки не должны мешать.`;
    } else if (status === 'direct') {
      title.textContent = 'VPN не активен';
      sub.textContent = 'Ваш IP определяется в России. Включите VPN в Hiddify и нажмите «Проверить снова».';
    } else {
      title.textContent = 'Страна не определена';
      sub.textContent = 'IP получен, но сервис проверки не сообщил страну. Проверьте вручную на 2ip.ru.';
    }

    $('#metaIp').textContent = chk.ip || '—';
    $('#metaCountry').textContent = chk.code ? `${flagEmoji(chk.code)} ${chk.country || chk.code}`.trim() : '—';
    const ispRow = $('#metaIspRow');
    if (chk.isp) {
      $('#metaIsp').textContent = chk.isp;
      if (ispRow) ispRow.hidden = false;
    } else if (ispRow) {
      ispRow.hidden = true;
    }
    meta.hidden = false;
  }

  let checking = false;
  let lastCheckAt = 0;

  async function checkConnection() {
    if (checking) return;
    checking = true;
    lastCheckAt = Date.now();
    renderCheck({ status: 'checking' });

    let result;
    try {
      const info = await probeNetwork();
      if (info.code) {
        result = { ...info, status: info.code === 'RU' ? 'direct' : 'vpn' };
      } else {
        result = { ...info, status: 'unknown' };
      }
    } catch (e) {
      result = { status: 'offline', ip: null, code: null, country: null, isp: null };
    }

    checking = false;
    state.check = { ...result, at: Date.now() };
    renderCheck(state.check);
    if (result.status === 'vpn') haptic('light');
  }

  /* ══════════════════════════════════════════════════════
     БАЗА СЕРВЕРОВ (servers.json): загрузка, кэш, рендер
     ══════════════════════════════════════════════════════ */

  const COUNTRY_RU = {
    US: 'США', DE: 'Германия', NL: 'Нидерланды', GB: 'Великобритания', FR: 'Франция',
    CA: 'Канада', SG: 'Сингапур', HK: 'Гонконг', JP: 'Япония', FI: 'Финляндия',
    SE: 'Швеция', PL: 'Польша', TR: 'Турция', KZ: 'Казахстан', CH: 'Швейцария',
    AT: 'Австрия', CZ: 'Чехия', RO: 'Румыния', EE: 'Эстония', LV: 'Латвия',
    LT: 'Литва', UA: 'Украина', AE: 'ОАЭ', IN: 'Индия', AU: 'Австралия',
    BR: 'Бразилия', KR: 'Южная Корея', IT: 'Италия', ES: 'Испания', MD: 'Молдова',
    AM: 'Армения', GE: 'Грузия', RS: 'Сербия', BG: 'Болгария', HU: 'Венгрия',
    IE: 'Ирландия', NO: 'Норвегия', DK: 'Дания', BE: 'Бельгия', PT: 'Португалия',
    MX: 'Мексика', AR: 'Аргентина', ZA: 'ЮАР', IL: 'Израиль', CY: 'Кипр',
    LU: 'Люксембург', IS: 'Исландия', NZ: 'Новая Зеландия', TH: 'Таиланд',
    VN: 'Вьетнам', ID: 'Индонезия', MY: 'Малайзия', PH: 'Филиппины', TW: 'Тайвань', CN: 'Китай'
  };

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  const serversWord = (n) => `${n} ${plural(n, 'сервер', 'сервера', 'серверов')}`;
  const pad2 = (n) => (n < 10 ? '0' : '') + n;

  function formatWhen(ts) {
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '';
    const now = new Date();
    const diff = now.getTime() - ts;
    if (diff >= 0 && diff < 60 * 1000) return 'только что';
    if (diff >= 0 && diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} мин назад`;
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return `сегодня, ${hm}`;
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate()) return `вчера, ${hm}`;
    const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    const year = d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`;
    return `${d.getDate()} ${months[d.getMonth()]}${year}, ${hm}`;
  }

  function countryName(srv) {
    const code = srv.country_code;
    if (code && COUNTRY_RU[code]) return COUNTRY_RU[code];
    if (srv.country) return srv.country;
    if (code) return code;
    return 'Страна не определена';
  }

  function serverMetaText(srv) {
    const parts = [countryName(srv)];
    if (srv.city) parts.push(srv.city);
    parts.push(kindLabel(srv.protocol));
    if (srv.transport && srv.transport !== 'tcp') parts.push(String(srv.transport).toUpperCase());
    return parts.join(' · ');
  }

  const pingClass = (ms) => (ms == null ? 'na' : ms < 700 ? 'good' : ms < 2000 ? 'mid' : 'slow');
  const pingLabel = (ms) => (ms == null ? '—' : `${ms} мс`);
  const isInMine = (srv) => state.configs.some((c) => c.value === srv.config);

  /* ── Нормализация и кэш ──────────────────────────────── */
  function normalizeServersDb(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.servers)) throw new Error('bad database');

    const seenIds = new Set();
    const servers = [];
    for (let i = 0; i < raw.servers.length && servers.length < SERVERS_LIMIT; i++) {
      const s = raw.servers[i];
      if (!s || typeof s !== 'object') continue;
      const config = typeof s.config === 'string' ? s.config.trim() : '';
      if (!config || !detectKind(config)) continue;

      let id = typeof s.id === 'string' && s.id ? s.id : 's' + i;
      if (seenIds.has(id)) id = id + '-' + i;
      seenIds.add(id);

      const rankNum = Number(s.rank);
      const pingNum = Number(s.ping_ms);
      const code = typeof s.country_code === 'string' && /^[a-z]{2}$/i.test(s.country_code)
        ? s.country_code.toUpperCase() : null;
      const transport = typeof s.transport === 'string' && s.transport ? s.transport.toLowerCase() : 'tcp';
      const name = String(s.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

      servers.push({
        id,
        rank: Number.isFinite(rankNum) && rankNum > 0 ? rankNum : servers.length + 1,
        name: name || `${kindLabel(s.protocol || detectKind(config))} сервер`,
        protocol: String(s.protocol || detectKind(config) || '').toLowerCase(),
        transport,
        country_code: code,
        country: s.country ? String(s.country) : null,
        city: s.city ? String(s.city) : null,
        isp: s.isp ? String(s.isp) : null,
        exit_ip: s.exit_ip ? String(s.exit_ip) : null,
        ping_ms: Number.isFinite(pingNum) && pingNum > 0 ? Math.round(pingNum) : null,
        source: s.source ? String(s.source) : '',
        config
      });
    }
    servers.sort((a, b) => (a.rank - b.rank) || ((a.ping_ms || 1e9) - (b.ping_ms || 1e9)));

    let updatedAt = 0;
    if (typeof raw.updated_at === 'string') updatedAt = Date.parse(raw.updated_at) || 0;
    else if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) updatedAt = raw.updatedAt;
    const updatedRaw = typeof raw.updated_at === 'string'
      ? raw.updated_at : (typeof raw.updatedRaw === 'string' ? raw.updatedRaw : '');

    let counts = null;
    if (raw.counts && typeof raw.counts === 'object') {
      counts = {};
      for (const k of ['sources', 'found', 'candidates', 'tcp_ok', 'checked', 'working', 'in_database']) {
        const n = Number(raw.counts[k]);
        if (Number.isFinite(n)) counts[k] = n;
      }
    }

    return {
      updatedAt,
      updatedRaw,
      checker: raw.checker ? String(raw.checker) : '',
      counts,
      sourcesCount: Array.isArray(raw.sources) ? raw.sources.length : 0,
      servers
    };
  }

  function restoreServersCache() {
    const raw = lsGet(SERVERS_CACHE_KEY);
    if (!raw) return;
    try {
      const cached = JSON.parse(raw);
      const db = normalizeServersDb(cached && cached.data ? cached.data : cached);
      if (!db.servers.length) return;
      state.db.data = db;
      state.db.status = 'ready';
      state.db.fetchedAt = Number(cached && cached.savedAt) || Date.now();
    } catch (e) { /* битый кэш — просто игнорируем */ }
  }

  function saveServersCache() {
    const db = state.db.data;
    if (!db) return;
    try {
      localStorage.setItem(SERVERS_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data: db }));
    } catch (e) { /* переполнение или приватный режим — не страшно */ }
  }

  async function fetchServersDb(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const sep = url.includes('?') ? '&' : '?';
      const res = await fetch(`${url}${sep}_=${Date.now()}`, {
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'omit',
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const raw = await res.json();
      return normalizeServersDb(raw);
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('timeout');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  const dbFingerprint = (db) => db.servers.map((s) => `${s.id}:${s.ping_ms}`).join(',');

  function dbNeedsRefresh() {
    const st = state.db;
    if (st.busy) return false;
    if (!st.data) return true;
    return Date.now() - st.fetchedAt > SERVERS_CACHE_TTL;
  }

  let dbLoading = null;

  function loadServersDB(force) {
    if (dbLoading) return dbLoading;
    const st = state.db;
    st.busy = true;
    if (!st.data) st.status = 'loading';
    renderDb();
    renderHomeBest();

    dbLoading = (async () => {
      let fresh = null;
      let lastErr = null;
      for (const url of SERVERS_DB_URLS) {
        try {
          fresh = await fetchServersDb(url, 9000);
          if (fresh) break;
        } catch (e) {
          lastErr = e;
        }
      }
      const prev = st.data;
      st.busy = false;
      dbLoading = null;

      if (fresh) {
        const changed = !prev || dbFingerprint(prev) !== dbFingerprint(fresh);
        st.data = fresh;
        st.status = 'ready';
        st.error = null;
        st.stale = false;
        st.fetchedAt = Date.now();
        saveServersCache();
        renderDb();
        renderHomeBest();
        if (force) {
          toast(fresh.servers.length
            ? (changed ? `База обновлена: ${serversWord(fresh.servers.length)}` : 'База уже актуальна')
            : 'В базе пока нет рабочих серверов');
          haptic('light');
        }
      } else {
        st.error = lastErr && lastErr.message ? lastErr.message : 'network';
        if (st.data && st.data.servers.length) {
          st.status = 'ready';
          st.stale = true;
          if (force) toast('Не удалось обновить — показана сохранённая копия');
        } else {
          st.status = 'error';
        }
        renderDb();
        renderHomeBest();
      }
    })();
    return dbLoading;
  }

  const findServer = (id) => {
    const db = state.db.data;
    return db ? (db.servers.find((s) => s.id === id) || null) : null;
  };

  /* ── Рендер базы серверов ────────────────────────────── */
  const serverSkeletonHtml = () => `
    <div class="server-item srv-skeleton" aria-hidden="true">
      <div class="srv-head">
        <span class="srv-skel skel-flag"></span>
        <div class="srv-main">
          <div class="srv-skel skel-line w70"></div>
          <div class="srv-skel skel-line w45"></div>
        </div>
        <span class="srv-skel skel-ping"></span>
      </div>
      <div class="srv-skel skel-btn"></div>
      <div class="srv-skel skel-btn"></div>
    </div>`;

  function serverActionsHtml(srv, mine) {
    const id = esc(srv.id);
    return `
      <div class="srv-actions">
        <button class="btn btn-primary btn-sm srv-connect" type="button" data-srv-action="connect" data-id="${id}">
          ${icon('shield-check')}Подключить в Hiddify
        </button>
        <div class="srv-row">
          <button class="icon-btn srv-copy" type="button" data-srv-action="copy" data-id="${id}" aria-label="Скопировать ключ сервера" title="Скопировать ключ">
            ${icon('copy')}
          </button>
          <button class="btn btn-soft btn-sm" type="button" data-srv-action="mine" data-id="${id}"${mine ? ' disabled' : ''}>
            ${icon(mine ? 'check' : 'plus')}${mine ? 'В моих' : 'В мои'}
          </button>
          ${isIOS ? '' : `<button class="btn btn-soft btn-sm" type="button" data-srv-action="v2ray" data-id="${id}">
            ${icon('external')}v2rayNG
          </button>`}
        </div>
      </div>`;
  }

  function serverCardHtml(srv) {
    const mine = isInMine(srv);
    const flag = srv.country_code ? flagEmoji(srv.country_code) : '';
    const tip = [srv.source, srv.exit_ip ? 'выход ' + srv.exit_ip : ''].filter(Boolean).join(' · ');
    return `
      <article class="server-item" data-srv-id="${esc(srv.id)}"${tip ? ` title="${esc(tip)}"` : ''}>
        <div class="srv-head">
          <span class="srv-flag${srv.country_code ? '' : ' unknown'}" aria-hidden="true">${flag ? esc(flag) : icon('globe')}</span>
          <div class="srv-main">
            <div class="srv-name">${esc(srv.name)}</div>
            <div class="srv-meta">${esc(serverMetaText(srv))}</div>
          </div>
          <span class="ping-badge ${pingClass(srv.ping_ms)}" title="Скорость отклика через туннель">${esc(pingLabel(srv.ping_ms))}</span>
        </div>
        ${serverActionsHtml(srv, mine)}
      </article>`;
  }

  function filterChipHtml(filter, label, n, current) {
    const on = current === filter;
    return `<button class="filter-chip${on ? ' active' : ''}" type="button" data-filter="${esc(filter)}" aria-pressed="${on ? 'true' : 'false'}">${esc(label)}<span class="filter-n">${n}</span></button>`;
  }

  function renderHomeBest() {
    const card = $('#homeBestCard');
    if (!card) return;
    const st = state.db;
    const db = st.data;

    if (!db || !db.servers.length) {
      card.classList.add('is-empty');
      if (!db && st.status === 'error') {
        card.innerHTML = `
          <div class="empty-icon">${icon('database')}</div>
          <div class="cfg-info">
            <div class="cfg-name">База не загрузилась</div>
            <div class="cfg-value">Проверьте интернет и попробуйте ещё раз.</div>
          </div>
          <button class="icon-btn" type="button" data-action="refresh-db" aria-label="Повторить загрузку базы" title="Повторить">${icon('refresh')}</button>`;
      } else if (db) {
        card.innerHTML = `
          <div class="empty-icon">${icon('server')}</div>
          <div class="cfg-info">
            <div class="cfg-name">Пока нет рабочих серверов</div>
            <div class="cfg-value">Проверка не нашла доступных серверов. Попробуйте обновить базу позже.</div>
          </div>`;
      } else {
        card.innerHTML = `
          <div class="srv-head">
            <span class="srv-skel skel-flag"></span>
            <div class="srv-main">
              <div class="srv-skel skel-line w70"></div>
              <div class="srv-skel skel-line w45"></div>
            </div>
            <span class="srv-skel skel-ping"></span>
          </div>
          <div class="srv-skel skel-btn"></div>
          <div class="srv-skel skel-btn"></div>`;
      }
      return;
    }

    const srv = db.servers[0];
    const mine = isInMine(srv);
    const flag = srv.country_code ? flagEmoji(srv.country_code) : '';
    const when = db.updatedAt ? formatWhen(db.updatedAt) : '';
    card.classList.remove('is-empty');
    card.innerHTML = `
      <div class="srv-head">
        <span class="srv-flag${srv.country_code ? '' : ' unknown'}" aria-hidden="true">${flag ? esc(flag) : icon('globe')}</span>
        <div class="srv-main">
          <div class="srv-name">${esc(srv.name)}</div>
          <div class="srv-meta">${esc(serverMetaText(srv))}</div>
        </div>
        <span class="ping-badge ${pingClass(srv.ping_ms)}" title="Скорость отклика через туннель">${esc(pingLabel(srv.ping_ms))}</span>
      </div>
      ${serverActionsHtml(srv, mine)}
      <div class="best-foot">${db.checker ? `Проверено ${esc(db.checker)}` : 'Проверено через туннель'}${when ? ' · обновлено ' + esc(when) : ''}${st.stale ? ' · сохранённая копия' : ''}</div>`;
  }

  function renderDb() {
    const st = state.db;
    const db = st.data;
    const card = $('#dbCard');
    const meta = $('#dbMeta');
    const filters = $('#serverFilters');
    const list = $('#serverList');
    const refreshBtn = $('#dbRefreshBtn');
    if (!card || !meta || !list) return;

    let stateName = 'loading';
    if (st.busy) stateName = db ? 'refreshing' : 'loading';
    else if (db) stateName = db.servers.length ? 'ready' : 'empty';
    else if (st.status === 'error') stateName = 'error';
    card.dataset.state = stateName;
    if (refreshBtn) {
      refreshBtn.disabled = !!st.busy;
      refreshBtn.setAttribute('aria-busy', st.busy ? 'true' : 'false');
    }

    if (!db) {
      meta.textContent = st.status === 'error' ? 'Не удалось загрузить базу' : 'Загружаем базу серверов…';
      meta.removeAttribute('title');
    } else if (st.busy) {
      meta.textContent = `${serversWord(db.servers.length)} · обновляем…`;
    } else {
      const parts = [serversWord(db.servers.length)];
      const when = db.updatedAt ? formatWhen(db.updatedAt) : '';
      if (when) parts.push('обновлено ' + when);
      if (st.stale) parts.push('сохранённая копия');
      meta.textContent = parts.join(' · ');

      const tip = [];
      if (db.checker) tip.push('Проверка: ' + db.checker);
      if (db.counts && db.counts.checked != null && db.counts.working != null) {
        tip.push(`рабочих ${db.counts.working} из ${db.counts.checked} проверенных`);
      }
      const srcCount = db.counts && db.counts.sources != null ? db.counts.sources : db.sourcesCount;
      if (srcCount) tip.push('источников ' + srcCount);
      if (db.updatedRaw) tip.push('обновлено ' + db.updatedRaw);
      if (tip.length) meta.title = tip.join(' · '); else meta.removeAttribute('title');
    }

    const servers = db ? db.servers : [];
    const protoCounts = {};
    for (const s of servers) {
      const p = s.protocol || 'other';
      protoCounts[p] = (protoCounts[p] || 0) + 1;
    }
    const protos = Object.keys(protoCounts).sort((a, b) => (protoCounts[b] - protoCounts[a]) || a.localeCompare(b));
    if (st.filter !== 'all' && !protoCounts[st.filter]) st.filter = 'all';
    if (filters) {
      if (servers.length && protos.length > 1) {
        filters.hidden = false;
        filters.innerHTML = [
          filterChipHtml('all', 'Все', servers.length, st.filter),
          ...protos.map((p) => filterChipHtml(p, kindLabel(p), protoCounts[p], st.filter))
        ].join('');
      } else {
        filters.hidden = true;
        filters.innerHTML = '';
      }
    }

    if (!db) {
      if (st.status === 'error') {
        list.innerHTML = `
          <div class="srv-empty">
            <div class="empty-icon">${icon('wifi-off')}</div>
            <div class="srv-empty-title">База серверов недоступна</div>
            <div class="srv-empty-text">Не получилось загрузить <code>servers.json</code>. Проверьте интернет и попробуйте ещё раз.</div>
            <button class="btn btn-soft" type="button" data-action="refresh-db">${icon('refresh')}Повторить</button>
          </div>`;
      } else {
        list.innerHTML = serverSkeletonHtml().repeat(4);
      }
      return;
    }

    if (!servers.length) {
      list.innerHTML = `
        <div class="srv-empty">
          <div class="empty-icon">${icon('server')}</div>
          <div class="srv-empty-title">Пока нет рабочих серверов</div>
          <div class="srv-empty-text">Проверка не нашла доступных серверов. Загляните чуть позже или обновите базу.</div>
          <button class="btn btn-soft" type="button" data-action="refresh-db">${icon('refresh')}Обновить базу</button>
        </div>`;
      return;
    }

    const shown = st.filter === 'all' ? servers : servers.filter((s) => s.protocol === st.filter);
    list.innerHTML = shown.map(serverCardHtml).join('');
  }

  /* ── Действия с серверами из базы ────────────────────── */
  function refreshDb(manual) {
    if (state.db.busy) {
      if (manual) toast('База уже обновляется…');
      return;
    }
    if (manual) haptic('medium');
    loadServersDB(true);
  }

  function updateDbFilter(filter) {
    const st = state.db;
    if (!filter || st.filter === filter) return;
    st.filter = filter;
    renderDb();
    haptic('select');
  }

  function connectServer(srv, client) {
    if (!srv) return;
    attemptConnect(client, srv.config, srv.name || '');
  }

  async function addServerToMine(srv) {
    if (!srv) return;
    const existing = state.configs.find((c) => c.value === srv.config);
    if (existing) {
      state.activeId = existing.id;
      await storeSaveMeta();
      renderAll();
      toast('Сервер уже в «Моих» — выбран активным');
      haptic('light');
      return;
    }
    if (state.configs.length >= 20) {
      toast('Лимит 20 конфигов. Удалите лишние во вкладке «Конфиги».');
      return;
    }
    const kind = detectKind(srv.config) || srv.protocol || 'config';
    const cfg = {
      id: uid(),
      name: (srv.name || '').slice(0, 40) || autoName(srv.config, kind, state.configs.length),
      value: srv.config,
      kind,
      createdAt: Date.now()
    };
    state.configs.push(cfg);
    state.activeId = cfg.id;
    await storePutConfig(cfg);
    await storeSaveMeta();
    renderAll();
    toast('Сервер сохранён в «Мои» и выбран активным');
    haptic('light');
  }

  /* ── Рендер главной ──────────────────────────────────── */
  function renderHome() {
    const card = $('#homeConfigCard');
    const actions = $('#homeActions');
    if (!card || !actions) return;

    const cfg = activeConfig();

    if (!cfg) {
      card.classList.add('is-empty');
      card.innerHTML = `
        <div class="empty-icon">${icon('key')}</div>
        <div class="cfg-info">
          <div class="cfg-name">Конфиг не добавлен</div>
          <div class="cfg-value">Вставьте ссылку-подписку или ключ VLESS — я сохраню и помогу подключить.</div>
        </div>`;
      actions.innerHTML = `
        <button class="btn btn-primary btn-lg" type="button" data-action="goto-configs">
          ${icon('plus')}Добавить конфиг
        </button>`;
      return;
    }

    card.classList.remove('is-empty');
    card.innerHTML = `
      <div class="cfg-badge">${icon('key')}</div>
      <div class="cfg-info">
        <div class="cfg-top">
          <span class="cfg-name">${esc(cfg.name)}</span>
          <span class="chip">${esc(kindLabel(cfg.kind))}</span>
        </div>
        <div class="cfg-value">${esc(maskValue(cfg.value))}</div>
      </div>
      <span class="dot-on" title="Активный конфиг" aria-hidden="true"></span>`;

    actions.innerHTML = `
      <button class="btn btn-primary btn-lg" type="button" data-connect="hiddify">
        ${icon('shield-check')}Подключить в Hiddify
      </button>
      <div class="actions-row">
        ${isIOS ? '' : `<button class="btn btn-soft" type="button" data-connect="v2rayng">${icon('external')}v2rayNG</button>`}
        <button class="btn btn-soft" type="button" data-action="copy-active">${icon('copy')}Скопировать</button>
      </div>`;
  }

  /* ── Рендер списка конфигов ──────────────────────────── */
  function renderConfigs() {
    const list = $('#configList');
    const counter = $('#configCount');
    if (!list) return;
    if (counter) counter.textContent = String(state.configs.length);

    if (!state.configs.length) {
      list.innerHTML = `
        <div class="empty-list">
          ${icon('key')}
          <span>Пока нет конфигов. Добавьте первый — он появится здесь.</span>
        </div>`;
      return;
    }

    list.innerHTML = state.configs.map((c) => {
      const active = c.id === state.activeId;
      return `
        <div class="config-item${active ? ' active' : ''}" data-id="${esc(c.id)}" role="button" tabindex="0" aria-pressed="${active ? 'true' : 'false'}">
          <span class="radio" aria-hidden="true"></span>
          <div class="cfg-info">
            <div class="cfg-top">
              <span class="cfg-name">${esc(c.name)}</span>
              <span class="chip">${esc(kindLabel(c.kind))}</span>
            </div>
            <div class="cfg-value">${esc(maskValue(c.value))}</div>
          </div>
          <div class="item-actions">
            <button class="icon-btn" type="button" data-item-action="copy" aria-label="Скопировать конфиг" title="Скопировать">${icon('copy')}</button>
            <button class="icon-btn danger" type="button" data-item-action="delete" aria-label="Удалить конфиг" title="Удалить">${icon('trash')}</button>
          </div>
        </div>`;
    }).join('');
  }

  function renderAll() {
    renderHome();
    renderHomeBest();
    renderConfigs();
    renderDb();
  }

  /* ── Действия с конфигами ────────────────────────────── */
  function showFormError(msg) {
    const el = $('#formError');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
  }

  function hideFormError() {
    const el = $('#formError');
    if (el) el.hidden = true;
  }

  async function addConfigFromForm(event) {
    event.preventDefault();
    const input = $('#configInput');
    const nameInput = $('#configName');
    if (!input) return;

    const value = input.value.trim();
    if (!value) {
      showFormError('Вставьте ссылку-подписку или ключ конфига.');
      input.focus();
      return;
    }
    const kind = detectKind(value);
    if (!kind) {
      showFormError('Не похоже на ссылку. Нужен формат https://… (подписка), vless://…, trojan://…, ss://… или vmess://…');
      return;
    }
    if (/\s/.test(value)) {
      showFormError('В ссылке не должно быть пробелов. Проверьте, что скопировали её целиком.');
      return;
    }
    if (state.configs.some((c) => c.value === value)) {
      showFormError('Такой конфиг уже сохранён.');
      return;
    }
    if (state.configs.length >= 20) {
      showFormError('Достигнут лимит 20 конфигов. Удалите лишние.');
      return;
    }

    hideFormError();
    const typedName = nameInput ? nameInput.value.trim().slice(0, 40) : '';
    const cfg = {
      id: uid(),
      name: typedName || autoName(value, kind, state.configs.length),
      value,
      kind,
      createdAt: Date.now()
    };

    state.configs.push(cfg);
    state.activeId = cfg.id;
    await storePutConfig(cfg);
    await storeSaveMeta();

    input.value = '';
    if (nameInput) nameInput.value = '';
    renderAll();
    setTab('home');
    toast('Конфиг сохранён и выбран активным');
    haptic('light');
  }

  async function selectConfig(id) {
    if (state.activeId === id) return;
    const cfg = state.configs.find((c) => c.id === id);
    if (!cfg) return;
    state.activeId = id;
    await storeSaveMeta();
    renderAll();
    toast('Активный: ' + cfg.name);
    haptic('light');
  }

  async function deleteConfig(id) {
    const cfg = state.configs.find((c) => c.id === id);
    if (!cfg) return;
    let ok = true;
    try { ok = window.confirm(`Удалить конфиг «${cfg.name}»?`); } catch (e) { ok = true; }
    if (!ok) return;

    state.configs = state.configs.filter((c) => c.id !== id);
    if (state.activeId === id) state.activeId = state.configs[0] ? state.configs[0].id : null;
    await storeDeleteConfig(id);
    await storeSaveMeta();
    renderAll();
    toast('Конфиг удалён');
    haptic('light');
  }

  async function copyActive() {
    const cfg = activeConfig();
    if (!cfg) return;
    const ok = await copyText(cfg.value);
    toast(ok ? 'Конфиг скопирован' : 'Не удалось скопировать — выделите ключ вручную');
    haptic('light');
  }

  /* ── Deep links в VPN-клиенты ────────────────────────── */
  function buildDeepLink(client, cfg) {
    // cfg — либо личный конфиг ({ value, name }), либо сервер из базы ({ config, name })
    const value = cfg.value != null ? cfg.value : cfg.config;
    const scheme = client === 'v2rayng' ? 'v2rayng' : 'hiddify';
    const action = isSubscription(value) ? 'install-sub' : 'install-config';
    return `${scheme}://${action}?url=${encodeURIComponent(value)}&name=${encodeURIComponent(cfg.name || '')}`;
  }

  // Открыты ли мы как мини-приложение Telegram (а не как обычная страница в браузере).
  function isTelegramEnv() {
    try {
      if (!tg) return false;
      if (tg.initData) return true;
      return !!(tg.platform && tg.platform !== 'unknown');
    } catch (e) { return false; }
  }

  // Внутри Telegram перейти по hiddify:// из мини-приложения нельзя: Telegram-овский
  // WebView не отдаёт чужие схемы системе, и нажатие «Подключить» внешне ничего не делает.
  // Поэтому открываем в браузере страницу-переходник open.html, а уже из неё система
  // запускает Hiddify / v2rayNG.
  function buildRelayUrl(client, link) {
    try {
      const u = new URL('open.html', location.href);
      u.search = '';
      u.hash = '';
      u.searchParams.set('app', client === 'v2rayng' ? 'v2rayng' : 'hiddify');
      u.searchParams.set('to', link);
      return u.href;
    } catch (e) { return ''; }
  }

  function installUrlFor(client) {
    if (client === 'v2rayng') return 'https://github.com/2dust/v2rayNG/releases/latest';
    return isIOS
      ? 'https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532'
      : 'https://play.google.com/store/apps/details?id=app.hiddify.com';
  }

  let lastConnect = null;

  function showConnectHint() {
    const hint = $('#connectHint');
    if (!hint || !lastConnect) return;
    const c = lastConnect;
    const set = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
    hint.hidden = false;
    hint.dataset.state = 'opening';
    set('#connectHintTitle', `Открываем ${c.label}…`);
    set('#connectHintText', `Если ${c.label} не открылся: установите его и нажмите «Повторить».`);
    set('#connectHintRetry', 'Повторить');
    set('#connectHintInstall', c.client === 'v2rayng' ? 'Скачать v2rayNG' : 'Установить Hiddify');
    const install = $('#connectHintInstall');
    if (install) install.dataset.url = installUrlFor(c.client);
  }

  function markConnectCopied(ok) {
    const hint = $('#connectHint');
    if (!hint || hint.hidden || !lastConnect) return;
    const c = lastConnect;
    hint.dataset.state = ok ? 'copied' : 'nocopy';
    const title = $('#connectHintTitle');
    const text = $('#connectHintText');
    if (title) title.textContent = ok ? 'Ключ скопирован в буфер обмена' : `Открываем ${c.label}…`;
    if (text) {
      text.textContent = ok
        ? `${c.label} должен открыться сам. Если нет — установите его и добавьте ключ из буфера: «+» → «Добавить из буфера обмена».`
        : `${c.label} должен открыться сам. Если нет — установите его и нажмите «Повторить»: ключ скопируется ещё раз.`;
    }
  }

  function launchClient(client, link, label) {
    if (isTelegramEnv() && tg && typeof tg.openLink === 'function') {
      const relay = buildRelayUrl(client, link);
      if (relay) {
        try { tg.openLink(relay); return; } catch (e) { /* пробуем напрямую */ }
      }
    }
    // Обычный браузер (не Telegram): схема открывается напрямую.
    try {
      window.location.href = link;
    } catch (e) {
      toast(`Не удалось открыть ${label}. Установите его и добавьте ключ из буфера обмена.`);
    }
  }

  function attemptConnect(client, value, name) {
    if (!value) return;
    const label = client === 'v2rayng' ? 'v2rayNG' : 'Hiddify';
    const link = buildDeepLink(client, { value, name: name || '' });
    lastConnect = { client, value, name: name || '', label, link };
    haptic('medium');

    // 1. Копируем ключ прямо в обработчике нажатия — иначе браузер не даст доступ к буферу.
    let copyPromise;
    try { copyPromise = copyText(value); } catch (e) { copyPromise = Promise.resolve(false); }

    // 2. Сразу показываем подсказку и запускаем клиент, пока Telegram не «забыл» про нажатие.
    showConnectHint();
    launchClient(client, link, label);

    Promise.resolve(copyPromise).then((ok) => {
      toast(ok ? `Ключ скопирован. Открываем ${label}…` : `Открываем ${label}…`);
      markConnectCopied(!!ok);
    }, () => {
      toast(`Открываем ${label}…`);
      markConnectCopied(false);
    });
  }

  function connectWith(client) {
    const cfg = activeConfig();
    if (!cfg) {
      setTab('configs');
      return;
    }
    attemptConnect(client, cfg.value, cfg.name || '');
  }

  /* ── Внешние ссылки ──────────────────────────────────── */
  function openExternal(url) {
    if (!url) return;
    if (tg && typeof tg.openLink === 'function') {
      try { tg.openLink(url); return; } catch (e) { /* ignore */ }
    }
    try { window.open(url, '_blank', 'noopener,noreferrer'); } catch (e) { /* ignore */ }
  }

  /* ── События ─────────────────────────────────────────── */
  function bindEvents() {
    const form = $('#addForm');
    if (form) form.addEventListener('submit', addConfigFromForm);

    const configInput = $('#configInput');
    if (configInput) configInput.addEventListener('input', hideFormError);

    // Делегирование кликов по всему документу
    document.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;

      const tabBtn = target.closest('[data-tab]');
      if (tabBtn) { setTab(tabBtn.dataset.tab); return; }

      const gotoBtn = target.closest('[data-goto]');
      if (gotoBtn) { setTab(gotoBtn.dataset.goto); return; }

      const filterBtn = target.closest('[data-filter]');
      if (filterBtn) { updateDbFilter(filterBtn.dataset.filter || 'all'); return; }

      const ext = target.closest('[data-external]');
      if (ext) {
        e.preventDefault();
        openExternal(ext.getAttribute('data-external') || ext.getAttribute('href'));
        return;
      }

      const actionEl = target.closest('[data-action]');
      if (actionEl) {
        const action = actionEl.dataset.action;
        if (action === 'goto-configs') {
          setTab('configs');
          setTimeout(() => { const el = $('#configInput'); if (el) el.focus(); }, 140);
        } else if (action === 'copy-active') {
          copyActive();
        } else if (action === 'check') {
          checkConnection();
        } else if (action === 'refresh-db') {
          refreshDb(true);
        }
        return;
      }

      const srvBtn = target.closest('[data-srv-action]');
      if (srvBtn) {
        const srv = findServer(srvBtn.dataset.id);
        if (!srv) { toast('Сервер не найден — обновите базу'); return; }
        const act = srvBtn.dataset.srvAction;
        if (act === 'connect') connectServer(srv, 'hiddify');
        else if (act === 'v2ray') connectServer(srv, 'v2rayng');
        else if (act === 'copy') {
          copyText(srv.config).then((ok) => {
            toast(ok ? 'Ключ сервера скопирован' : 'Не удалось скопировать — попробуйте ещё раз');
            haptic('light');
          });
        } else if (act === 'mine') addServerToMine(srv);
        return;
      }

      const connectEl = target.closest('[data-connect]');
      if (connectEl) { connectWith(connectEl.dataset.connect); return; }
    });

    // Подсказка после «Подключить»: кнопки «Повторить», «Установить» и закрытие
    const hint = $('#connectHint');
    if (hint) {
      hint.addEventListener('click', (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        if (target.closest('#connectHintClose')) { hint.hidden = true; return; }
        if (target.closest('#connectHintRetry')) {
          if (lastConnect) attemptConnect(lastConnect.client, lastConnect.value, lastConnect.name);
          return;
        }
        const inst = target.closest('#connectHintInstall');
        if (inst) openExternal(inst.dataset.url || installUrlFor(lastConnect ? lastConnect.client : 'hiddify'));
      });
    }

    // Клики и клавиатура в списке конфигов
    const list = $('#configList');
    if (list) {
      list.addEventListener('click', (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        const item = target.closest('.config-item');
        if (!item) return;
        const id = item.dataset.id;

        const itemBtn = target.closest('[data-item-action]');
        if (itemBtn) {
          const action = itemBtn.dataset.itemAction;
          const cfg = state.configs.find((c) => c.id === id);
          if (!cfg) return;
          if (action === 'copy') {
            copyText(cfg.value).then((ok) => {
              toast(ok ? 'Копия конфига в буфере' : 'Не удалось скопировать');
              haptic('light');
            });
          } else if (action === 'delete') {
            deleteConfig(id);
          }
          return;
        }
        selectConfig(id);
      });

      list.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        const item = target.closest('.config-item');
        if (!item || target.closest('[data-item-action]')) return;
        e.preventDefault();
        selectConfig(item.dataset.id);
      });
    }

    // Возврат в приложение из VPN-клиента — обновляем статус и, если пора, базу серверов
    const refreshOnReturn = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastCheckAt > 12000) checkConnection();
      if (dbNeedsRefresh()) loadServersDB(false);
    };
    document.addEventListener('visibilitychange', refreshOnReturn);
    window.addEventListener('focus', refreshOnReturn);
    window.addEventListener('online', () => {
      if (state.db.status === 'error' || dbNeedsRefresh()) loadServersDB(false);
    });

    if (tg && tg.onEvent) {
      try { tg.onEvent('backButtonClicked', () => setTab('home')); } catch (e) { /* ignore */ }
    }
  }

  /* ── Видимое сообщение, если в приложении случился сбой ── */
  window.addEventListener('error', (e) => {
    try {
      if ($('.fatal-note')) return;
      const note = document.createElement('div');
      note.className = 'fatal-note';
      note.setAttribute('role', 'alert');
      note.textContent = 'Сбой в приложении: ' + ((e && e.message) || 'неизвестная ошибка') + '. Закройте и откройте «Обход» заново.';
      document.body.appendChild(note);
    } catch (err) { /* ignore */ }
  });

  /* ── Инициализация ───────────────────────────────────── */
  function initTelegram() {
    if (!tg) return;
    try {
      tg.ready();
      tg.expand();
      if (tgSupports('6.1') && typeof tg.setHeaderColor === 'function') tg.setHeaderColor('#070b10');
      if (tgSupports('6.1') && typeof tg.setBackgroundColor === 'function') tg.setBackgroundColor('#070b10');
    } catch (e) { /* ignore */ }

    try {
      const user = tg.initDataUnsafe && tg.initDataUnsafe.user;
      const greeting = $('#greeting');
      if (user && user.first_name && greeting) {
        greeting.textContent = 'Привет, ' + String(user.first_name).slice(0, 24) + '!';
      }
    } catch (e) { /* ignore */ }
  }

  async function init() {
    initTelegram();
    bindEvents();
    renderCheck({ status: 'checking' });
    // Сначала показываем сохранённую копию базы (если есть), затем тихо обновляем её
    restoreServersCache();
    await loadState();
    renderAll();
    setTab('home');
    setTimeout(() => { checkConnection(); }, 300);
    if (dbNeedsRefresh()) loadServersDB(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
