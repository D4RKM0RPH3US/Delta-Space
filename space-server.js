import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import { serializeSignDoc, rawSecp256k1PubkeyToRawAddress } from '@cosmjs/amino';
import { Secp256k1, Secp256k1Signature, sha256 } from '@cosmjs/crypto';
import { toBech32, fromBase64, toBase64, toUtf8 } from '@cosmjs/encoding';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { SigningStargateClient } from '@cosmjs/stargate';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx.js';

const E = process.env;
const CHAIN_ID = E.CHAIN_ID || 'neorinth-1';
const REST = E.REST || 'https://api.neorinth.io';
const RPC = E.RPC || 'https://rpc.neorinth.io';
const DENOM = E.DENOM || 'uneorinth', PREFIX = E.PREFIX || 'cosmos';
const FILE = E.DATA_FILE || './data.json', MAXD = +(E.MAX_DAILY || 20);
const GAS = 250000, GAS_PRICE = parseFloat(E.GAS_PRICE || '0.025');
const FEE = { amount: [{ denom: DENOM, amount: String(Math.ceil(GAS * GAS_PRICE)) }], gas: String(GAS) };
const MAXLV = 10, PER_LV = BigInt(E.REWARD_PER_LV || '50000000000000000'); // 0,05 Token bei 18 Nachkommastellen // Level n (2..10) zahlt n * 0.05 Coins, einmal pro Wallet
const db = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE)) : { players: {} };
const save = () => fs.writeFileSync(FILE, JSON.stringify(db));

// ---------- Keplr-Signatur prüfen (ADR-36, signArbitrary) ----------
async function verifyADR36(address, message, pubKeyB64, sigB64) {
  const pub = fromBase64(pubKeyB64);
  if (toBech32(PREFIX, rawSecp256k1PubkeyToRawAddress(pub)) !== address) return false;
  const doc = { chain_id: '', account_number: '0', sequence: '0', fee: { gas: '0', amount: [] },
    msgs: [{ type: 'sign/MsgSignData', value: { signer: address, data: toBase64(toUtf8(message)) } }], memo: '' };
  return Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(fromBase64(sigB64)), sha256(serializeSignDoc(doc)), pub);
}

// ---------- Level: Stufe n braucht n*400 XP. XP pro Lauf = Punkte / 4 (max. 3000) ----------
function level(xp) { let lv = 1, n = 400; while (xp >= n) { xp -= n; lv++; n = lv * 400; } return { lv, cur: xp, need: n }; }
const view = p => ({ ...level(p.xp), xp: p.xp, best: p.best });

// ---------- Auszahlung ----------
// Ohne cosmjs-RPC-Client (der an der 1e18-Stimmkraft der Chain scheitert):
// offline signieren, Konto und Broadcast über REST.
let offline, from;
const jget = async u => { const r = await fetch(u); if (!r.ok) throw new Error(`REST ${r.status} bei ${u.replace(REST, '')}`); return r.json(); };
async function pay(to, amount) {
  if (!E.MNEMONIC) throw new Error('Keine Auszahlungs-Wallet konfiguriert');
  if (!offline) {
    const w = await DirectSecp256k1HdWallet.fromMnemonic(E.MNEMONIC, { prefix: PREFIX });
    from = (await w.getAccounts())[0].address;
    offline = await SigningStargateClient.offline(w);
  }
  const acc = (await jget(`${REST}/cosmos/auth/v1beta1/accounts/${from}`)).account;
  const base = acc.base_account || acc;
  const msg = { typeUrl: '/cosmos.bank.v1beta1.MsgSend', value: { fromAddress: from, toAddress: to, amount: [{ denom: DENOM, amount }] } };
  // Kontonummer kann > 2^53 sein, darum BigInt statt Number
  const raw = await offline.sign(from, [msg], FEE, '', { accountNumber: BigInt(base.account_number), sequence: +base.sequence, chainId: CHAIN_ID });
  const res = await fetch(`${REST}/cosmos/tx/v1beta1/txs`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tx_bytes: Buffer.from(TxRaw.encode(raw).finish()).toString('base64'), mode: 'BROADCAST_MODE_SYNC' }) });
  const b = (await res.json()).tx_response;
  if (!b || b.code) throw new Error(b?.raw_log || 'Broadcast fehlgeschlagen');
  let ok = false;
  for (let i = 0; i < 40 && !ok; i++) { // bis ca. 60 s auf Aufnahme in einen Block warten
    await new Promise(r => setTimeout(r, 1500));
    const r = await fetch(`${REST}/cosmos/tx/v1beta1/txs/${b.txhash}`);
    if (r.ok) { const t = (await r.json()).tx_response; if (t.code) throw new Error(t.raw_log); ok = true; }
  }
  return { hash: b.txhash, ok };
}
async function rewards(p, addr) {
  const out = [], top = Math.min(level(p.xp).lv, MAXLV);
  for (let n = 2; n <= top; n++) {
    const k = 'lv' + n;
    if (p.paid[k]) continue;
    const d = new Date().toISOString().slice(0, 10);
    if (db.day?.d !== d) db.day = { d, n: 0 };
    if (db.day.n >= MAXD) { out.push({ k, error: 'Tageslimit erreicht, versuche es morgen' }); continue; }
    p.paid[k] = true; db.day.n++; save(); // vor dem Senden markieren: kein Doppel-Payout
    try { const r = await pay(addr, String(BigInt(n) * PER_LV)); out.push({ k, tx: r.hash, pending: !r.ok }); }
    catch (e) { console.error('Auszahlung fehlgeschlagen:', e.stack || e); delete p.paid[k]; db.day.n--; out.push({ k, error: String(e.message).slice(0, 120) }); }
  }
  return out;
}

// ---------- Läufe: Server stoppt die Zeit und prüft, ob das Ergebnis möglich ist ----------
const ACT = {
  'space/start'(p) { p.run = { id: crypto.randomBytes(8).toString('hex'), t: Date.now(), g: 'space' }; return { run: p.run.id }; },
  'space/end'(p, { run, score, kills }) {
    if (!p.run || p.run.id !== run || p.run.g !== 'space') throw new Error('Ungültiger Lauf');
    const el = (Date.now() - p.run.t) / 1000; p.run = null;
    score = Math.floor(+score); kills = Math.floor(+kills);
    // großzügige Obergrenzen: max. 120 Punkte/s (+400 Boss-Bonus), max. 6 Abschüsse/s
    if (!(score >= 0 && kills >= 0) || el > 3600 || score > el * 120 + 400 || kills > el * 6 + 5)
      throw new Error('Lauf nicht plausibel, keine XP');
    const before = level(p.xp).lv, gained = Math.min(3000, Math.floor(score / 4));
    p.xp += gained; p.sbest = Math.max(p.sbest || 0, score);
    return { gained, up: level(p.xp).lv > before };
  },
};

// ---------- API ----------
const app = express();
app.use(express.json());
app.use(express.static('public'));
const nonces = new Map(), sess = new Map();

app.get('/api/nonce', (q, r) => {
  const n = crypto.randomBytes(16).toString('hex'); nonces.set(n, Date.now() + 3e5); r.json({ nonce: n });
});
app.post('/api/login', async (q, r) => {
  try {
    const { address, pubKey, signature, nonce } = q.body;
    if (!(nonces.get(nonce) > Date.now())) throw new Error('Nonce ungültig');
    nonces.delete(nonce);
    const ok = await verifyADR36(address, 'Space Login ' + nonce, pubKey, signature);
    if (!ok) throw new Error('Signatur ungültig');
    const token = crypto.randomBytes(24).toString('hex'); sess.set(token, address);
    db.players[address] ||= { xp: 0, best: 0, paid: {}, run: null }; save();
    r.json({ token, state: view(db.players[address]) });
  } catch (e) { r.status(401).json({ error: 'Login fehlgeschlagen: ' + e.message }); }
});
for (const name of Object.keys(ACT)) {
  app.post('/api/' + name, async (q, r) => {
    const addr = sess.get(q.get('x-token'));
    if (!addr) return r.status(401).json({ error: 'Bitte neu verbinden.' });
    const p = db.players[addr];
    try {
      const extra = ACT[name](p, q.body || {});
      const payouts = await rewards(p, addr); save();
      r.json({ ...extra, state: view(p), payouts });
    } catch (e) { r.status(400).json({ error: e.message }); }
  });
}
app.listen(E.PORT || 3000, () => console.log('Space Destroyer läuft'));
