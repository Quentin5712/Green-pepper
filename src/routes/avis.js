'use strict';
// Avis clients : TOUT client peut écrire un avis.
//  • achat vérifié (commande reçue, retrouvée sur l'appareil, par son compte, ou par numéro de commande + téléphone) → publié tout de suite, marqué « Achat vérifié » ;
//  • sans commande → publié après validation par l'admin (anti faux avis). Photo facultative dans tous les cas.
const express   = require('express');
const crypto    = require('crypto');
const rateLimit = require('express-rate-limit');
const router    = express.Router();
const Avis      = require('../models/Avis');
const Order     = require('../models/Order');
const Product   = require('../models/Product');
const Shop      = require('../models/Shop');
const Image     = require('../models/Image');
const logger    = require('../utils/logger');
const wallet    = require('../utils/wallet');
const uploadMw  = require('../middlewares/upload');
const { authIfPresent } = require('../middlewares/auth');
const { detectMime } = require('../controllers/image.controller');
const { clean } = require('../utils/clean');

const limiter = rateLimit({ windowMs: 3600e3, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Trop d\'avis envoyés. Réessayez plus tard.' }, skip: () => process.env.NODE_ENV !== 'production' });
const isKpayId = s => /^[A-Za-z0-9_\-]{4,100}$/.test(String(s || ''));
const isHex24  = s => /^[a-f0-9]{24}$/.test(String(s || ''));
function safeEqual(a, b) { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); }
const reviewable = o => o.status === 'LIVRÉ' || (o.orderType === 'digital' && o.status === 'VALIDÉ');   // commande REÇUE
const last8 = s => String(s || '').replace(/\D/g, '').slice(-8);

async function orderOf(req, kpayId, token) {
  if (!isKpayId(kpayId)) return { status: 400, error: 'Commande invalide' };
  const order = await Order.findOne({ kpayId }).select('+trackToken');
  if (!order) return { status: 404, error: 'Commande introuvable' };
  const owner = !!(req.user && order.userId && String(order.userId) === String(req.user.id));
  if (!owner && !safeEqual(token, order.trackToken)) return { status: 403, error: 'Accès refusé' };
  return { order };
}
// Retrouver sa commande depuis un autre appareil : numéro de commande + téléphone utilisé pour l'achat
async function orderByNumber(req, orderNumber, phone) {
  const order = await Order.findOne({ orderNumber: String(orderNumber || '').trim().toUpperCase() });
  const owner = !!(order && req.user && order.userId && String(order.userId) === String(req.user.id));
  const p = last8(phone);
  const phoneOk = !!(order && p.length === 8 && (last8(order.payerPhone) === p || last8(order.guestPhone) === p));
  if (!order || (!owner && !phoneOk)) return { status: 404, error: 'Aucune commande trouvée avec ce numéro et ce téléphone' };
  return { order };
}
const view = a => ({ id: a._id, firstName: a.firstName, lastName: a.lastName, location: a.location, rating: a.rating, comment: a.comment, photoUrl: a.photoUrl, productName: a.productName, shopName: a.shopName, verified: a.verified !== false, createdAt: a.createdAt });

// ── Liste publique + note moyenne ──
router.get('/', async (req, res) => {
  try {
    const filter = { status: 'PUBLISHED' };
    if (isHex24(req.query.productId)) filter.productId = req.query.productId;
    if (isHex24(req.query.shopId)) filter.shopId = req.query.shopId;
    const page = Math.max(1, Number(req.query.page) || 1), limit = Math.min(30, Math.max(1, Number(req.query.limit) || 12));
    const [rows, total, dist] = await Promise.all([
      Avis.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Avis.countDocuments(filter),
      Avis.aggregate([{ $match: filter }, { $group: { _id: '$rating', n: { $sum: 1 } } }]),
    ]);
    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }; let sum = 0, n = 0;
    dist.forEach(d => { distribution[d._id] = d.n; sum += d._id * d.n; n += d.n; });
    res.json({ reviews: rows.map(view), total, page, average: n ? Math.round((sum / n) * 10) / 10 : 0, distribution });
  } catch (e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

// ── Mes commandes reçues (pour un avis « achat vérifié » immédiat) ──
router.get('/eligible', authIfPresent, async (req, res) => {
  try {
    const f = await orderOf(req, req.query.kpayId, req.query.token);
    if (f.error) return res.status(f.status).json({ error: f.error });
    const o = f.order;
    if (!reviewable(o)) return res.json({ eligible: false, reason: 'Vous pourrez donner votre avis « achat vérifié » une fois votre commande reçue.' });
    const done = (await Avis.find({ orderId: o._id })).map(a => String(a.productId));
    const products = (o.items || []).map(i => ({ id: String(i.productId), name: i.name, reviewed: done.includes(String(i.productId)) }));
    res.json({ eligible: products.some(p => !p.reviewed), reason: products.every(p => p.reviewed) ? 'Vous avez déjà donné votre avis sur cette commande. Merci !' : '', products, orderNumber: o.orderNumber });
  } catch (e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

// ── Donner un avis (multipart : champs + photo facultative) ──
router.post('/', limiter, authIfPresent, uploadMw, async (req, res) => {
  try {
    const b = req.body || {};
    if (b.website) return res.status(201).json({ success: true, message: 'Merci !' });          // champ piège : seuls les robots le remplissent

    const firstName = clean(b.firstName, 40), lastName = clean(b.lastName, 40), location = clean(b.location, 80), comment = clean(b.comment, 1000);
    const rating = Number(b.rating);
    if (firstName.length < 2 || lastName.length < 2) return res.status(400).json({ error: 'Prénom et nom requis' });
    if (location.length < 2) return res.status(400).json({ error: 'Localisation requise (ville, pays)' });
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Note de 1 à 5 requise' });
    if (comment.length < 10) return res.status(400).json({ error: 'Votre avis doit faire au moins 10 caractères' });
    if (!['1', 'true', 'on', true].includes(b.consent)) return res.status(400).json({ error: 'Vous devez accepter la publication de votre avis' });

    // 1) Quel est l'achat concerné ? (facultatif)
    let order = null, item = null;
    if (b.kpayId) { const f = await orderOf(req, b.kpayId, b.token); if (f.error) return res.status(f.status).json({ error: f.error }); order = f.order; }
    else if (b.orderNumber) { const f = await orderByNumber(req, b.orderNumber, b.phone); if (f.error) return res.status(f.status).json({ error: f.error }); order = f.order; }
    if (order) {
      if (!reviewable(order)) return res.status(409).json({ error: 'Cette commande n\'est pas encore reçue : vous pourrez publier un avis « achat vérifié » à la réception, ou donner un avis sans commande.' });
      if (isHex24(b.productId)) item = (order.items || []).find(i => String(i.productId) === String(b.productId));
      else { const done = (await Avis.find({ orderId: order._id })).map(a => String(a.productId)); item = (order.items || []).find(i => !done.includes(String(i.productId))); }
      if (!item) return res.status(order.items && order.items.length && isHex24(b.productId) ? 400 : 409).json({ error: isHex24(b.productId) ? 'Produit non présent dans cette commande' : 'Vous avez déjà donné votre avis sur tous les produits de cette commande' });
      if (await Avis.findOne({ orderId: order._id, productId: item.productId })) return res.status(409).json({ error: 'Vous avez déjà donné votre avis sur ce produit' });
    }
    // 2) Sans commande : avis sur un produit (au choix) ou sur la boutique en général
    let prod = null;
    if (item) prod = await Product.findById(item.productId).select('shopId name');
    else if (isHex24(b.productId)) { prod = await Product.findOne({ _id: b.productId, isDeleted: false }).select('shopId name'); if (!prod) return res.status(404).json({ error: 'Produit introuvable' }); }

    let photoUrl = '';
    if (req.file) {
      const mime = detectMime(req.file.buffer);
      if (!mime) return res.status(400).json({ error: 'Photo invalide : JPG, PNG ou WebP uniquement' });
      const img = await Image.create({ data: req.file.buffer, mime, size: req.file.size, ownerId: String((order && order.userId) || (req.user && req.user.id) || 'guest'), kind: 'review' });
      photoUrl = `/api/images/${img._id}`;
    }
    const shop = prod && prod.shopId ? await Shop.findById(prod.shopId).select('name') : null;
    const verified = !!order;
    const a = await Avis.create({
      orderId: verified ? order._id : crypto.randomBytes(12).toString('hex'),                 // sans commande : identifiant unique factice (évite tout conflit d'index)
      productId: prod ? prod._id : null, productName: item ? item.name : (prod ? prod.name : ''), shopId: prod ? (prod.shopId || null) : null, shopName: shop ? shop.name : '',
      vendorId: order ? (order.vendorId || '') : '', firstName, lastName, location, rating, comment, photoUrl,
      verified, status: verified ? 'PUBLISHED' : 'PENDING',
    });
    if (verified && prod) await recomputeProduct(prod._id);
    else if (!verified) { try { await wallet.notifyAdmins(`📝 Nouvel avis à valider (${firstName} ${lastName}, ${rating}★) : Admin > Avis`); } catch (e) {} }
    logger.info(`AVIS: ${verified ? 'vérifié ' + order.orderNumber : 'SANS COMMANDE (à valider)'} produit=${prod ? prod._id : 'général'} note=${rating} photo=${photoUrl ? 'oui' : 'non'}`);
    res.status(201).json({ success: true, verified, pending: !verified,
      message: verified ? 'Merci ! Votre avis « achat vérifié » est publié.' : 'Merci ! Votre avis sera publié après vérification par notre équipe.', review: view(a) });
  } catch (e) {
    if (e && e.code === 11000) return res.status(409).json({ error: 'Vous avez déjà donné votre avis sur ce produit' });
    logger.error(`avis: ${e.message}`); res.status(500).json({ error: 'Erreur serveur' });
  }
});

async function recomputeProduct(productId) {
  if (!productId) return;
  const r = await Avis.aggregate([{ $match: { productId, status: 'PUBLISHED' } }, { $group: { _id: null, avg: { $avg: '$rating' }, n: { $sum: 1 } } }]);
  await Product.findByIdAndUpdate(productId, { rating: r.length ? Math.round(r[0].avg * 10) / 10 : 0, reviewCount: r.length ? r[0].n : 0 });
}
router.recomputeProduct = recomputeProduct;
module.exports = router;
