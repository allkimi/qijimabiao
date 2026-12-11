/* 小牛云端中转 · Cloudflare Worker 版
   与 server/niu-proxy.js 同一套只读接口，配置改用 Worker 变量与密钥：
   密钥（wrangler secret put，不要写进 wrangler.toml）：NIU_ACCOUNT / NIU_PASSWORD / API_KEY
   变量（wrangler.toml [vars]）：NIU_MOCK / NIU_SN / NIU_COUNTRY / ALLOW_ORIGIN / MIN_INTERVAL /
                                TOKEN_TTL / NIU_LOGIN_BASE / NIU_LOGIN_PATH / NIU_API_BASE / NIU_APP_ID / NIU_UA
   网页由 [assets] 静态资源托管，/api/* 走本 Worker。 */

/* 小牛 App 现行接口：OAuth2 令牌（密码传 MD5）+ app_id；国内账号走 account.niu.com / app-api.niu.com */
const APP_ID = 'niu_ktdrr960';
const APP_UA = 'manager/4.10.4 (android; IN2020 11);lang=zh-CN;clientIdentifier=Domestic;timezone=Asia/Shanghai;model=IN2020;deviceName=IN2020;ostype=android';
const TRACK_UA = 'manager/1.0.0 (identifier);clientIdentifier=Domestic';
const CACHE_ORIGIN = 'https://niu-cache.internal';
const CACHE_KEEP = 21600;    // 缓存条目在 Cache API 里的存活秒数（取最长的那个 TTL）
const STALE_OK = 300000;     // 上游出错时最多退回 5 分钟内的旧值
/* 各上游接口的缓存时长（秒）：只有 index_info 跟着页面刷新，其余都是慢变量 */
const TTL = { list: 600, bat: 60, tally: 60, detail: 21600, trips: 120, health: 1800 };

/* Worker 里没有 Node crypto，登录要用的 MD5 只能自己实现 */
function md5(str) {
  const bytes = new TextEncoder().encode(String(str));
  const K = new Int32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  const buf = new Uint8Array(((bytes.length + 8) >> 6 << 6) + 64);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  const bitLen = bytes.length * 8;
  dv.setUint32(buf.length - 8, bitLen >>> 0, true);
  dv.setUint32(buf.length - 4, Math.floor(bitLen / 4294967296), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Int32Array(16);
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getInt32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + K[i] + M[g]) | 0;
      A = D; D = C; C = B;
      const r = S[i];
      B = (B + ((F << r) | (F >>> (32 - r)))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  out.setInt32(0, a0, true); out.setInt32(4, b0, true); out.setInt32(8, c0, true); out.setInt32(12, d0, true);
  return Array.from(new Uint8Array(out.buffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/* Cache API 在本 isolate 内不可用时（本地 Node 调试）退回内存 Map */
const CACHE = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
const memCache = new Map();
const inflight = new Map();

class HttpError extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}
class UpstreamError extends Error {
  constructor(status, desc) { super(`小牛接口 status=${status} ${desc || ''}`.trim()); this.status = status; this.desc = desc || ''; }
}

const num = v => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const ts = v => { const n = num(v); if (n === null) return null; return n < 1e12 ? n * 1000 : n; };
const pick = (o, ...ks) => { for (const k of ks) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return null; };
const is1 = v => v === 1 || v === '1' || v === true;
const boolOf = v => v === true || v === 1 || v === '1' || v === 'true';

function timingSafeEq(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

function readConfig(env) {
  const s = (k, d) => (env && env[k] !== undefined && env[k] !== '' ? String(env[k]) : d);
  const flag = v => v === true || v === 1 || ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
  return {
    account: s('NIU_ACCOUNT', ''),
    password: s('NIU_PASSWORD', ''),
    countryCode: s('NIU_COUNTRY', ''),
    sn: s('NIU_SN', ''),
    mock: flag(env && env.NIU_MOCK),
    apiKey: s('API_KEY', ''),
    allowOrigin: s('ALLOW_ORIGIN', ''),
    minInterval: Number(s('MIN_INTERVAL', '5')) * 1000,
    tokenTtl: Number(s('TOKEN_TTL', '1800')) * 1000,
    loginBase: s('NIU_LOGIN_BASE', 'https://account.niu.com').replace(/\/+$/, ''),
    loginPath: s('NIU_LOGIN_PATH', '/v3/api/oauth2/token'),
    apiBase: s('NIU_API_BASE', 'https://app-api.niu.com').replace(/\/+$/, ''),
    appId: s('NIU_APP_ID', APP_ID),
    userAgent: s('NIU_UA', APP_UA)
  };
}

function createRelay(env) {
  const cfg = readConfig(env);

  /* ---------- 缓存 ---------- */
  const cacheKey = key => CACHE_ORIGIN + '/' + encodeURIComponent(key);
  async function cacheGet(key) {
    try {
      if (CACHE) {
        const r = await CACHE.match(cacheKey(key));
        return r ? await r.json() : null;
      }
      const e = memCache.get(key);
      return e && Date.now() - e.t < CACHE_KEEP * 1000 ? e : null;
    } catch (e) { return null; }
  }
  async function cachePut(key, entry) {
    try {
      if (CACHE) {
        await CACHE.put(cacheKey(key), new Response(JSON.stringify(entry), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + CACHE_KEEP }
        }));
      } else {
        memCache.set(key, entry);
      }
    } catch (e) {}
  }
  async function cacheDel(key) {
    try { if (CACHE) await CACHE.delete(cacheKey(key)); else memCache.delete(key); } catch (e) {}
  }

  /* 命中新鲜值直接返回；否则重取，上游出错时退回 5 分钟内的旧值 */
  async function cached(key, fn, sec) {
    const ms = sec ? sec * 1000 : cfg.minInterval;
    const hit = await cacheGet(key);
    if (hit && Date.now() - hit.t < ms) return hit.v;
    const running = inflight.get(key);
    if (running) return running;
    const job = (async () => {
      try {
        const v = await fn();
        await cachePut(key, { t: Date.now(), v });
        return v;
      } catch (e) {
        if (hit && Date.now() - hit.t < STALE_OK) return hit.v;
        throw e;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, job);
    return job;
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

  let loginBlockedUntil = 0;

  async function login() {
    if (cfg.mock) return 'mock';
    if (!cfg.account || !cfg.password) throw new HttpError(400, '未配置小牛账号');
    const running = inflight.get('login');
    if (running) return running;
    const job = (async () => {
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
      const exp = num(tk.token_expires_in) ? Date.now() + Math.max(60, num(tk.token_expires_in) - 60) * 1000 : 0;
      await cachePut('token', { t: Date.now(), v: t, exp });
      return t;
    })();
    inflight.set('login', job);
    try { return await job; } finally { inflight.delete('login'); }
  }

  async function getToken(force) {
    if (cfg.mock) return 'mock';
    if (!force) {
      const hit = await cacheGet('token');
      if (hit && Date.now() - hit.t < cfg.tokenTtl && (!hit.exp || Date.now() < hit.exp)) return hit.v;
    }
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
        await cacheDel('token');
        tok = await getToken(true);
        return await call(url, method, body, tok, opts);
      }
      throw e;
    }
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

  /* ---------- HTTP ---------- */
  function json(code, obj, extraHeaders) {
    return new Response(JSON.stringify(obj), {
      status: code,
      headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extraHeaders || {})
    });
  }

  function corsHeaders(request) {
    const h = { Vary: 'Origin' };
    if (!cfg.allowOrigin) return h;
    const origin = request.headers.get('Origin') || '';
    if (cfg.allowOrigin === '*' || origin === cfg.allowOrigin) h['Access-Control-Allow-Origin'] = cfg.allowOrigin;
    h['Access-Control-Allow-Headers'] = 'X-API-Key, Content-Type';
    h['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    return h;
  }

  function authorized(request, u) {
    if (!cfg.apiKey) return true;
    const h = request.headers.get('x-api-key') || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    return timingSafeEq(h, cfg.apiKey) || timingSafeEq(u.searchParams.get('key'), cfg.apiKey);
  }

  /* 没指定车辆时取 App 里标记为默认的那辆 */
  const pickSn = (list, wanted) => wanted || ((list.find(v => v.isDefault) || list[0] || {}).sn) || '';

  async function handleApi(request, u, cors) {
    if (!authorized(request, u)) return json(401, { ok: false, error: 'API Key 无效' }, cors);
    if (request.method !== 'GET') return json(405, { ok: false, error: '本服务只读' }, cors);
    const configured = cfg.mock || !!(cfg.account && cfg.password);
    const sn = u.searchParams.get('sn') || cfg.sn;

    if (u.pathname === '/api/status') {
      let vehicles = [];
      if (configured) { try { vehicles = await cached('list', vehicleList, TTL.list); } catch (e) {} }
      const tok = cfg.mock ? null : await cacheGet('token');
      return json(200, { ok: true, configured, mock: cfg.mock, authed: !!tok, apiBase: cfg.apiBase, sn: cfg.sn, vehicles }, cors);
    }

    if (u.pathname === '/api/vehicle') {
      if (!configured) return json(400, { ok: false, error: '未配置小牛账号' }, cors);
      if (cfg.mock) return json(200, { ok: true, data: mockVehicle() }, cors);
      const list = await cached('list', vehicleList, TTL.list).catch(() => []);
      const target = pickSn(list, sn);
      if (!target) return json(404, { ok: false, error: '账号下没有车辆' }, cors);
      const data = await cached('veh:' + target, () => fetchVehicle(target, list));
      return json(200, { ok: true, data }, cors);
    }

    if (u.pathname === '/api/trips') {
      if (!configured) return json(400, { ok: false, error: '未配置小牛账号' }, cors);
      const list = cfg.mock ? [] : await cached('list', vehicleList, TTL.list).catch(() => []);
      const target = pickSn(list, sn) || MOCK_SN;
      const limit = Math.max(1, Math.min(50, Number(u.searchParams.get('limit')) || 10));
      const data = await cached('trips:' + target + ':' + limit, () => fetchTrips(target, limit), TTL.trips);
      return json(200, { ok: true, data }, cors);
    }

    if (u.pathname === '/api/health') {
      if (!configured) return json(400, { ok: false, error: '未配置小牛账号' }, cors);
      const list = cfg.mock ? [] : await cached('list', vehicleList, TTL.list).catch(() => []);
      const target = pickSn(list, sn) || MOCK_SN;
      const data = await cached('health:' + target, () => fetchHealth(target), TTL.health);
      return json(200, { ok: true, data }, cors);
    }

    if (u.pathname === '/api/weather') {
      const la = Number(u.searchParams.get('lat')), lo = Number(u.searchParams.get('lng'));
      if (!Number.isFinite(la) || !Number.isFinite(lo)) return json(400, { ok: false, error: '缺少经纬度' }, cors);
      const data = await cached('wx:' + la.toFixed(2) + ',' + lo.toFixed(2), () => fetchWeather(la, lo));
      return json(200, { ok: true, data }, cors);
    }

    return json(404, { ok: false, error: '未知接口' }, cors);
  }

  async function handle(request) {
    const u = new URL(request.url);
    const cors = corsHeaders(request);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (u.pathname.startsWith('/api/')) return await handleApi(request, u, cors);
      if (u.pathname === '/favicon.ico') return new Response(null, { status: 204 });
      if (request.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html') && env && env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return json(404, { ok: false, error: '未找到' }, cors);
    } catch (e) {
      const code = Number.isInteger(e.code) && e.code >= 400 && e.code < 600 ? e.code : 502;
      return json(code, { ok: false, error: e.message || '服务异常' }, cors);
    }
  }

  return { handle, cfg };
}

export default {
  async fetch(request, env) {
    return createRelay(env).handle(request);
  }
};
