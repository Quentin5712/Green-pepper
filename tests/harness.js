'use strict';
// Mini-simulateur : faux modèles MongoDB en mémoire + faux axios / express, pour tester la VRAIE logique du projet
// sans base de données ni Internet.   Lancer :  node tests/backend.test.js
const Module = require('module'); const path = require('path');
const ROOT = path.join(__dirname, '..') + '/';
const orig = Module._load;
const log = { info: [], warn: [], error: [] };
const stubs = { settingsDoc: null };
let seq = 1; const newId = () => (seq++).toString(16).padStart(24, '0');

const valsOf = (doc, k) => k.split('.').reduce((cur, p) => cur.flatMap(x => x == null ? [] : (Array.isArray(x[p]) ? x[p] : [x[p]])), [doc]);
function matches(doc, q) {
  return Object.entries(q).every(([k, v]) => {
    if (k === '$or') return v.some(s => matches(doc, s));
    if (k.includes('.')) return valsOf(doc, k).some(val => cond(val, v));
    return cond(doc[k], v);
  });
}
function cond(val, v) {
    {
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      return Object.entries(v).every(([op, a]) => {
        if (op === '$in') return a.map(String).includes(String(val));
        if (op === '$ne') return a === null ? (val !== undefined && val !== null) : String(val) !== String(a);
        if (op === '$exists') return a ? val !== undefined : val === undefined;
        if (op === '$gte') return val >= a; if (op === '$lt') return val < a; if (op === '$gt') return val > a;
        throw new Error('opérateur non géré ' + op);
      });
    }
    return String(val) === String(v);
    }
}
function applyUpdate(d, u) {
  for (const [k, v] of Object.entries(u.$set || {})) { if (k.includes('.')) { const [a, b] = k.split('.'); d[a] = d[a] || {}; d[a][b] = v; } else d[k] = v; }
  for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v;
  if (!u.$set && !u.$inc) Object.assign(d, u);
}
const chain = val => { const p = Promise.resolve(val); ['select', 'lean', 'limit', 'sort', 'skip'].forEach(m => p[m] = () => p); p.distinct = f => Promise.resolve((val || []).map(d => d[f])); return p; };
function fakeModel(defaults = () => ({})) {
  const store = [];
  const M = {
    store, seed(d) { const doc = { _id: newId(), ...defaults(), ...d }; Object.defineProperty(doc, 'save', { value: async () => doc, enumerable: false }); store.push(doc); return doc; },
    create: async d => M.seed(d),
    findById: id => chain(store.find(x => String(x._id) === String(id)) || null),
    findOne: q => chain(store.find(x => matches(x, q)) || null),
    find: q => chain(store.filter(x => matches(x, q || {}))),
    exists: async q => store.some(x => matches(x, q)),
    countDocuments: async q => store.filter(x => matches(x, q || {})).length,
    updateOne: async (q, u) => { const d = store.find(x => matches(x, q)); if (d) applyUpdate(d, u); return { modifiedCount: d ? 1 : 0 }; },
    updateMany: async (q, u) => { const ds = store.filter(x => matches(x, q)); ds.forEach(d => applyUpdate(d, u)); return { modifiedCount: ds.length }; },
    findOneAndUpdate: async (q, u, o = {}) => { let d = store.find(x => matches(x, q)); if (!d && o.upsert) { d = { _id: newId(), ...defaults(), ...Object.fromEntries(Object.entries(q).filter(([k, v]) => typeof v !== 'object')) }; store.push(d); } if (!d) return null; const before = JSON.parse(JSON.stringify(d)); applyUpdate(d, u); d.updatedAt = new Date(); return o.new === false ? before : d; },
    findByIdAndUpdate: async (id, u, o = {}) => M.findOneAndUpdate({ _id: id }, u, o),
    deleteMany: async () => ({}), deleteOne: async () => ({}),
    aggregate: async pipe => { let docs = store.slice(); const out = {};
      for (const st of pipe) { if (st.$match) docs = docs.filter(d => matches(d, st.$match));
        if (st.$group) { const key = typeof st.$group._id === 'string' ? st.$group._id.slice(1) : null; const specs = Object.entries(st.$group).filter(([k]) => k !== '_id');
          docs.forEach(d => { const k = key ? d[key] : 'all'; out[k] = out[k] || { _id: key ? k : null, _c: 0 }; out[k]._c++;
            specs.forEach(([name, s]) => { if ('$sum' in s) out[k][name] = (out[k][name] || 0) + (typeof s.$sum === 'number' ? s.$sum : (d[s.$sum.slice(1)] || 0)); if ('$avg' in s) { out[k]['_s' + name] = (out[k]['_s' + name] || 0) + d[s.$avg.slice(1)]; out[k][name] = out[k]['_s' + name] / out[k]._c; } }); }); } }
      return Object.values(out).map(o => { const r = { ...o }; delete r._c; Object.keys(r).filter(k => k.startsWith('_s')).forEach(k => delete r[k]); return r; }); },
    getMain: async () => M.store.find(x => x.key === 'main') || stubs.settingsDoc || null,
  };
  return M;
}
const models = {
  Order: fakeModel(() => ({ status: 'PENDING', payoutStatus: 'NONE', deliveryStatus: 'NONE', payoutAttempts: 0, photo_livraison: null, items: [], orderType: 'physical', finalAmount: 0, paymentMethod: 'MOMO', createdAt: new Date() })),
  Product: fakeModel(() => ({ stock: 100, reserved: 0, isActive: true, isDeleted: false, type: 'physical', discount: 0 })),
  User: fakeModel(() => ({ isDeleted: false, isBanned: false })), AuditLog: fakeModel(), Cart: fakeModel(), Settings: fakeModel(), Image: fakeModel(), Shop: fakeModel(), TransactionLog: fakeModel(), Message: fakeModel(), Notification: fakeModel(), Avis: fakeModel(() => ({ status: 'PUBLISHED', createdAt: new Date() })),
};
const pfa = models.Product.findOneAndUpdate; models.Product.findOneAndUpdate = async (q, u, o) => { const d = await pfa(q, u, o); if (d) d.finalPrice = d.finalPrice || d.price; return d; };
const calls = { notify: [], invoice: 0, axios: [] };
stubs.axios = { handlers: {}, get: async (url, cfg) => { calls.axios.push(['GET', url, cfg]); return stubs.axios.handlers.get(url, cfg); }, post: async (url, body, cfg) => { calls.axios.push(['POST', url, body, cfg]); return stubs.axios.handlers.post(url, body, cfg); } };
const routerStub = () => { const r = { routes: {} }; ['get', 'post', 'put', 'delete', 'use'].forEach(m => r[m] = (p, ...h) => { r.routes[m.toUpperCase() + ' ' + p] = h; return r; }); return r; };

Module._load = function (req, ...a) {
  if (req === 'axios') return stubs.axios;
  if (req === 'express') return { Router: routerStub };
  if (req === 'express-rate-limit') return () => (q, s, n) => n();
  if (req === 'bcryptjs') return { hash: async x => 'h:' + x, compare: async () => true };
  if (req === 'jsonwebtoken') return { sign: () => 'jwt', verify: () => ({}) };
  const m = req.match(/models\/(\w+)$/); if (m && models[m[1]]) return models[m[1]];
  if (/(^|\/)logger$/.test(req)) return { info: x => log.info.push(x), warn: x => log.warn.push(x), error: x => log.error.push(x) };
  if (/(^|\/)notify$/.test(req)) return { notifyUser: async (...x) => { calls.notify.push(x); } };
  if (/(^|\/)invoice$/.test(req)) return { generateInvoice: async () => { calls.invoice++; } };
  if (req.endsWith('middlewares/auth')) return { authIfPresent: (q, s, n) => n(), verifyToken: (q, s, n) => n(), verifyMerchant: (q, s, n) => n(), verifyAdmin: (q, s, n) => n() };
  if (req.endsWith('middlewares/rateLimiters')) return { pay: (q, s, n) => n(), upload: (q, s, n) => n() };
  if (req.endsWith('middlewares/upload')) return (q, s, n) => n();
  return orig.call(this, req, ...a);
};
const res = () => { const r = { code: 200, body: null, h: {}, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; }, end() { return r; }, set(h) { Object.assign(r.h, h); return r; }, send(b) { r.sent = b; return r; } }; return r; };
const mkReq = (o = {}) => { const headers = o.headers || {}; return { body: {}, query: {}, params: {}, user: undefined, ip: '9.9.9.9', headers, protocol: 'https', get: h => (h.toLowerCase() === 'host' ? 'shop.exemple.org' : headers[h.toLowerCase()]), ...o }; };
const call = async (router, key, req) => { const h = router.routes[key]; if (!h) throw new Error('route absente : ' + key); const r = res(); await h[h.length - 1](req, r); return r; };
let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? '✅ ' : '❌ ') + label + (cond ? '' : '   ' + extra)); };
const reset = () => { Object.values(models).forEach(m => m.store.length = 0); calls.notify.length = 0; calls.axios.length = 0; calls.invoice = 0; Object.keys(log).forEach(k => log[k].length = 0); stubs.settingsDoc = null; stubs.axios.handlers = {}; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
module.exports = { ROOT, models, stubs, calls, log, res, mkReq, call, ok, reset, sleep, summary: () => { console.log(`\n${pass} réussis, ${fail} échoués`); process.exitCode = fail ? 1 : 0; }, load: p => require(ROOT + p), newId };
