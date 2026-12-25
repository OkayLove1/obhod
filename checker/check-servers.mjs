#!/usr/bin/env node
/* ============================================================
   Обход — обновление базы рабочих серверов
   ------------------------------------------------------------
   Что делает:
   1. Скачивает публичные конфиги из проверенных открытых источников
      (GitHub-репозитории, которые сами обновляют списки).
   2. Убирает дубли, проверяет TCP-доступность host:port.
   3. Реально проверяет каждый конфиг через sing-box: поднимает локальный
      HTTP-прокси, делает запрос через туннель, измеряет задержку и узнаёт
      страну выхода.
   4. Сортирует рабочие серверы (не Россия — выше) и пишет servers.json.

   Запуск:
     node checker/check-servers.mjs
     node checker/check-servers.mjs --sing-box /path/to/sing-box
     node checker/check-servers.mjs --only radikal-top100 --max 5 --verbose

   Нужен Node.js 18+ и бинарник sing-box 1.12+ (см. README.md).
   ============================================================ */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/* ── Источники ──────────────────────────────────────────── */
// Публичные репозитории, которые сами регулярно обновляют списки конфигов
// (взяты из списка источников aviamastersgh/vpn-free-russia и русскоязычных подборок).
// priority: чем больше, тем охотнее оставляем сервер при равенстве.
const SOURCES = [
  {
    id: 'igareck-vless-rus',
    name: 'igareck/vpn-configs-for-russia · BLACK VLESS',
    url: 'https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_VLESS_RUS.txt',
    limit: 70,
    priority: 10
  },
  {
    id: 'igareck-mobile',
    name: 'igareck/vpn-configs-for-russia · Mobile',
    url: 'https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_VLESS_RUS_mobile.txt',
    limit: 80,
    priority: 10
  },
  {
    id: 'igareck-ss-all',
    name: 'igareck/vpn-configs-for-russia · SS+All',
    url: 'https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_SS%2BAll_RUS.txt',
    limit: 80,
    priority: 10
  },
  {
    id: 'igareck-weak-dpi',
    name: 'igareck/vpn-configs-for-russia · Weak DPI',
    url: 'https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_SS_WEAK_DPI_RUS.txt',
    limit: 30,
    priority: 10
  },
  {
    id: 'radikal-top100',
    name: '0xRadikal/Free-v2ray-Configs · TOP 100',
    url: 'https://raw.githubusercontent.com/0xRadikal/Free-v2ray-Configs/main/top100.txt',
    limit: 100,
    priority: 9
  },
  {
    id: 'aviamasters-verified',
    name: 'aviamastersgh/vpn-free-russia · проверенные',
    url: 'https://raw.githubusercontent.com/aviamastersgh/vpn-free-russia/main/verified_configs.txt',
    limit: 80,
    priority: 8
  },
  {
    id: 'peasoft',
    name: 'peasoft/NoMoreWalls',
    url: 'https://raw.githubusercontent.com/peasoft/NoMoreWalls/master/list.txt',
    limit: 60,
    priority: 7
  },
  {
    id: 'aiboboxx',
    name: 'aiboboxx/v2rayfree',
    url: 'https://raw.githubusercontent.com/aiboboxx/v2rayfree/main/sub',
    limit: 50,
    priority: 6
  },
  {
    id: 'eternity',
    name: 'mahdibland/V2RayAggregator · Eternity',
    url: 'https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/Eternity.txt',
    limit: 35,
    priority: 5
  },
  {
    id: 'eternity-air',
    name: 'mahdibland/V2RayAggregator · EternityAir',
    url: 'https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/EternityAir.txt',
    limit: 35,
    priority: 5
  },
  {
    id: 'solvpn',
    name: 'SoliSpirit/SolVPN',
    url: 'https://raw.githubusercontent.com/SoliSpirit/SolVPN/main/all_configs.txt',
    limit: 40,
    priority: 5
  },
  {
    id: 'pawdroid',
    name: 'Pawdroid/Free-servers',
    url: 'https://raw.githubusercontent.com/Pawdroid/Free-servers/main/sub',
    limit: 20,
    priority: 5
  },
  {
    id: 'freefq',
    name: 'freefq/free',
    url: 'https://raw.githubusercontent.com/freefq/free/master/v2',
    limit: 20,
    priority: 4
  }
];

/* ── Аргументы ──────────────────────────────────────────── */
function parseArgs(argv) {
  const opts = {
    singBox: '',
    out: path.join(ROOT, 'servers.json'),
    max: 60,
    concurrency: 10,
    probeTimeout: 4500,
    tcpTimeout: 2500,
    only: null,
    verbose: false,
    skipTcp: false,
    fetchTimeout: 25000
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--sing-box') opts.singBox = next() || '';
    else if (a === '--out') opts.out = path.resolve(next() || opts.out);
    else if (a === '--max') opts.max = Math.max(1, parseInt(next(), 10) || opts.max);
    else if (a === '--concurrency') opts.concurrency = Math.max(1, parseInt(next(), 10) || opts.concurrency);
    else if (a === '--probe-timeout') opts.probeTimeout = parseInt(next(), 10) || opts.probeTimeout;
    else if (a === '--tcp-timeout') opts.tcpTimeout = parseInt(next(), 10) || opts.tcpTimeout;
    else if (a === '--only') opts.only = String(next() || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--skip-tcp') opts.skipTcp = true;
    else if (a === '--help' || a === '-h') {
      console.log('Использование: node checker/check-servers.mjs [--sing-box PATH] [--out FILE] [--max N] [--concurrency N] [--only id,id] [--verbose]');
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const log = (...a) => console.log(...a);
const dbg = (...a) => { if (opts.verbose) console.log(...a); };

function findSingBox() {
  const candidates = [];
  if (opts.singBox) candidates.push(opts.singBox);
  if (process.env.SING_BOX) candidates.push(process.env.SING_BOX);
  const exe = process.platform === 'win32' ? 'sing-box.exe' : 'sing-box';
  candidates.push(path.join(__dirname, 'bin', exe));
  candidates.push(path.join(ROOT, exe));
  candidates.push(exe); // из PATH
  for (const c of candidates) {
    if (c === exe) return c; // PATH проверим запуском
    try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch (e) { /* ignore */ }
  }
  return exe;
}

const SING_BOX = findSingBox();

/* ── Загрузка источников ────────────────────────────────── */
async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'obhod-servers-checker/1.0 (+https://github.com)' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function b64decode(text) {
  const clean = String(text).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(clean, 'base64').toString('utf8');
}

const CONFIG_START_RE = /^(vless|vmess|trojan|ss|ssd|hysteria2|hy2|tuic|anytls|socks):\/\//i;
const CONFIG_FIND_RE = /(?:vless|vmess|trojan|ss|hysteria2|hy2|tuic|anytls):\/\/[^\s"'<>]+/gi;

function extractConfigs(rawText) {
  let text = String(rawText || '').replace(/^\uFEFF/, '');
  // Подписка может прийти одним base64-блоком.
  if (!text.includes('://')) {
    try {
      const decoded = b64decode(text);
      if (decoded.includes('://')) text = decoded;
    } catch (e) { /* ignore */ }
  }
  const out = [];
  for (const rawLine of text.split(/\r?\n|\r/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    line = line.replace(/^["']|["',]+$/g, '');
    if (CONFIG_START_RE.test(line)) {
      // Внутри fragment может быть пробел («#US 🇺🇸 | @canal»), поэтому берём строку целиком.
      out.push(line);
      continue;
    }
    // На всякий случай: несколько ссылок в одной строке.
    const matches = line.match(CONFIG_FIND_RE);
    if (matches) out.push(...matches);
  }
  return out;
}

function sampleEvenly(arr, limit) {
  if (!limit || arr.length <= limit) return arr.slice();
  if (limit === 1) return [arr[0]];
  const out = [];
  const step = (arr.length - 1) / (limit - 1);
  for (let i = 0; i < limit; i++) out.push(arr[Math.round(i * step)]);
  return [...new Set(out)];
}

function dedupeKey(link) {
  return String(link).split('#')[0].trim();
}

/* ── Проверка TCP ───────────────────────────────────────── */
function tcpPing(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const sock = net.connect({ host, port });
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      resolve({ ok, ms: Date.now() - started });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/* ── Разбор ссылок в outbound sing-box ──────────────────── */
const FP_ALLOWED = new Set(['chrome', 'firefox', 'edge', 'safari', '360', 'qq', 'ios', 'android', 'random', 'randomized']);
const SS_METHODS = new Set([
  '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305',
  'aes-128-gcm', 'aes-192-gcm', 'aes-256-gcm',
  'chacha20-ietf-poly1305', 'xchacha20-ietf-poly1305',
  'aes-128-ctr', 'aes-192-ctr', 'aes-256-ctr', 'none'
]);
const VMESS_SECURITY = new Set(['auto', 'none', 'zero', 'aes-128-gcm', 'chacha20-poly1305']);

function safeDecode(s) {
  try { return decodeURIComponent(String(s)); } catch (e) { return String(s); }
}

function cleanHost(h) {
  let s = String(h || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s;
}

function validHost(h) {
  return typeof h === 'string' && h.length > 0 && h.length <= 253 && !/[\s/\\@?#]/.test(h);
}

function splitHostPort(hp) {
  let s = String(hp || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end === -1) return null;
    const host = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (!rest.startsWith(':')) return null;
    const port = parseInt(rest.slice(1), 10);
    return validHost(host) && port > 0 && port < 65536 ? { host, port } : null;
  }
  const idx = s.lastIndexOf(':');
  if (idx === -1) return null;
  const host = s.slice(0, idx);
  const port = parseInt(s.slice(idx + 1), 10);
  return validHost(host) && port > 0 && port < 65536 ? { host, port } : null;
}

function buildTls({ security, sni, host, fp, alpn, pbk, sid, spx, insecure }) {
  const sec = String(security || 'none').toLowerCase();
  if (sec === 'none' || !sec) return undefined;
  if (sec !== 'tls' && sec !== 'reality' && sec !== 'xtls') return null;
  const t = { enabled: true };
  const serverName = sni || (!net.isIP(host) ? host : '');
  if (serverName) t.server_name = serverName;
  if (insecure) t.insecure = true;
  if (alpn) {
    const list = String(alpn).split(',').map((x) => x.trim()).filter(Boolean);
    if (list.length) t.alpn = list;
  }
  const fpr = FP_ALLOWED.has(String(fp || '').toLowerCase()) ? String(fp).toLowerCase() : '';
  if (sec === 'reality') {
    if (!pbk) return null;
    if (!t.server_name) return null;
    t.utls = { enabled: true, fingerprint: fpr || 'chrome' };
    // В URL бывает параметр spx (spiderX) — sing-box его не принимает, поэтому не передаём.
    t.reality = { enabled: true, public_key: pbk, short_id: sid || '' };
  } else if (fpr) {
    t.utls = { enabled: true, fingerprint: fpr };
  }
  return t;
}

function buildTransport(type, { path, host, serviceName, headerType }) {
  const t = String(type || 'tcp').toLowerCase();
  const hostHeader = String(host || '').split(',')[0].trim();
  const p = path || '';
  if (t === 'tcp' || t === 'raw' || t === 'none' || t === '') {
    if (String(headerType || '').toLowerCase() === 'http') {
      return { type: 'http', path: p || '/', ...(hostHeader ? { host: [hostHeader] } : {}) };
    }
    return undefined;
  }
  if (t === 'ws' || t === 'websocket') {
    const tr = { type: 'ws', path: p || '/' };
    if (hostHeader) tr.headers = { Host: hostHeader };
    return tr;
  }
  if (t === 'grpc' || t === 'gun') {
    return { type: 'grpc', service_name: serviceName || p || '' };
  }
  if (t === 'httpupgrade') {
    return { type: 'httpupgrade', path: p || '/', ...(hostHeader ? { host: hostHeader } : {}) };
  }
  if (t === 'http' || t === 'h2') {
    return { type: 'http', path: p || '/', ...(hostHeader ? { host: [hostHeader] } : {}) };
  }
  // xhttp / splithttp / kcp / quic — sing-box (и Hiddify) их не поддерживает.
  return null;
}

function parseUrlLink(link) {
  const idx = link.indexOf('://');
  if (idx <= 0) return null;
  const scheme = link.slice(0, idx).toLowerCase();
  const body = link.slice(idx + 3);
  let u;
  try { u = new URL('http://' + body); } catch (e) { return null; }
  const host = cleanHost(u.hostname);
  const port = Number(u.port);
  if (!validHost(host) || !(port > 0 && port < 65536)) return null;
  return { scheme, u, host, port, sp: u.searchParams };
}

function parseVless(link) {
  const p = parseUrlLink(link);
  if (!p) return null;
  const { u, host, port, sp } = p;
  const uuid = safeDecode(u.username);
  if (!uuid || uuid.length > 80) return null;
  const enc = (sp.get('encryption') || 'none').toLowerCase();
  if (enc && enc !== 'none') return null;
  const security = (sp.get('security') || 'none').toLowerCase();
  const type = (sp.get('type') || 'tcp').toLowerCase();
  const sni = sp.get('sni') || sp.get('peer') || '';
  const fp = sp.get('fp') || '';
  const wsHost = sp.get('host') || sni || (!net.isIP(host) ? host : '');
  const pathParam = sp.get('path') || '';
  const transport = buildTransport(type, {
    path: pathParam,
    host: wsHost,
    serviceName: sp.get('serviceName') || '',
    headerType: sp.get('headerType') || ''
  });
  if (transport === null) return null;
  const tls = buildTls({
    security,
    sni: sni || (!net.isIP(host) && type !== 'ws' ? host : ''),
    host,
    fp,
    alpn: sp.get('alpn') || '',
    pbk: sp.get('pbk') || '',
    sid: sp.get('sid') || '',
    spx: sp.get('spx') || '',
    insecure: sp.get('allowInsecure') === '1' || sp.get('insecure') === '1'
  });
  if (tls === null) return null;

  const ob = { type: 'vless', tag: 'proxy', server: host, server_port: port, uuid };
  const flow = sp.get('flow') || '';
  if (flow && tls && tls.enabled && !transport && flow === 'xtls-rprx-vision') ob.flow = flow;
  if (tls) ob.tls = tls;
  if (transport) ob.transport = transport;
  return { kind: 'vless', outbound: ob, name: safeDecode(u.hash ? u.hash.slice(1) : '') };
}

function parseVmess(link) {
  const payload = link.slice('vmess://'.length);
  let j;
  try { j = JSON.parse(b64decode(payload)); } catch (e) { return null; }
  if (!j || typeof j !== 'object') return null;
  const host = cleanHost(j.add);
  const port = parseInt(j.port, 10);
  const uuid = String(j.id || '').trim();
  if (!validHost(host) || !(port > 0 && port < 65536) || !uuid) return null;

  const netType = String(j.net || 'tcp').toLowerCase();
  const headerType = String(j.type || 'none').toLowerCase();
  const jHost = String(j.host || '').split(',')[0].trim();
  const jPath = String(j.path || '');
  const transport = buildTransport(netType, {
    path: jPath,
    host: jHost || (j.sni || (!net.isIP(host) ? host : '')),
    serviceName: jPath,
    headerType
  });
  if (transport === null) return null;

  const tlsOn = j.tls === 'tls' || j.tls === true || j.tls === '1';
  const insecure = j['skip-cert-verify'] === true || j.skipCertVerify === true || j.insecure === true
    || j.allowInsecure === true || j.allowInsecure === '1';
  const tls = tlsOn ? buildTls({
    security: 'tls',
    sni: j.sni || jHost || (!net.isIP(host) ? host : ''),
    host,
    fp: j.fp || '',
    alpn: j.alpn || '',
    insecure
  }) : undefined;

  const scyRaw = String(j.scy || j.security || 'auto').toLowerCase();
  const scy = VMESS_SECURITY.has(scyRaw) ? scyRaw : 'auto';
  const aid = parseInt(j.aid, 10);

  const ob = {
    type: 'vmess', tag: 'proxy', server: host, server_port: port, uuid,
    security: scy, alter_id: Number.isFinite(aid) && aid >= 0 ? aid : 0
  };
  if (tls) ob.tls = tls;
  if (transport) ob.transport = transport;
  return { kind: 'vmess', outbound: ob, name: String(j.ps || '') };
}

function parseTrojan(link) {
  const p = parseUrlLink(link);
  if (!p) return null;
  const { u, host, port, sp } = p;
  const password = safeDecode(u.username);
  if (!password || password.length > 200) return null;
  const security = (sp.get('security') || 'tls').toLowerCase();
  const type = (sp.get('type') || 'tcp').toLowerCase();
  const sni = sp.get('sni') || sp.get('peer') || '';
  const wsHost = sp.get('host') || sni || (!net.isIP(host) ? host : '');
  const transport = buildTransport(type, {
    path: sp.get('path') || '',
    host: wsHost,
    serviceName: sp.get('serviceName') || '',
    headerType: sp.get('headerType') || ''
  });
  if (transport === null) return null;
  const tls = security === 'none'
    ? undefined
    : buildTls({
        security,
        sni: sni || (!net.isIP(host) ? host : ''),
        host,
        fp: sp.get('fp') || '',
        alpn: sp.get('alpn') || '',
        insecure: sp.get('allowInsecure') === '1' || sp.get('insecure') === '1'
      });
  if (tls === null) return null;

  const ob = { type: 'trojan', tag: 'proxy', server: host, server_port: port, password };
  if (tls) ob.tls = tls;
  if (transport) ob.transport = transport;
  return { kind: 'trojan', outbound: ob, name: safeDecode(u.hash ? u.hash.slice(1) : '') };
}

function decodeMaybeBase64(s) {
  const str = String(s || '');
  if (str.includes(':')) return safeDecode(str);
  try {
    const dec = b64decode(str);
    if (dec.includes(':')) return dec;
  } catch (e) { /* ignore */ }
  return safeDecode(str);
}

function parseShadowsocks(linkRaw) {
  let s = linkRaw.slice('ss://'.length);
  let name = '';
  const hashIdx = s.indexOf('#');
  if (hashIdx !== -1) { name = safeDecode(s.slice(hashIdx + 1)); s = s.slice(0, hashIdx); }
  let query = '';
  const qIdx = s.indexOf('?');
  if (qIdx !== -1) { query = s.slice(qIdx + 1); s = s.slice(0, qIdx); }
  s = s.replace(/\/+$/, '');
  if (!s) return null;

  let method = '', password = '', hp = '';
  const at = s.lastIndexOf('@');
  if (at !== -1) {
    const creds = s.slice(0, at);
    hp = s.slice(at + 1);
    const dec = decodeMaybeBase64(creds);
    const ci = dec.indexOf(':');
    if (ci === -1) return null;
    method = dec.slice(0, ci);
    password = dec.slice(ci + 1);
  } else {
    let dec;
    try { dec = b64decode(s); } catch (e) { return null; }
    const at2 = dec.lastIndexOf('@');
    if (at2 === -1) return null;
    const creds = dec.slice(0, at2);
    hp = dec.slice(at2 + 1);
    const ci = creds.indexOf(':');
    if (ci === -1) return null;
    method = creds.slice(0, ci);
    password = creds.slice(ci + 1);
  }
  method = method.trim().toLowerCase();
  if (!SS_METHODS.has(method)) return null;
  if (!password && method !== 'none') return null;
  if (query) {
    try {
      const params = new URLSearchParams(query);
      if (params.get('plugin')) return null; // нужен отдельный плагин
    } catch (e) { /* ignore */ }
  }
  const hostPort = splitHostPort(hp);
  if (!hostPort) return null;
  const ob = {
    type: 'shadowsocks', tag: 'proxy',
    server: hostPort.host, server_port: hostPort.port,
    method, password
  };
  return { kind: 'ss', outbound: ob, name };
}

function parseHysteria2(link) {
  const p = parseUrlLink(link);
  if (!p) return null;
  const { u, host, port, sp } = p;
  const password = safeDecode(u.username) || sp.get('auth') || '';
  if (!password) return null;
  const insecure = sp.get('insecure') === '1' || sp.get('insecure') === 'true';
  const ob = { type: 'hysteria2', tag: 'proxy', server: host, server_port: port, password };
  const sni = sp.get('sni') || sp.get('peer') || (!net.isIP(host) ? host : '');
  ob.tls = { enabled: true, insecure };
  if (sni) ob.tls.server_name = sni;
  const alpn = sp.get('alpn');
  if (alpn) ob.tls.alpn = alpn.split(',').map((x) => x.trim()).filter(Boolean);
  const obfs = (sp.get('obfs') || '').toLowerCase();
  if (obfs) {
    if (obfs !== 'salamander') return null;
    ob.obfs = { type: 'salamander', password: sp.get('obfs-password') || sp.get('obfs_password') || '' };
  }
  return { kind: 'hysteria2', outbound: ob, name: safeDecode(u.hash ? u.hash.slice(1) : '') };
}

function parseTuic(link) {
  const p = parseUrlLink(link);
  if (!p) return null;
  const { u, host, port, sp } = p;
  const uuid = safeDecode(u.username);
  const password = safeDecode(u.password);
  if (!uuid) return null;
  const ob = {
    type: 'tuic', tag: 'proxy', server: host, server_port: port, uuid, password,
    congestion_control: sp.get('congestion_control') || 'bbr',
    udp_relay_mode: sp.get('udp_relay_mode') || 'native'
  };
  const sni = sp.get('sni') || sp.get('peer') || (!net.isIP(host) ? host : '');
  ob.tls = { enabled: true, alpn: (sp.get('alpn') || 'h3').split(',').map((x) => x.trim()).filter(Boolean) };
  if (sni) ob.tls.server_name = sni;
  if (sp.get('allow_insecure') === '1' || sp.get('insecure') === '1') ob.tls.insecure = true;
  return { kind: 'tuic', outbound: ob, name: safeDecode(u.hash ? u.hash.slice(1) : '') };
}

function parseAnyTls(link) {
  const p = parseUrlLink(link);
  if (!p) return null;
  const { u, host, port, sp } = p;
  const password = safeDecode(u.username);
  if (!password) return null;
  const ob = { type: 'anytls', tag: 'proxy', server: host, server_port: port, password };
  const sni = sp.get('sni') || sp.get('peer') || (!net.isIP(host) ? host : '');
  ob.tls = buildTls({
    security: 'tls', sni, host, fp: sp.get('fp') || '',
    alpn: sp.get('alpn') || '',
    insecure: sp.get('allowInsecure') === '1' || sp.get('insecure') === '1'
  }) || { enabled: true };
  return { kind: 'anytls', outbound: ob, name: safeDecode(u.hash ? u.hash.slice(1) : '') };
}

function parseConfig(link) {
  if (typeof link !== 'string') return null;
  const s = link.trim();
  const lower = s.toLowerCase();
  let parsed = null;
  try {
    if (lower.startsWith('vless://')) parsed = parseVless(s);
    else if (lower.startsWith('vmess://')) parsed = parseVmess(s);
    else if (lower.startsWith('trojan://')) parsed = parseTrojan(s);
    else if (lower.startsWith('ss://')) parsed = parseShadowsocks(s);
    else if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) parsed = parseHysteria2(s);
    else if (lower.startsWith('tuic://')) parsed = parseTuic(s);
    else if (lower.startsWith('anytls://')) parsed = parseAnyTls(s);
    else return null;
  } catch (e) {
    return null;
  }
  if (!parsed || !parsed.outbound) return null;
  const server = parsed.outbound.server;
  const port = parsed.outbound.server_port;
  if (!validHost(server) || !(port > 0 && port < 65536)) return null;
  parsed.server = server;
  parsed.port = port;
  parsed.transport = parsed.outbound.transport ? parsed.outbound.transport.type : 'tcp';
  return parsed;
}

/* ── HTTPS-запрос через локальный прокси sing-box (CONNECT) ─ */
function proxyHttpsRequest(proxyPort, host, reqPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let settled = false;
    let tlsSock = null;
    let req = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (tlsSock) tlsSock.destroy(); } catch (e) { /* ignore */ }
      try { if (req) req.destroy(); } catch (e) { /* ignore */ }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => { try { if (req) req.destroy(); } catch (e) { /* ignore */ } finish(new Error('timeout')); }, timeoutMs);
    req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${host}:443`,
      headers: { Host: `${host}:443`, 'User-Agent': 'Mozilla/5.0 (obhod-check)' }
    });
    req.on('error', (e) => finish(e));
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch (e) { /* ignore */ }
        return finish(new Error('CONNECT HTTP ' + res.statusCode));
      }
      tlsSock = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] });
      let buf = '';
      tlsSock.on('secureConnect', () => {
        tlsSock.write(
          `GET ${reqPath} HTTP/1.1\r\n` +
          `Host: ${host}\r\n` +
          'User-Agent: Mozilla/5.0 (obhod-check)\r\n' +
          'Accept: */*\r\n' +
          'Connection: close\r\n\r\n'
        );
      });
      tlsSock.on('data', (c) => { if (buf.length < 8192) buf += c.toString('utf8'); });
      tlsSock.on('end', () => {
        const sep = buf.indexOf('\r\n\r\n');
        const head = sep === -1 ? buf : buf.slice(0, sep);
        const body = sep === -1 ? '' : buf.slice(sep + 4);
        const m = head.match(/^HTTP\/1\.[01]\s+(\d{3})/);
        if (!m) return finish(new Error('bad HTTPS response'));
        finish(null, { status: Number(m[1]), body, ms: Date.now() - started });
      });
      tlsSock.on('error', (e) => finish(e));
    });
    req.end();
  });
}

function waitPort(port, timeoutMs, child) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    const attempt = () => {
      if (done) return;
      if (child.exitCode !== null) return finish(false);
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.once('connect', () => { sock.destroy(); finish(true); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - started > timeoutMs) finish(false);
        else setTimeout(attempt, 70);
      });
    };
    attempt();
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill('SIGKILL'); } catch (e) { try { child.kill(); } catch (e2) { /* ignore */ } }
}

async function testWithSingBox(exe, parsed, workDir) {
  const proxyPort = await getFreePort();
  const cfgPath = path.join(workDir, `cfg-${proxyPort}.json`);
  const config = {
    log: { level: opts.verbose ? 'warn' : 'error', timestamp: false },
    dns: { servers: [{ type: 'local', tag: 'local' }] },
    inbounds: [{
      type: 'mixed', tag: 'in', listen: '127.0.0.1', listen_port: proxyPort
    }],
    outbounds: [parsed.outbound, { type: 'direct', tag: 'direct' }],
    route: { final: 'proxy' }
  };
  await fsp.writeFile(cfgPath, JSON.stringify(config), 'utf8');

  let child = null;
  let stderr = '';
  const startedAt = Date.now();
  try {
    child = spawn(exe, ['run', '-c', cfgPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    child.stderr.on('data', (d) => { if (stderr.length < 3000) stderr += d.toString(); });
    const ready = await waitPort(proxyPort, 1800, child);
    if (!ready) {
      return { ok: false, error: 'sing-box не запустился: ' + (stderr.split('\n').filter(Boolean).slice(-1)[0] || 'exit ' + child.exitCode) };
    }
    const r = await proxyHttpsRequest(proxyPort, 'www.gstatic.com', '/generate_204', opts.probeTimeout).catch((e) => ({
      error: e && e.message ? e.message : String(e)
    }));
    if (r.error || r.status !== 204) {
      const lastLog = stderr.split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(Boolean).slice(-1)[0] || '';
      return { ok: false, error: (r.error ? 'probe ' + r.error : 'HTTP ' + r.status) + (lastLog ? ' | sing-box: ' + lastLog.slice(0, 240) : '') };
    }
    const pingMs = r.ms;
    let exitIp = '';
    try {
      const ipRes = await proxyHttpsRequest(proxyPort, 'api.ipify.org', '/', Math.min(3000, opts.probeTimeout));
      const m = String(ipRes.body || '').trim().match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
      if (m) exitIp = m[0];
    } catch (e) { /* IP не критичен */ }
    return { ok: true, ping_ms: pingMs, exit_ip: exitIp, connect_ms: Date.now() - startedAt };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  } finally {
    killChild(child);
    try { await fsp.unlink(cfgPath); } catch (e) { /* ignore */ }
  }
}

/* ── Геолокация IP выхода ───────────────────────────────── */
const geoCache = new Map();

function fetchJsonDirect(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'obhod-servers-checker/1.0', Accept: 'application/json' }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (data.length < 65536) data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function lookupGeo(ip) {
  if (!ip) return null;
  if (geoCache.has(ip)) return geoCache.get(ip);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let geo = null;
  for (let attempt = 0; attempt < 2 && !geo; attempt++) {
    try {
      const d = await fetchJsonDirect(`https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`, 6000);
      if (d && d.country_code) {
        geo = {
          code: String(d.country_code).toUpperCase(),
          country: d.country || '',
          city: d.city || '',
          isp: d.organization_name || d.organization || ''
        };
      }
    } catch (e) { /* пробуем запасной */ }
    if (!geo) {
      try {
        const d = await fetchJsonDirect(`https://ipwho.is/${encodeURIComponent(ip)}`, 6000);
        if (d && d.success && d.country_code) {
          geo = {
            code: String(d.country_code).toUpperCase(),
            country: d.country || '',
            city: d.city || '',
            isp: (d.connection && (d.connection.isp || d.connection.org)) || ''
          };
        }
      } catch (e) { /* ignore */ }
    }
    // Геосервисы иногда отвечают 429 при пачке параллельных запросов — короткая пауза и повтор.
    if (!geo && attempt === 0) await sleep(500 + Math.floor(Math.random() * 400));
  }
  geoCache.set(ip, geo);
  return geo;
}

/* ── Пул параллельных задач ─────────────────────────────── */
async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  let active = 0;
  let resolveAll;
  const done = new Promise((r) => { resolveAll = r; });
  const launch = () => {
    if (next >= items.length && active === 0) return resolveAll();
    while (active < concurrency && next < items.length) {
      const idx = next++;
      active++;
      Promise.resolve()
        .then(() => worker(items[idx], idx))
        .then((res) => { results[idx] = res; })
        .catch((err) => { results[idx] = { error: err && err.message ? err.message : String(err) }; })
        .finally(() => { active--; launch(); });
    }
  };
  launch();
  await done;
  return results;
}

/* ── «Личность» сервера для дедупликации CDN-вариантов ─── */
// Один и тот же VLESS/VMess за Cloudflare может встречаться с десятком разных
// anycast-IP. Считаем такие конфиги одним сервером (ключ, SNI, путь, транспорт).
function identityKey(parsed) {
  const ob = parsed.outbound || {};
  const tr = ob.transport || {};
  const trType = tr.type || 'tcp';
  const tlsOn = !!(ob.tls && ob.tls.enabled);
  const path = tr.path || tr.service_name || '';
  const hostHeader = (tr.headers && tr.headers.Host)
    || (Array.isArray(tr.host) ? tr.host.join(',') : (tr.host || ''));
  const sni = tlsOn ? (ob.tls.server_name || hostHeader || '') : '';
  const cred = ob.uuid || ob.password || '';
  const cdnLike = tlsOn && ['ws', 'http', 'httpupgrade', 'grpc'].includes(trType);
  if (cdnLike) {
    return [parsed.kind, cred, String(sni).toLowerCase(), String(hostHeader).toLowerCase(), trType, path].join('|');
  }
  return [parsed.kind, cred, String(parsed.server).toLowerCase(), parsed.port, String(sni).toLowerCase(), trType, path].join('|');
}

/* ── Имя сервера ────────────────────────────────────────── */
function cleanName(name, parsed) {
  let s = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/Join\+Telegram/gi, 'Join Telegram')
    .replace(/\s+/g, ' ')
    .trim();
  // Убираем типичные простыни «| канал | тег», оставляя первую осмысленную часть.
  if (s.length > 56) s = s.slice(0, 55).trim() + '…';
  if (!s) {
    s = `${parsed.kind.toUpperCase()} ${parsed.server}`;
    if (s.length > 56) s = s.slice(0, 55) + '…';
  }
  return s;
}

/* ── Основной сценарий ──────────────────────────────────── */
async function main() {
  if (opts.only && opts.only.length) {
    // порядок: сначала указанные пользователем источники, но с сохранением приоритетов
  }
  const startedAt = new Date();
  log(`sing-box: ${SING_BOX}`);
  log(`база: ${opts.out}`);

  // 1. Скачиваем источники
  const sources = SOURCES.filter((s) => !opts.only || opts.only.includes(s.id));
  if (!sources.length) throw new Error('Не найдено источников (--only ' + (opts.only || '') + '). Доступны: ' + SOURCES.map((s) => s.id).join(', '));

  const sourceStats = [];
  const picked = []; // { value, source, parsed }
  const seen = new Set();

  const fetched = await mapPool(sources, 4, async (src) => {
    const t0 = Date.now();
    try {
      const text = await fetchText(src.url, opts.fetchTimeout);
      const configs = extractConfigs(text);
      return { src, ok: true, configs, ms: Date.now() - t0 };
    } catch (e) {
      return { src, ok: false, configs: [], error: e && e.message ? e.message : String(e), ms: Date.now() - t0 };
    }
  });

  for (const item of fetched) {
    const { src } = item;
    if (!item.ok) {
      sourceStats.push({ id: src.id, name: src.name, url: src.url, ok: false, error: item.error, found: 0, used: 0 });
      log(`  ✗ ${src.name}: ${item.error}`);
      continue;
    }
    const sampled = sampleEvenly(item.configs, src.limit);
    let used = 0;
    for (const value of sampled) {
      const parsed = parseConfig(value);
      if (!parsed) continue;
      const key = dedupeKey(value);
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push({ value, source: src, parsed });
      used++;
    }
    sourceStats.push({ id: src.id, name: src.name, url: src.url, ok: true, found: item.configs.length, used, ms: item.ms });
    log(`  ✓ ${src.name}: найдено ${item.configs.length}, взято ${used}`);
  }

  const totalPicked = picked.length;
  log(`Кандидатов после разбора и дедупликации: ${totalPicked}`);
  if (!totalPicked) throw new Error('Ни одного пригодного конфига — источники изменились или недоступны.');

  // 2. Быстрая проверка TCP
  let tcpCandidates = picked;
  if (!opts.skipTcp) {
    log('Проверяю TCP-доступность…');
    const tcpResults = await mapPool(picked, 24, async (c) => {
      const r = await tcpPing(c.parsed.server, c.parsed.port, opts.tcpTimeout);
      return { ...c, tcp: r };
    });
    tcpCandidates = tcpResults.filter((c) => c && c.tcp && c.tcp.ok);
    log(`TCP доступен: ${tcpCandidates.length} из ${totalPicked}`);
  }
  if (!tcpCandidates.length) {
    log('Ни один сервер не отвечает по TCP. Записываю пустую базу.');
  }

  // 3. Проверка через sing-box
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'obhod-check-'));
  const testStartedAt = Date.now();
  let doneCount = 0;
  const results = [];

  try {
    const tested = await mapPool(tcpCandidates, opts.concurrency, async (c) => {
      const r = await testWithSingBox(SING_BOX, c.parsed, workDir);
      doneCount++;
      if (r.ok) {
        const geo = await lookupGeo(r.exit_ip);
        log(`  ✓ [${c.parsed.kind}] ${String(r.ping_ms).padStart(4)} мс  ${geo ? geo.code + ' ' + geo.country : 'страна ?'}  ${c.parsed.server}  (${c.source.id})`);
        return { ...c, test: r, geo };
      }
      dbg(`  ✗ ${c.parsed.kind} ${c.parsed.server}:${c.parsed.port} — ${r.error}`);
      return null;
    });

    for (const t of tested) if (t) results.push(t);
  } finally {
    try { await fsp.rm(workDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  const elapsed = Math.round((Date.now() - testStartedAt) / 1000);
  log(`Проверено sing-box: ${doneCount}, рабочих: ${results.length}, время: ${elapsed} с`);

  // 4. Ранжирование
  const ranked = results.map((r) => {
    const code = r.geo && r.geo.code ? r.geo.code : '';
    const inRu = code === 'RU';
    const unknownGeo = !code;
    const score = r.test.ping_ms
      + (inRu ? 10000 : 0)
      + (unknownGeo ? 400 : 0)
      - r.source.priority * 5;
    return {
      id: crypto.createHash('sha1').update(dedupeKey(r.value)).digest('hex').slice(0, 10),
      name: cleanName(r.parsed.name, r.parsed),
      protocol: r.parsed.kind,
      transport: r.parsed.transport,
      country_code: code || null,
      country: r.geo ? (r.geo.country || null) : null,
      city: r.geo ? (r.geo.city || null) : null,
      isp: r.geo ? (r.geo.isp || null) : null,
      exit_ip: r.test.exit_ip || null,
      ping_ms: r.test.ping_ms,
      in_russia: inRu,
      source: r.source.name,
      source_id: r.source.id,
      host: r.parsed.server,
      port: r.parsed.port,
      config: r.value,
      checked_at: startedAt.toISOString(),
      _score: score,
      _identity: identityKey(r.parsed)
    };
  }).sort((a, b) => a._score - b._score || a.ping_ms - b.ping_ms);

  // 5. Отбор: один и тот же сервер, завёрнутый в разные CDN-IP, берём один раз;
  //    не больше 2 серверов с одного хоста; «не Россия» — вперёд.
  const seenIdentity = new Set();
  const perHost = new Map();
  const selected = [];
  for (const s of ranked) {
    if (selected.length >= opts.max) break;
    if (seenIdentity.has(s._identity)) continue;
    const h = String(s.host).toLowerCase();
    const n = perHost.get(h) || 0;
    if (n >= 2) continue;
    seenIdentity.add(s._identity);
    perHost.set(h, n + 1);
    selected.push(s);
  }
  for (const s of selected) { delete s._score; delete s._identity; }
  selected.forEach((s, i) => { s.rank = i + 1; });

  const db = {
    version: 1,
    updated_at: new Date().toISOString(),
    check_url: 'https://www.gstatic.com/generate_204',
    checker: 'sing-box ' + await getSingBoxVersion(),
    counts: {
      sources: sourceStats.filter((s) => s.ok).length,
      found: sourceStats.reduce((n, s) => n + (s.found || 0), 0),
      candidates: totalPicked,
      tcp_ok: tcpCandidates.length,
      checked: doneCount,
      working: results.length,
      in_database: selected.length
    },
    sources: sourceStats,
    servers: selected
  };

  await fsp.writeFile(opts.out, JSON.stringify(db, null, 1) + '\n', 'utf8');
  log(`Готово: ${selected.length} лучших серверов записано в ${opts.out}`);
  if (selected.length) {
    log('Топ-5:');
    for (const s of selected.slice(0, 5)) {
      log(`  #${s.rank} ${s.ping_ms} мс · ${s.protocol} · ${s.country_code || '??'} ${s.country || ''} · ${s.name}`);
    }
  }
}

function getSingBoxVersion() {
  return new Promise((resolve) => {
    try {
      const p = spawn(SING_BOX, ['version'], { windowsHide: true });
      let out = '';
      p.stdout.on('data', (d) => { if (out.length < 500) out += d.toString(); });
      p.on('error', () => resolve('unknown'));
      p.on('close', () => {
        const m = out.match(/version\s+(\S+)/i);
        resolve(m ? m[1] : 'unknown');
      });
    } catch (e) { resolve('unknown'); }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('ОШИБКА:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
