#!/usr/bin/env node
'use strict';
/* 小牛云端中转服务
   持有小牛账号密码换取 token，向网页只读暴露车辆数据。
   浏览器不能直连小牛服务器（跨域 + 账号密码不能进前端），所以必须有这一层。
   零依赖，Node 18+：node server/niu-proxy.js   配置见 server/config.json */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const CFG_FILE = path.join(__dirname, 'config.json');
const PAGE = path.join(ROOT, 'index.html');

/* 小牛 App 现行接口：OAuth2 令牌（密码传 MD5）+ app_id；国内账号走 account.niu.com / app-api.niu.com */
const APP_ID = 'niu_ktdrr960';
const APP_UA = 'manager/4.10.4 (android; IN2020 11);lang=zh-CN;clientIdentifier=Domestic;timezone=Asia/Shanghai;model=IN2020;deviceName=IN2020;ostype=android';
const TRACK_UA = 'manager/1.0.0 (identifier);clientIdentifier=Domestic';
const md5 = s => crypto.createHash('md5').update(String(s), 'utf8').digest('hex');

function loadConfig() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) {}
  const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
  const flag = v => v === true || v === 1 || String(v).toLowerCase() === '1' || String(v).toLowerCase() === 'true';
  const host = env('HOST', file.host || '127.0.0.1');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  return {
    host,
    port: Number(env('PORT', file.port || 8787)),
    account: env('NIU_ACCOUNT', file.account || ''),
    password: env('NIU_PASSWORD', file.password || ''),
    countryCode: env('NIU_COUNTRY', file.countryCode || ''),
    sn: env('NIU_SN', file.sn || ''),
    mock: flag(env('NIU_MOCK', file.mock)),
    apiKey: env('API_KEY', file.apiKey || ''),
    /* 只在本机监听时默认允许跨源（本地直接打开 index.html 也要能连）；对外提供服务必须显式配置 */
    allowOrigin: env('ALLOW_ORIGIN', file.allowOrigin !== undefined && file.allowOrigin !== '' ? file.allowOrigin : (loopback ? '*' : '')),
    minInterval: Number(env('MIN_INTERVAL', file.minInterval || 5)) * 1000,
    tokenTtl: Number(env('TOKEN_TTL', file.tokenTtl || 1800)) * 1000,
    loginBase: env('NIU_LOGIN_BASE', file.loginBase || 'https://account.niu.com'),
    loginPath: env('NIU_LOGIN_PATH', file.loginPath || '/v3/api/oauth2/token'),
    apiBase: env('NIU_API_BASE', file.apiBase || 'https://app-api.niu.com'),
    appId: env('NIU_APP_ID', file.appId || APP_ID),
    userAgent: env('NIU_UA', file.userAgent || APP_UA)
  };
}
const cfg = loadConfig();

class HttpError extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}
class UpstreamError extends Error {
  constructor(status, desc) { super(`小牛接口 status=${status} ${desc || ''}`.trim()); this.status = status; this.desc = desc || ''; }
}

/* ---------- 上游请求 ---------- */
async function call(url, method, body, token, opts) {
  const headers = { 'User-Agent': opts && opts.track ? TRACK_UA : cfg.userAgent, Accept: 'application/json', 'Accept-Language': 'zh-CN' };
  if (token) headers.token = token;
  const init = { method, headers, signal: AbortSignal.timeout(15000) };
  if (body) {
    if (opts && opts.json) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = new URLSearchParams(body).toString();
    }
  }
  let res, txt;
  try {
    res = await fetch(url, init);
    txt = await res.text();
  } catch (e) {
    throw new HttpError(504, '请求小牛服务器失败: ' + e.message);
  }
  if (res.status === 401 || res.status === 403) throw new UpstreamError(res.status, 'HTTP ' + res.status);
  if (!res.ok) throw new HttpError(502, '小牛服务器返回 HTTP ' + res.status);
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw new HttpError(502, '小牛服务器返回非 JSON'); }
  if (j.status !== undefined && Number(j.status) !== 0) throw new UpstreamError(Number(j.status), j.desc || j.msg || '');
  return j;
}

let token = '', tokenAt = 0, tokenExp = 0, loginJob = null, loginBlockedUntil = 0;

async function login() {
  if (cfg.mock) return 'mock';
  if (!cfg.account || !cfg.password) throw new HttpError(400, '未配置小牛账号');
  if (loginJob) return loginJob;
  loginJob = (async () => {
    if (Date.now() < loginBlockedUntil) throw new HttpError(503, '小牛登录被限流，' + Math.ceil((loginBlockedUntil - Date.now()) / 60000) + ' 分钟后再试');
    const form = { account: cfg.account, password: md5(cfg.password), grant_type: 'password', scope: 'base', app_id: cfg.appId };
    if (cfg.countryCode) form.countryCode = cfg.countryCode;
    let j;
    try {
      j = await call(cfg.loginBase + cfg.loginPath, 'POST', form, '');
    } catch (e) {
      /* 账号级限流：冷却期内不再重试，否则会一直延长封禁 */
      if (/频繁|20021/.test(String(e.desc || e.message))) loginBlockedUntil = Date.now() + 10 * 60000;
      throw e;
    }
    const tk = j && j.data && j.data.token;
    const t = tk && tk.access_token;
    if (!t) throw new HttpError(502, '登录响应中没有 token');
    token = t; tokenAt = Date.now();
    /* token_expires_in 返回的是过期时刻（秒级时间戳），不是时长；按时长算会把有效期算成几十年 */
    const exp = num(tk.token_expires_in);
    tokenExp = exp ? (exp > 1e9 ? exp * 1000 : tokenAt + exp * 1000) - 60000 : 0;
    return t;
  })();
  try { return await loginJob; } finally { loginJob = null; }
}

async function getToken(force) {
  if (cfg.mock) return 'mock';
  if (!force && token && Date.now() - tokenAt < cfg.tokenTtl && (!tokenExp || Date.now() < tokenExp)) return token;
  return login();
}

/* 带 token 调用；token 失效时重新登录一次再试 */
async function api(pathname, method, body, query, opts) {
  const u = new URL(cfg.apiBase + pathname);
  if (query) {
    for (const k of Object.keys(query)) {
      if (query[k] !== undefined && query[k] !== null && query[k] !== '') u.searchParams.set(k, query[k]);
    }
  }
  const url = u.toString();
  let tok = await getToken(false);
  try {
    return await call(url, method, body, tok, opts);
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    if (e.status === 401 || e.status === 403 || /token|登录|授权|expire/i.test(e.desc)) {
      tok = await getToken(true);
      return await call(url, method, body, tok, opts);
    }
    throw e;
  }
}

/* ---------- 缓存 + 并发去重，避免高频打小牛服务器 ---------- */
/* 各上游接口的缓存时长（秒）：只有 index_info 跟着页面刷新，其余都是慢变量 */
const TTL = { list: 600, bat: 60, tally: 60, detail: 21600, trips: 120, health: 1800 };
const cache = new Map();
function cached(key, fn, sec) {
  const ms = sec ? sec * 1000 : cfg.minInterval;
  const hit = cache.get(key);
  if (hit && hit.job) return hit.job;
  if (hit && Date.now() - hit.t < ms) return Promise.resolve(hit.v);
  const job = fn().then(
    v => { cache.set(key, { t: Date.now(), v }); return v; },
    e => { cache.delete(key); throw e; }
  );
  cache.set(key, { t: hit ? hit.t : 0, v: hit ? hit.v : null, job });
  return job;
}

/* ---------- 模拟数据（未配置账号时用于联调） ---------- */
const MOCK_SN = 'MOCK00000000001';
function mockVehicle() {
  const now = Date.now(), t = Math.floor(now / 1000);
  return {
    sn: MOCK_SN, name: '演示车辆', type: 'MQi', firmware: 'mock',
    soc: 76, socA: 76, socB: null, doubleBattery: false,
    range: 58, odometer: 3241.6, speed: 0,
    charging: false, connected: true, accOn: false, locked: true, fortification: true,
    centreCtrlBattery: 92,
    lat: 31.2186, lng: 121.552,
    gpsTs: (t - 45) * 1000, infoTs: (t - 45) * 1000,
    leftTime: null, batteryTemp: 24, batteryTempDesc: '正常',
    lastTrack: { distance: 3.2, ridingTime: 620, ts: (t - 7200) * 1000 },
    signal: { gps: 4, gsm: 21, hdop: 1.2, locationType: 1 },
    status: {
      shaking: 0, cyclingModel: '2', alarmSound: true, seatLock: true, batteryLock: true,
      headLight: null, dashCam: false, dashCamAbnormal: false, lowPower: false, ecuBt: 1, online: 1
    },
    tire: {
      connected: false,
      front: { pressure: null, gauge: null, status: null },
      back: { pressure: null, gauge: null, status: null }
    },
    battery: { bmsId: 'MOCKBMS0001', chargedTimes: 128, gradeBattery: 'A', energyToday: 0.42 },
    profile: {
      bindDays: 412, scooterType: 'mqis', version: '2023', color: '白',
      batteryCapacity: 48, energyRecovery: 1, cruiseControl: 0, noZeroStart: 1,
      speedUnit: 'km/h', smartKey: 1, autoOta: 1, license: '', bmsFirmware: '1.0.4', deviceVersion: '3.2.1', city: '上海'
    },
    fetchedAt: now, mock: true
  };
}
function mockTrips(limit) {
  const now = Date.now();
  const out = [];
  for (let i = 0; i < Math.min(limit, 5); i++) {
    const end = now - (i + 1) * 86400000;
    out.push({
      id: 'mock' + i, startTs: end - 900000, endTs: end,
      distance: +(2.4 + i * 1.3).toFixed(1), ridingTime: 600 + i * 240,
      avgSpeed: +(14 + i).toFixed(1), ongoing: i === 0, powerConsumption: +(0.3 + i * 0.1).toFixed(2), thumb: null,
      startPoint: { lat: 31.2205, lng: 121.5495, soc: 80 - i * 5, odometer: 3239 - i * 3 },
      endPoint: { lat: 31.2186, lng: 121.552, soc: 76 - i * 5, odometer: 3241.4 - i * 3 }
    });
  }
  return out;
}

/* ---------- 业务接口 ---------- */
async function vehicleList() {
  if (cfg.mock) return [{ sn: MOCK_SN, name: '演示车辆', type: 'MQi', firmware: 'mock', isDefault: true }];
  let j;
  try {
    j = await api('/v5/scooter/list', 'GET');
  } catch (e) {
    j = await api('/motoinfo/list', 'POST', { masterOnly: 0 });
  }
  const items = (j.data && (j.data.items || j.data.list)) || [];
  return items.map(v => ({
    sn: v.sn_id || v.sn || '',
    name: v.scooter_name || v.name || '',
    type: v.sku_name || v.scooter_type || v.type || '',
    firmware: v.soft_version || '',
    isDefault: v.isDefault === true || v.isDefault === 1
  })).filter(v => v.sn);
}

const num = v => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const ts = v => { const n = num(v); if (n === null) return null; return n < 1e12 ? n * 1000 : n; };
const pick = (o, ...ks) => { for (const k of ks) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return null; };
const is1 = v => v === 1 || v === '1' || v === true;
const boolOf = v => v === true || v === 1 || v === '1' || v === 'true';

function normalize(sn, meta, info, bat, tally, detail) {
  const i = info.data || {};
  const b = (bat && bat.data) || {};
  const t = (tally && tally.data) || {};
  const d = (detail && detail.data) || {};
  const A = Object.assign({}, (i.batteries && i.batteries.compartmentA) || {}, (b.batteries && b.batteries.compartmentA) || {});
  const B = (i.batteries && i.batteries.compartmentB) || (b.batteries && b.batteries.compartmentB) || null;
  const socA = num(pick(A, 'batteryCharging', 'soc'));
  const socB = B ? num(pick(B, 'batteryCharging', 'soc')) : null;
  const pos = pick(i, 'postion', 'position') || pick(b, 'postion', 'position') || {};
  const lt = i.lastTrack || b.lastTrack || null;
  return {
    sn,
    name: meta.name || d.scooter_name || d.name || '',
    type: meta.type || d.sku_name || d.scooter_type || d.type || '',
    firmware: d.soft_version || meta.firmware || '',
    soc: socA === null ? null : (socB === null ? socA : Math.round((socA + socB) / 2)),
    socA, socB,
    doubleBattery: !!B || is1(d.is_double_battery) || num(d.battery_nums) > 1,
    range: num(pick(i, 'estimatedMileage', 'mileage') || pick(b, 'estimatedMileage') || d.estimated_mileage),
    odometer: num(pick(t, 'totalMileage', 'odometer') || pick(d, 'totalMileage')),
    speed: num(i.nowSpeed),
    charging: is1(i.isCharging) || is1(b.isCharging),
    connected: i.isConnected === true || i.isConnected === 1,
    accOn: is1(i.isAccOn),
    lockStatus: num(i.lockStatus),
    locked: num(i.lockStatus) === 0,
    fortification: is1(i.isFortificationOn),
    centreCtrlBattery: num(pick(i, 'centreCtrlBattery') || b.centreCtrlBattery),
    lat: num(pos.lat),
    lng: num(pick(pos, 'lng', 'lon')),
    gpsTs: ts(i.gpsTimestamp),
    infoTs: ts(i.infoTimestamp),
    leftTime: num(i.leftTime),
    batteryTemp: num(pick(A, 'temperature')),
    batteryTempDesc: pick(A, 'temperatureDesc'),
    lastTrack: lt ? { distance: num(lt.distance), ridingTime: num(lt.ridingTime), ts: ts(lt.time) } : null,
    signal: {
      gps: num(i.gps),
      gsm: num(i.gsm),
      hdop: num(i.hdop),
      locationType: num(i.locationType)
    },
    status: {
      shaking: num(i.shakingValue),
      cyclingModel: i.cycling_model === undefined || i.cycling_model === null ? null : String(i.cycling_model),
      alarmSound: boolOf(i.alarm_sound_status),
      seatLock: boolOf(i.is_cushion_lock_on),
      batteryLock: boolOf(i.battery_cang_lock),
      headLight: i.head_light_status ? String(i.head_light_status) : null,
      dashCam: boolOf(i.dash_cam_status && i.dash_cam_status.sentry_switch),
      dashCamAbnormal: boolOf(i.dash_cam_status && i.dash_cam_status.abnormal),
      lowPower: is1(i.low_power_mode_value),
      ecuBt: num(i.ecu_bt_status),
      online: is1(i.ss_online_sta)
    },
    tire: {
      connected: i.is_tire_gauge_connected === true || i.is_tire_gauge_connected === 1,
      front: { pressure: num(i.front_wheel_pressure), gauge: num(i.frontend_tire_gauge_value), status: i.front_wheel_status || null },
      back: { pressure: num(i.back_wheel_pressure), gauge: num(i.backend_tire_gauge_value), status: i.back_wheel_status || null }
    },
    battery: {
      bmsId: A.bmsId || null,
      chargedTimes: num(A.chargedTimes),
      gradeBattery: A.gradeBattery === undefined || A.gradeBattery === null ? null : A.gradeBattery,
      energyToday: num(A.energyConsumedTody)
    },
    profile: {
      bindDays: num(t.bindDaysCount),
      scooterType: d.scooter_type || null,
      version: d.scooter_version || null,
      color: d.scooter_color || null,
      batteryCapacity: d.battery_capacity === undefined ? null : d.battery_capacity,
      energyRecovery: d.energy_recovery === undefined ? null : d.energy_recovery,
      cruiseControl: d.cruise_control === undefined ? null : d.cruise_control,
      noZeroStart: d.no_zero_start === undefined ? null : d.no_zero_start,
      speedUnit: d.speed_unit === undefined ? null : d.speed_unit,
      smartKey: d.smart_key === undefined ? null : d.smart_key,
      autoOta: d.auto_ota === undefined ? null : d.auto_ota,
      license: d.license || null,
      bmsFirmware: d.BMS_firmware_ver || null,
      deviceVersion: d.device_version || null,
      city: d.scooter_location_city || null
    },
    fetchedAt: Date.now()
  };
}

async function fetchVehicle(sn, list) {
  const info = await api('/v5/scooter/motor_data/index_info', 'GET', null, { sn });
  const [bat, tally, detail] = await Promise.allSettled([
    cached('bat:' + sn, () => api('/v3/motor_data/battery_info', 'GET', null, { sn }), TTL.bat),
    cached('tally:' + sn, () => api('/motoinfo/overallTally', 'POST', { sn }, null, { json: true }), TTL.tally),
    cached('detail:' + sn, () => api('/v5/scooter/detail/' + encodeURIComponent(sn), 'GET'), TTL.detail)
  ]);
  const meta = list.find(v => v.sn === sn) || {};
  return normalize(sn, meta, info, bat.status === 'fulfilled' ? bat.value : null,
    tally.status === 'fulfilled' ? tally.value : null,
    detail.status === 'fulfilled' ? detail.value : null);
}

async function fetchTrips(sn, limit) {
  if (cfg.mock) return mockTrips(limit);
  const j = await api('/v5/track/list/v2', 'POST', { index: '0', pagesize: limit, sn }, null, { json: true, track: true });
  const items = Array.isArray(j.data) ? j.data : ((j.data && (j.data.items || j.data.list)) || []);
  return items.map(x => {
    const dist = num(x.distance);   // 接口给的是米
    const thumb = x.track_thumb ? String(x.track_thumb).replace('app-api.niucache.com', 'app-api.niu.com') : null;
    return {
      id: String(x.trackId || x.id || ''),
      startTs: ts(x.startTime), endTs: ts(x.endTime),
      distance: dist === null ? null : +(dist / 1000).toFixed(2),
      ridingTime: num(x.ridingtime || x.ridingTime),
      avgSpeed: num(x.avespeed || x.avgSpeed),
      ongoing: x.type === 'riding',
      powerConsumption: num(x.power_consumption),
      thumb,
      startPoint: x.startPoint ? { lat: num(x.startPoint.lat), lng: num(pick(x.startPoint, 'lng', 'lon')) } : null,
      endPoint: x.lastPoint ? { lat: num(x.lastPoint.lat), lng: num(pick(x.lastPoint, 'lng', 'lon')) } : null
    };
  });
}

async function fetchHealth(sn) {
  if (cfg.mock) return { batteries: { compartmentA: { faults: [], healthRecords: [{ result: '良好', chargeCount: '128', time: Date.now() - 86400000 * 12 }] } }, isDoubleBattery: false };
  const j = await api('/v3/motor_data/battery_info/health', 'GET', null, { sn });
  return j.data || {};
}

/* ---------- HTTP ---------- */
/* ---------- 天气：Open-Meteo 公共数据，无需密钥，10 分钟缓存 ---------- */
let wxCache = { t: 0, key: '', v: null };
async function fetchWeather(lat, lng) {
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(3) + '&longitude=' + lng.toFixed(3) +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day&timezone=auto';
  const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('天气服务 HTTP ' + r.status);
  const c = (await r.json()).current;
  if (!c) throw new Error('天气服务无数据');
  return {
    temp: c.temperature_2m, feel: c.apparent_temperature, humidity: c.relative_humidity_2m,
    code: c.weather_code, wind: c.wind_speed_10m, day: c.is_day, at: Date.now()
  };
}

function sendJson(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': b.length });
  res.end(b);
}

/* 没指定车辆时取 App 里标记为默认的那辆 */
const pickSn = (list, wanted) => wanted || ((list.find(v => v.isDefault) || list[0] || {}).sn) || '';

function keyMatches(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(cfg.apiKey);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function authorized(req, u) {
  if (!cfg.apiKey) return true;
  const h = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return keyMatches(h) || keyMatches(u.searchParams.get('key'));
}

function setCors(req, res) {
  if (!cfg.allowOrigin) return;
  if (cfg.allowOrigin === '*' || req.headers.origin === cfg.allowOrigin) res.setHeader('Access-Control-Allow-Origin', cfg.allowOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'X-API-Key, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  setCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  try {
    if (u.pathname.startsWith('/api/')) {
      if (!authorized(req, u)) return sendJson(res, 401, { ok: false, error: 'API Key 无效' });
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '本服务只读' });
      const configured = cfg.mock || !!(cfg.account && cfg.password);
      const sn = u.searchParams.get('sn') || cfg.sn;

      if (u.pathname === '/api/status') {
        let vehicles = [];
        if (configured) { try { vehicles = await cached('list', vehicleList, TTL.list); } catch (e) {} }
        return sendJson(res, 200, { ok: true, configured, mock: cfg.mock, authed: !!token, apiBase: cfg.apiBase, sn: cfg.sn, vehicles });
      }

      if (u.pathname === '/api/vehicle') {
        if (!configured) return sendJson(res, 400, { ok: false, error: '未配置小牛账号' });
        if (cfg.mock) return sendJson(res, 200, { ok: true, data: mockVehicle() });
        const list = await cached('list', vehicleList, TTL.list).catch(() => []);
        const target = pickSn(list, sn);
        if (!target) return sendJson(res, 404, { ok: false, error: '账号下没有车辆' });
        const data = await cached('veh:' + target, () => fetchVehicle(target, list));
        return sendJson(res, 200, { ok: true, data });
      }

      if (u.pathname === '/api/trips') {
        if (!configured) return sendJson(res, 400, { ok: false, error: '未配置小牛账号' });
        const list = cfg.mock ? [] : await cached('list', vehicleList, TTL.list).catch(() => []);
        const target = pickSn(list, sn) || MOCK_SN;
        const limit = Math.max(1, Math.min(50, Number(u.searchParams.get('limit')) || 10));
        const data = await cached('trips:' + target + ':' + limit, () => fetchTrips(target, limit), TTL.trips);
        return sendJson(res, 200, { ok: true, data });
      }

      if (u.pathname === '/api/health') {
        if (!configured) return sendJson(res, 400, { ok: false, error: '未配置小牛账号' });
        const list = cfg.mock ? [] : await cached('list', vehicleList, TTL.list).catch(() => []);
        const target = pickSn(list, sn) || MOCK_SN;
        const data = await cached('health:' + target, () => fetchHealth(target), TTL.health);
        return sendJson(res, 200, { ok: true, data });
      }

      if (u.pathname === '/api/weather') {
        const la = Number(u.searchParams.get('lat')), lo = Number(u.searchParams.get('lng'));
        if (!Number.isFinite(la) || !Number.isFinite(lo)) return sendJson(res, 400, { ok: false, error: '缺少经纬度' });
        const key = la.toFixed(2) + ',' + lo.toFixed(2);
        if (wxCache.key !== key || Date.now() - wxCache.t > 600000) {
          wxCache = { t: Date.now(), key, v: await fetchWeather(la, lo) };
        }
        return sendJson(res, 200, { ok: true, data: wxCache.v });
      }

      return sendJson(res, 404, { ok: false, error: '未知接口' });
    }

    /* 静态资源同时支持 HEAD：iOS 建主屏幕图标时会先探测，404 会导致图标建不出来 */
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const sendStatic = (buf, headers) => {
      res.writeHead(200, Object.assign({ 'Content-Length': buf.length }, headers));
      return res.end(req.method === 'HEAD' ? undefined : buf);
    };
    if (isRead && u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (isRead && (u.pathname === '/icon.png' || u.pathname === '/manifest.webmanifest')) {
      const isIcon = u.pathname === '/icon.png';
      const buf = await fs.promises.readFile(path.join(ROOT, isIcon ? 'icon.png' : 'manifest.webmanifest'));
      return sendStatic(buf, {
        'Content-Type': isIcon ? 'image/png' : 'application/manifest+json; charset=utf-8',
        'Cache-Control': isIcon ? 'public, max-age=86400' : 'no-cache'
      });
    }
    if (isRead && u.pathname.startsWith('/ios/')) {
      /* iOS 壳的热更新包：App 启动时来拉最新网页，本地化资源（vendor/图标）随包自带 */
      const base = path.join(ROOT, 'ios');
      const rel = decodeURIComponent(u.pathname.slice(4)) || '/index.html';
      const file = path.resolve(base, '.' + (rel === '/' ? '/index.html' : rel));
      if (file !== base && !file.startsWith(base + path.sep)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
      let buf;
      try { buf = await fs.promises.readFile(file); } catch (e) { return sendJson(res, 404, { ok: false, error: '未找到' }); }
      const type = {
        '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
        '.png': 'image/png', '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf'
      }[path.extname(file).toLowerCase()] || 'application/octet-stream';
      return sendStatic(buf, { 'Content-Type': type, 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' });
    }
    if (isRead && (u.pathname === '/' || u.pathname === '/index.html')) {
      const buf = await fs.promises.readFile(PAGE);
      /* no-store：iOS Safari / 主屏幕 App 会把旧页面一直留着，必须禁止落地缓存 */
      return sendStatic(buf, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
    }
    return sendJson(res, 404, { ok: false, error: '未找到' });
  } catch (e) {
    const code = Number.isInteger(e.code) && e.code >= 400 && e.code < 600 ? e.code : 502;
    sendJson(res, code, { ok: false, error: e.message || '服务异常' });
  }
});

server.listen(cfg.port, cfg.host, () => {
  const mode = cfg.mock ? '模拟数据' : (cfg.account ? '账号已配置' : '未配置账号');
  console.log(`[niu-proxy] http://${cfg.host}:${cfg.port}/  上游 ${cfg.apiBase}  ${mode}`);
  if (cfg.host !== '127.0.0.1' && cfg.host !== 'localhost' && cfg.host !== '::1') {
    if (!cfg.apiKey) console.warn('[niu-proxy] 警告：对外监听且未设置 apiKey，任何能访问本服务的人都能读到你的车辆数据');
    if (!cfg.allowOrigin) console.warn('[niu-proxy] 提示：未设置 allowOrigin，跨源页面（如直接打开的 index.html）无法访问');
  }
});
