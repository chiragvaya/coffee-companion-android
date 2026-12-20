/* Coffee Companion core: runs entirely on the phone.
 * - Talks to the GaggiMate through the native bridge (window.Native): WebSocket + HTTP.
 * - Stores beans, ratings and tuning history on the phone.
 * - Exposes api(path, opts) with the same endpoints the UI expects.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------ native bridge
  const pending = {};
  let seq = 0;
  window.__nativeCb = function (id, ok, payload) {
    const p = pending[id];
    if (!p) return;
    delete pending[id];
    ok ? p.resolve(payload) : p.reject(new Error(payload || 'Native call failed'));
  };
  function native(method, args) {
    return new Promise((resolve, reject) => {
      const id = 'n' + (++seq);
      pending[id] = { resolve, reject };
      window.Native.call(id, method, JSON.stringify(args || {}));
    });
  }

  // ----------------------------------------------------------------- storage
  const DEFAULT_SETTINGS = {
    gaggimate_host: 'gaggimate.local', gaggimate_port: 80,
    anthropic_api_key: '', anthropic_model: 'claude-sonnet-5-5',
    auto_adjust: true, default_dose: 18,
  };
  let DB = null;
  function load() {
    if (DB) return DB;
    let raw = null;
    try { raw = window.Native.readStore(); } catch (e) { /* first run */ }
    DB = raw ? JSON.parse(raw) : {};
    DB.settings = Object.assign({}, DEFAULT_SETTINGS, DB.settings || {});
    DB.beans = DB.beans || [];
    DB.ratings = DB.ratings || {};
    DB.adjustments = DB.adjustments || [];
    DB.grinds = DB.grinds || {};
    DB.nextBeanId = DB.nextBeanId || 1;
    DB.nextAdjId = DB.nextAdjId || 1;
    return DB;
  }
  function save() { window.Native.writeStore(JSON.stringify(DB)); }
  const now = () => new Date().toISOString().slice(0, 19);

  // ------------------------------------------------------- families & rules
  const ROASTS = ['light', 'medium-light', 'medium', 'medium-dark', 'dark'];
  const PROCESSES = ['washed', 'natural', 'honey', 'anaerobic', 'wet-hulled', 'other'];
  const FAMILIES = {
    'light-washed': { title: 'Light, washed', temp: 97, ratio: 2.3, soak: 6, peak: 9.0, end: 6.0,
      why: 'Dense, bright beans: hotter, longer soak and a longer ratio to get past sourness.' },
    'light-fruity': { title: 'Light, natural / honey / anaerobic', temp: 95, ratio: 2.2, soak: 4, peak: 8.5, end: 5.5,
      why: "Fruit-forward beans: a touch cooler and gentler so they don't turn boozy or harsh." },
    'medium': { title: 'Medium', temp: 95, ratio: 2.1, soak: 4, peak: 9.0, end: 6.0,
      why: 'The all-rounder, close to the Universal profile.' },
    'medium-dark': { title: 'Medium-dark', temp: 93, ratio: 2.0, soak: 3, peak: 8.5, end: 6.0,
      why: 'Soluble beans: cooler and a shorter ratio to keep bitterness down.' },
    'dark': { title: 'Dark', temp: 90, ratio: 1.8, soak: 2, peak: 8.0, end: 5.0,
      why: 'Very soluble beans: cool, low pressure and short to avoid ashy bitterness.' },
    'decaf': { title: 'Decaf', temp: 93, ratio: 2.0, soak: 4, peak: 8.5, end: 6.0,
      why: 'Decaf extracts fast and fragile: moderate temperature and pressure.' },
  };
  const TASTES = { sour: 'Sour / sharp', bitter: 'Bitter / dry', thin: 'Thin / watery',
    heavy: 'Too strong / heavy', balanced: 'Balanced' };
  const TEMP_LIMIT = 3, RATIO_LIMIT = 0.4;
  const r2 = x => Math.round(x * 100) / 100;

  function pickFamily(b) {
    const roast = (b.roast || 'medium').toLowerCase();
    const proc = (b.process || 'other').toLowerCase();
    if (b.decaf) return ['decaf', 'Decaf'];
    if (roast === 'dark') return ['dark', 'Dark roast'];
    if (roast === 'medium-dark') return ['medium-dark', 'Medium-dark roast'];
    if (roast === 'light' || roast === 'medium-light') {
      if (['natural', 'honey', 'anaerobic'].includes(proc)) return ['light-fruity', 'Light roast, ' + proc + ' process'];
      return ['light-washed', 'Light roast, ' + proc + ' process'];
    }
    return ['medium', 'Medium roast'];
  }
  function restDays(b) {
    if (!b.roast_date) return null;
    const d = new Date(b.roast_date + 'T00:00:00');
    if (isNaN(d)) return null;
    const t = new Date(); t.setHours(0, 0, 0, 0);
    return Math.round((t - d) / 86400000);
  }
  function recipeFor(b) {
    const f = FAMILIES[b.family];
    const r = { temp: f.temp + (+b.temp_offset || 0), ratio: r2(f.ratio + (+b.ratio_offset || 0)),
      soak: f.soak, peak: f.peak, end: f.end, dose: +b.dose || 18, notes: [] };
    const days = restDays(b);
    if (days !== null && days < 7) { r.soak += 2; r.notes.push(`Roasted ${days} days ago: +2s soak while it's still degassing.`); }
    else if (days !== null && days > 35) { r.temp -= 1; r.notes.push(`Roasted ${days} days ago: 1 C cooler for an older bag.`); }
    r.temp = Math.max(85, Math.min(100, r.temp));
    r.yield = Math.round(r.dose * r.ratio * 10) / 10;
    return r;
  }
  function phase(name, kind, duration, temp, pump, targets, tr) {
    tr = tr || ['instant', 0];
    return { name, phase: kind, valve: 1, duration, temperature: temp,
      transition: { type: tr[0], target: 'time', duration: tr[1], adaptive: true }, pump, targets };
  }
  function buildProfile(b, r) {
    const t = r.temp, w = { type: 'volumetric', operator: 'gte', value: r.yield };
    return {
      label: ('Bean: ' + b.name).slice(0, 40), type: 'pro', utility: false, temperature: t,
      description: `[Coffee Companion] ${b.name}. ${r.dose}g in, ${r.yield}g out, ${t} C. Family: ${FAMILIES[b.family].title}.`,
      phases: [
        phase('Fill', 'preinfusion', 8, t, { target: 'pressure', pressure: 3, flow: 8 }, [{ type: 'pressure', operator: 'gte', value: 2.5 }]),
        phase('Soak', 'preinfusion', r.soak, t, { target: 'pressure', pressure: 3, flow: 0 }, [{ type: 'volumetric', operator: 'gte', value: 5 }], ['ease-out', 1]),
        phase('Ramp', 'brew', 4, t, { target: 'pressure', pressure: r.peak, flow: 4.5 }, [{ type: 'pressure', operator: 'gte', value: r.peak - 0.5 }, w], ['linear', 3]),
        phase('Peak', 'brew', 6, t, { target: 'pressure', pressure: r.peak, flow: 4.5 }, [w]),
        phase('Decline', 'brew', 21, t, { target: 'pressure', pressure: r.end, flow: 3.5 }, [w], ['linear', 12]),
      ],
    };
  }
  function adjust(b, taste) {
    const to = +b.temp_offset || 0, ro = +b.ratio_offset || 0;
    if (taste === 'sour') {
      if (to < TEMP_LIMIT) return [to + 1, ro, 'Sour: raised temperature by 1 C.'];
      if (ro < RATIO_LIMIT) return [to, r2(ro + 0.1), 'Sour and temperature already maxed: longer ratio (+0.1).'];
      return [to, ro, 'Sour but limits reached: grind finer instead.'];
    }
    if (taste === 'bitter') {
      if (to > -TEMP_LIMIT) return [to - 1, ro, 'Bitter: lowered temperature by 1 C.'];
      if (ro > -RATIO_LIMIT) return [to, r2(ro - 0.1), 'Bitter and temperature already at minimum: shorter ratio (-0.1).'];
      return [to, ro, 'Bitter but limits reached: grind coarser instead.'];
    }
    if (taste === 'thin') {
      if (ro > -RATIO_LIMIT) return [to, r2(ro - 0.1), 'Thin: shorter ratio (-0.1) for more body.'];
      return [to, ro, 'Thin but ratio limit reached: try a slightly bigger dose.'];
    }
    if (taste === 'heavy') {
      if (ro < RATIO_LIMIT) return [to, r2(ro + 0.1), 'Too strong: longer ratio (+0.1).'];
      return [to, ro, 'Too strong but ratio limit reached.'];
    }
    return [to, ro, 'Balanced: no change. This bean is dialed in.'];
  }
  function grindHint(d) {
    if (d == null) return null;
    if (d < 25) return `Shot ran fast (${Math.round(d)}s): grind a little finer, a letter or two on the micro ring first.`;
    if (d > 40) return `Shot ran slow (${Math.round(d)}s): grind a little coarser, a letter or two on the micro ring first.`;
    return `Shot time looks right (${Math.round(d)}s).`;
  }

  // ---------------------------------------------------------- machine calls
  function host() { const s = load().settings; return { host: s.gaggimate_host, port: +s.gaggimate_port || 80 }; }
  let rid = 0;
  async function wsRequest(msg, responseTp) {
    const m = Object.assign({}, msg, { rid: 'cc' + (++rid) + '_' + Date.now() });
    const raw = await native('ws', Object.assign(host(), { message: JSON.stringify(m), responseTp, rid: m.rid, timeoutMs: 8000 }));
    const d = JSON.parse(raw);
    if (d.error) throw new Error('Machine: ' + d.error);
    return d;
  }
  async function machineStatus() {
    const raw = await native('ws', Object.assign(host(), { message: '', responseTp: 'evt:status', rid: '', timeoutMs: 4000 }));
    return JSON.parse(raw);
  }
  const listProfiles = async () => (await wsRequest({ tp: 'req:profiles:list' }, 'res:profiles:list')).profiles || [];
  async function saveProfile(p) {
    const res = await wsRequest({ tp: 'req:profiles:save', profile: p }, 'res:profiles:save');
    let saved = res.profile || {};
    if (!saved.id) saved = (await listProfiles()).find(x => x.label === p.label) || saved;
    return saved;
  }
  async function httpBytes(path) {
    const h = host();
    const b64 = await native('get', { url: `http://${h.host}:${h.port}${path}`, timeoutMs: 8000 });
    const bin = atob(b64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new DataView(u8.buffer);
  }

  // ---------------------------------------------------------------- parsers
  function cstr(dv, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) { const c = dv.getUint8(off + i); if (!c) break; s += String.fromCharCode(c); }
    try { return decodeURIComponent(escape(s)); } catch { return s; }
  }
  function parseIndex(dv) {
    if (dv.byteLength < 32 || dv.getUint32(0, true) !== 0x58444953) throw new Error('Unexpected shot index format');
    const esize = dv.getUint16(6, true), count = dv.getUint32(8, true), out = [];
    for (let i = 0; i < count; i++) {
      const o = 32 + i * esize;
      if (o + esize > dv.byteLength) break;
      const flags = dv.getUint8(o + 15);
      if (flags & 0x02) continue;
      const dur = dv.getUint32(o + 8, true), vol = dv.getUint16(o + 12, true);
      out.push({ id: dv.getUint32(o, true), timestamp: dv.getUint32(o + 4, true),
        duration: dur > 1000 ? Math.round(dur / 100) / 10 : dur, volume: vol ? vol / 10 : null,
        profile_id: cstr(dv, o + 16, 32), profile_name: cstr(dv, o + 48, 48) });
    }
    return out.sort((a, b) => b.timestamp - a.timestamp);
  }
  const FIELDS = { 1: ['target_temp', 10], 2: ['temp', 10], 3: ['target_pressure', 10], 4: ['pressure', 10],
    5: ['pump_flow', 100, 1], 6: ['target_flow', 100, 1], 7: ['puck_flow', 100, 1], 8: ['weight_flow', 100, 1],
    9: ['weight', 10], 10: ['est_weight', 10], 11: ['resistance', 100], 12: ['sys', 1], 13: ['pumped', 10] };
  function parseSlog(dv) {
    if (dv.byteLength < 24 || dv.getUint32(0, true) !== 0x544F4853) throw new Error('Shot file is empty or still being written');
    const ver = dv.getUint8(4), rsize = dv.getUint8(5);
    let hsize = dv.getUint16(6, true);
    const interval = dv.getUint16(8, true), mask = dv.getUint32(12, true), count = dv.getUint32(16, true);
    const duration = dv.getUint32(20, true), ts = dv.getUint32(24, true);
    const bits = []; for (let b = 0; b < 32; b++) if (mask & (1 << b)) bits.push(b);
    const legacy6 = ver === 6 && rsize === 26 && mask === 0x1FFF, wide = ver >= 6 && !legacy6;
    const rec = rsize || (2 * bits.length + (wide ? 2 : 0));
    if (!hsize) hsize = ver <= 4 ? 128 : 512;
    const phases = [];
    if (ver >= 5 && dv.byteLength > 460) {
      const n = Math.min(dv.getUint8(458), 12);
      for (let i = 0; i < n; i++) { const o = 110 + 29 * i; phases.push({ sample: dv.getUint16(o, true), name: cstr(dv, o + 4, 25) }); }
    }
    const samples = [];
    for (let i = 0; i < count; i++) {
      const o = hsize + i * rec; if (o + rec > dv.byteLength) break;
      const s = {}; let p = o;
      for (const b of bits) {
        if (b === 0) { if (wide) { s.t = dv.getUint32(p, true) / 1000; p += 4; } else { s.t = dv.getUint16(p, true) * interval / 1000; p += 2; } continue; }
        const f = FIELDS[b] || ['f' + b, 1];
        const raw = f[2] ? dv.getInt16(p, true) : dv.getUint16(p, true); p += 2;
        s[f[0]] = f[1] === 1 ? raw : raw / f[1];
      }
      if (s.t == null) s.t = i * interval / 1000;
      samples.push(s);
    }
    phases.forEach(ph => { ph.t = samples[ph.sample] ? samples[ph.sample].t : null; });
    const fw = dv.byteLength >= 110 ? dv.getUint16(108, true) : 0;
    return { profile_id: cstr(dv, 28, 32), profile_name: cstr(dv, 60, 48), timestamp: ts,
      duration: duration > 1000 ? duration / 1000 : duration, final_weight: fw ? fw / 10 : null, phases, samples };
  }
  function shotStats(shot) {
    const S = shot.samples; if (!S.length) return {};
    const temps = S.filter(x => (x.pressure || 0) >= 6 && x.temp != null).map(x => x.temp);
    const allT = S.filter(x => x.temp != null).map(x => x.temp);
    const ws = S.filter(x => x.weight != null).map(x => x.weight);
    const drip = S.find(x => (x.weight || 0) >= 1);
    const r1 = x => Math.round(x * 10) / 10;
    return { duration: r1(S[S.length - 1].t),
      yield: shot.final_weight || (ws.length ? r1(Math.max(...ws)) : null),
      first_drip: drip ? r1(drip.t) : null,
      peak_pressure: r1(Math.max(...S.map(x => x.pressure || 0))),
      avg_brew_temp: temps.length ? r1(temps.reduce((a, b) => a + b, 0) / temps.length) : null,
      min_temp: allT.length ? r1(Math.min(...allT)) : null };
  }

  // ------------------------------------------------------------- bean logic
  const BEAN_FIELDS = ['name', 'roaster', 'origin', 'region', 'process', 'roast', 'roast_date', 'decaf', 'varietal', 'altitude', 'tasting_notes', 'dose', 'grind_macro', 'grind_micro'];
  function beanView(b) {
    if (!b) return null;
    const f = FAMILIES[b.family] || {};
    return Object.assign({}, b, { recipe: recipeFor(b), family_title: f.title, family_why: f.why, rest_days: restDays(b) });
  }
  async function pushProfile(b, select) {
    const prof = buildProfile(b, recipeFor(b));
    let existing = null;
    if (b.machine_profile_id) existing = (await listProfiles()).find(p => p.id === b.machine_profile_id);
    if (existing) prof.id = existing.id;
    const saved = await saveProfile(prof);
    if (!saved.id) throw new Error('Machine did not return a profile id');
    if (!existing) { try { await wsRequest({ tp: 'req:profiles:favorite', id: saved.id }, 'res:profiles:favorite'); } catch (e) { /* optional */ } }
    if (select) await wsRequest({ tp: 'req:profiles:select', id: saved.id }, 'res:profiles:select');
    b.machine_profile_id = saved.id; save();
    return saved.id;
  }
  const findBean = id => load().beans.find(b => b.id === +id);

  async function createBean(data) {
    const db = load(), s = db.settings;
    const b = {};
    BEAN_FIELDS.forEach(k => b[k] = data[k] ?? null);
    if (!(b.name || '').trim()) throw new Error('Give the bean a name');
    b.name = b.name.trim(); b.decaf = data.decaf ? 1 : 0; b.dose = +b.dose || +s.default_dose || 18;
    let [fam, reason] = pickFamily(b);
    if (FAMILIES[data.family]) { fam = data.family; reason = 'Chosen manually'; }
    Object.assign(b, { id: db.nextBeanId++, family: fam, family_reason: reason, temp_offset: 0, ratio_offset: 0,
      active: 1, machine_profile_id: null, created_at: now(), updated_at: now() });
    db.beans.push(b); save();
    let warning = null;
    try { await pushProfile(b, data.select !== false); }
    catch (e) { warning = `Saved, but couldn't reach the machine (${e.message}). Tap 'Load on machine' when it's on.`; }
    return { bean: beanView(b), warning };
  }
  async function updateBean(id, data) {
    const b = findBean(id); if (!b) throw new Error('Bean not found');
    BEAN_FIELDS.concat(['temp_offset', 'ratio_offset', 'active']).forEach(k => { if (k in data) b[k] = data[k]; });
    if (FAMILIES[data.family]) { b.family = data.family; b.family_reason = 'Chosen manually'; }
    else if ('family' in data || (['roast', 'process', 'decaf'].some(k => k in data) && b.family_reason !== 'Chosen manually')) {
      [b.family, b.family_reason] = pickFamily(b);
    }
    b.decaf = b.decaf ? 1 : 0; b.updated_at = now(); save();
    let warning = null;
    if (b.active) { try { await pushProfile(b); } catch (e) { warning = `Saved, but couldn't update the machine (${e.message}).`; } }
    return { bean: beanView(b), warning };
  }

  // ------------------------------------------------------------ shot logic
  async function listShots(limit) {
    const shots = parseIndex(await httpBytes(`/api/history/recent.bin?limit=${Math.max(1, Math.min(50, limit || 30))}`));
    const db = load();
    for (const s of shots) {
      const b = db.beans.find(x => x.machine_profile_id && x.machine_profile_id === s.profile_id);
      s.bean = b ? { id: b.id, name: b.name } : null;
      s.taste = (db.ratings[s.id] || {}).taste || null;
      const g = db.grinds[s.id]; s.grind = g ? String(g.macro) + (g.micro || '') : null;
    }
    return shots;
  }
  async function getShot(id) {
    const shot = parseSlog(await httpBytes('/api/history/' + String(id).padStart(6, '0') + '.slog'));
    const st = shotStats(shot), db = load();
    const bean = db.beans.find(b => b.machine_profile_id && b.machine_profile_id === shot.profile_id) || null;
    const hints = [];
    const gh = grindHint(st.duration); if (gh) hints.push(gh);
    if (bean) { const target = recipeFor(bean).yield;
      if (st.yield && Math.abs(st.yield - target) > 3) hints.push(`Yield ${st.yield}g vs target ${target}g: check the scale was on and tared.`); }
    if (st.min_temp && st.min_temp < 88) hints.push(`Temperature dipped to ${st.min_temp} C during the shot.`);
    return { id: +id, profile_name: shot.profile_name, timestamp: shot.timestamp, phases: shot.phases,
      samples: shot.samples.filter((x, i) => i % 2 === 0 || i === shot.samples.length - 1),
      stats: st, hints, bean: beanView(bean), rating: db.ratings[id] || null, grind: db.grinds[id] || null,
      adjustment: db.adjustments.find(a => a.shot_id === +id) || null };
  }
  async function rateShot(id, data) {
    if (!TASTES[data.taste]) throw new Error('Unknown taste');
    const db = load(); id = +id;
    db.ratings[id] = { shot_id: id, bean_id: data.bean_id || null, taste: data.taste, note: (data.note || '').trim(), created_at: now() };
    save();
    const already = db.adjustments.some(a => a.shot_id === id);
    const b = data.bean_id ? findBean(data.bean_id) : null;
    const res = { taste: data.taste, change: null, warning: null };
    if (already) { res.change = 'This shot already adjusted the recipe once; rating updated only.'; return res; }
    if (!b || !db.settings.auto_adjust) return res;
    const [to, ro, text] = adjust(b, data.taste);
    db.adjustments.push({ id: db.nextAdjId++, bean_id: b.id, shot_id: id, taste: data.taste, change_text: text,
      temp_offset: to, ratio_offset: ro, created_at: now() });
    save();
    res.change = text;
    if (to !== (+b.temp_offset || 0) || ro !== (+b.ratio_offset || 0)) {
      const u = await updateBean(b.id, { temp_offset: to, ratio_offset: ro });
      res.warning = u.warning; res.recipe = u.bean.recipe;
    }
    return res;
  }

  // --------------------------------------------------------- label reading
  const LABEL_PROMPT = `Read this coffee bag label and return ONLY a JSON object with these keys
(use null when the label doesn't say):
name (short name for the coffee, e.g. "Kenya Gichathaini"), roaster, origin (country),
region, process (one of: washed, natural, honey, anaerobic, wet-hulled, other),
roast (one of: light, medium-light, medium, medium-dark, dark; infer from words like
"filter", "omni", "espresso roast" if needed), roast_date (YYYY-MM-DD), decaf (true/false),
varietal, altitude, tasting_notes (comma-separated).`;
  async function readLabel(image, mediaType) {
    const s = load().settings;
    if (!s.anthropic_api_key) throw new Error('Add your Anthropic API key in Settings to read labels');
    const body = { model: s.anthropic_model || DEFAULT_SETTINGS.anthropic_model, max_tokens: 600,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: image } },
        { type: 'text', text: LABEL_PROMPT + '\nToday is ' + new Date().toISOString().slice(0, 10) + '.' }] }] };
    const raw = await native('post', { url: 'https://api.anthropic.com/v1/messages', timeoutMs: 60000, body: JSON.stringify(body),
      headers: { 'x-api-key': s.anthropic_api_key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' } });
    const res = JSON.parse(raw);
    if (res.error) throw new Error('Label reading failed: ' + (res.error.message || res.error.type));
    const text = (res.content || []).map(c => c.text || '').join('');
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("Couldn't read the label, try a sharper photo");
    const f = JSON.parse(m[0]), out = {};
    for (const [k, v] of Object.entries(f)) if (v !== null && v !== '') out[k] = v;
    return out;
  }

  // ------------------------------------------------------------- api shim
  window.api = async function (path, opts) {
    opts = opts || {};
    const method = opts.method || 'GET', body = opts.body || {};
    const [p, qs] = path.split('?');
    const q = Object.fromEntries(new URLSearchParams(qs || ''));
    const parts = p.split('/');
    const db = load();
    if (p === 'meta') return { families: FAMILIES, tastes: TASTES, roasts: ROASTS, processes: PROCESSES };
    if (p === 'settings') {
      if (method === 'POST') { for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in body) db.settings[k] = body[k]; save(); }
      return Object.assign({}, db.settings, { anthropic_api_key: db.settings.anthropic_api_key ? 'set' : '' });
    }
    if (p === 'status') {
      const st = await machineStatus();
      return { online: true, profile: st.p, profile_id: st.puid,
        scale: !!st.sca || st.scaleSource === 'bluetooth', scale_battery: st.sbat, mode: st.m };
    }
    if (p === 'beans') {
      if (method === 'POST') return createBean(body);
      return db.beans.filter(b => q.all === '1' || b.active)
        .sort((a, b) => (b.active - a.active) || (b.created_at > a.created_at ? 1 : -1)).map(beanView);
    }
    if (parts[0] === 'beans') {
      const id = +parts[1], b = findBean(id);
      if (!b) throw new Error('Bean not found');
      if (parts.length === 2 && method === 'GET')
        return Object.assign(beanView(b), { adjustments: db.adjustments.filter(a => a.bean_id === id).reverse(),
          grind_log: Object.values(db.grinds).filter(g => g.bean_id === id).sort((x, y) => y.shot_id - x.shot_id)
            .map(g => Object.assign({}, g, { taste: (db.ratings[g.shot_id] || {}).taste || null })) });
      if (parts.length === 2 && method === 'PUT') return updateBean(id, body);
      if (parts[2] === 'use') { b.active = 1; save(); return { ok: true, profile_id: await pushProfile(b, true) }; }
      if (parts[2] === 'finish') {
        if (body.remove_from_machine && b.machine_profile_id)
          await wsRequest({ tp: 'req:profiles:delete', id: b.machine_profile_id }, 'res:profiles:delete');
        b.active = 0; save(); return { ok: true };
      }
    }
    if (p === 'shots') return listShots(+q.limit || 30);
    if (parts[0] === 'shots' && parts[2] === 'grind') {
      const sid = +parts[1], macro = parseInt(body.macro) || null, micro = body.micro || null;
      if (!macro) throw new Error('Pick the macro setting');
      db.grinds[sid] = { shot_id: sid, bean_id: body.bean_id || null, macro, micro,
        duration: body.duration ?? null, yield: body.yield ?? null, created_at: now() };
      const gb = body.bean_id ? findBean(body.bean_id) : null;
      if (gb) { gb.grind_macro = macro; gb.grind_micro = micro; gb.updated_at = now(); }
      save();
      return { ok: true };
    }
    if (parts[0] === 'shots') {
      if (parts.length === 2) return getShot(parts[1]);
      if (parts[2] === 'rate') return rateShot(parts[1], body);
    }
    if (p === 'label') return readLabel(body.image, body.media_type);
    throw new Error('Unknown action ' + path);
  };

  // exported for tests
  window.CC = { parseIndex, parseSlog, pickFamily, recipeFor, buildProfile, adjust };
})();
