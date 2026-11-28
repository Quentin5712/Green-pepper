'use strict';
// Limites d'un paiement (en FCFA) : DÉCIDÉES PAR L'ADMIN (Admin > Paiement), stockées en base, effet immédiat.
// Repli : MIN_PAYMENT_AMOUNT / MAX_PAYMENT_AMOUNT du .env, puis 500 minimum et aucun maximum.
const Settings = require('../models/Settings');
let cache = null, at = 0;
const DEFAULT_MIN = 500;
const envMin = () => { const n = Number(process.env.MIN_PAYMENT_AMOUNT); return Number.isInteger(n) && n > 0 ? n : DEFAULT_MIN; };
const envMax = () => { const n = Number(process.env.MAX_PAYMENT_AMOUNT); return Number.isInteger(n) && n >= 0 ? n : 0; };

async function getLimits(force) {
  if (!force && cache && Date.now() - at < 30000) return cache;
  let doc = null; try { doc = await Settings.getMain(); } catch (e) {}
  const dbMin = doc && Number.isInteger(doc.minAmount) && doc.minAmount > 0 ? doc.minAmount : null;
  const dbMax = doc && Number.isInteger(doc.maxAmount) && doc.maxAmount >= 0 ? doc.maxAmount : null;
  cache = { min: dbMin ?? envMin(), max: dbMax ?? envMax(), source: dbMin !== null || dbMax !== null ? 'BDD' : 'ENV', defaultMin: DEFAULT_MIN };
  at = Date.now(); return cache;
}
const invalidate = () => { cache = null; };
const fmtFcfa = n => Number(n).toLocaleString('fr-FR').replace(/[\u202f\u00a0]/g, ' ') + ' FCFA';
module.exports = { getLimits, invalidate, fmtFcfa, DEFAULT_MIN };
