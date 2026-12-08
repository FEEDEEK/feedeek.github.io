// FEEDEEK – upozornění e-mailem na nový komentář k akci (Přehled, Rozvrh, Jídlo).
// Po vytvoření komentáře pošle e-mail všem přihlášeným na akci (kromě autora komentáře).
// Funkce e-maily jen zapíše do kolekce "mail", odesílá je rozšíření "Trigger Email from Firestore".
const { onDocumentCreated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
admin.initializeApp();

const REGION = 'europe-west9';                 // region Firestore databáze (Paříž)
const SITE_URL = 'https://feedeek.github.io/'; // adresa webu (s lomítkem na konci)

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function notify(event, partLabel) {
  const c = event.data && event.data.data();
  if (!c || !c.text) return;
  const db = admin.firestore();
  const eventId = event.params.eventId;

  const evSnap = await db.doc(`events/${eventId}`).get();
  if (!evSnap.exists) return;
  const ev = evSnap.data();

  const regs = await db.collection(`events/${eventId}/registrations`).get();
  const uids = regs.docs.map(d => d.id).filter(uid => uid !== c.uid);
  if (!uids.length) return;

  // pojistka proti zahlcení: stejnému člověku k jedné akci nejvýš jeden e-mail za minutu
  const now = Date.now();
  const thRefs = uids.map(uid => db.doc(`notifyThrottle/${eventId}_${uid}`));
  const thSnaps = await db.getAll(...thRefs);
  const freshUids = uids.filter((uid, i) => !(thSnaps[i].exists && now - Number(thSnaps[i].data().at || 0) < 60 * 1000));
  if (!freshUids.length) return;

  // e-mail se bere z přihlašovacího účtu (Auth), ne z profilu, který si uživatel může sám upravit
  const userSnaps = await Promise.all(freshUids.map(uid => db.doc(`users/${uid}`).get()));
  const recipients = [];
  for (let i = 0; i < freshUids.length; i++) {
    let email = '';
    try { email = (await admin.auth().getUser(freshUids[i])).email || ''; } catch (e) { /* účet neexistuje */ }
    if (!email) continue;
    recipients.push({ uid: freshUids[i], email, nick: userSnaps[i].exists ? (userSnaps[i].data().nick || '') : '' });
  }
  if (!recipients.length) return;

  const title = (ev.number ? ev.number + ' — ' : '') + (ev.name || 'akce');
  const author = c.author || 'Někdo';
  const link = `${SITE_URL}#event/${eventId}`;

  const batch = db.batch();
  recipients.forEach(r => {
    const text =
      `Ahoj feedere ${r.nick},\n\n` +
      `na webu FEEDEEK LAN přistál nový komentář od ${author} k akci ${title} v části ${partLabel}:\n\n` +
      `${c.text}\n\n` +
      `Odpovědět na webu: ${link}\n\n` +
      `Feedu zdar`;
    const html =
      `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;">` +
      `Ahoj feedere <b>${esc(r.nick)}</b>,<br><br>` +
      `na webu FEEDEEK LAN přistál nový komentář od <b>${esc(author)}</b> k akci <b>${esc(title)}</b> v části <b>${esc(partLabel)}</b>:<br><br>` +
      `<blockquote style="margin:0;padding:8px 14px;border-left:3px solid #c9a24b;background:#f6f3ea;">${esc(c.text).replace(/\n/g, '<br>')}</blockquote><br>` +
      `<a href="${link}">Odpovědět na webu</a><br><br>Feedu zdar</div>`;
    batch.set(db.doc(`notifyThrottle/${eventId}_${r.uid}`), { at: now });
    batch.set(db.collection('mail').doc(), {
      to: [r.email],
      message: { subject: `Nový komentář k akci: ${title} (${partLabel})`, text, html },
      createdBy: 'system-comment-notify',
      createdAt: new Date().toISOString()
    });
  });
  await batch.commit();
}

exports.notifyNewEventComment = onDocumentCreated(
  { document: 'events/{eventId}/comments/{commentId}', region: REGION },
  (event) => notify(event, 'Hlavní')
);
exports.notifyNewScheduleComment = onDocumentCreated(
  { document: 'events/{eventId}/scheduleComments/{commentId}', region: REGION },
  (event) => notify(event, 'Rozvrh')
);
exports.notifyNewFoodComment = onDocumentCreated(
  { document: 'events/{eventId}/foodComments/{commentId}', region: REGION },
  (event) => notify(event, 'Jídlo')
);


// ---------- Ověření e-mailu ----------
// Odkaz pro ověření se pošle z našeho Gmailu (přes kolekci "mail"), ne z obecné adresy Firebase – ta končí u Seznamu často ve filtru.
exports.sendVerificationMail = onCall({ region: REGION }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Přihlaš se.');
  const db = admin.firestore();
  const user = await admin.auth().getUser(req.auth.uid);
  if (!user.email) throw new HttpsError('failed-precondition', 'Účet nemá e-mail.');
  if (user.emailVerified) return { already: true };

  const ref = db.doc(`users/${req.auth.uid}`);
  const snap = await ref.get();
  const last = snap.exists ? Number(snap.data().verifyMailAt || 0) : 0;
  if (Date.now() - last < 60 * 1000) throw new HttpsError('resource-exhausted', 'Počkej minutu a zkus to znovu.');
  if (snap.exists) await ref.update({ verifyMailAt: Date.now() });

  const link = await admin.auth().generateEmailVerificationLink(user.email, { url: SITE_URL });
  const nick = snap.exists ? (snap.data().nick || '') : '';
  const text =
    `Ahoj feedere ${nick},\n\n` +
    `pro dokončení registrace na webu FEEDEEK LAN potvrď prosím svůj e-mail kliknutím na tento odkaz:\n\n${link}\n\n` +
    `Pokud ses neregistroval(a), nech tento e-mail být.\n\nFeedu zdar`;
  const html =
    `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;">Ahoj feedere <b>${esc(nick)}</b>,<br><br>` +
    `pro dokončení registrace na webu FEEDEEK LAN potvrď prosím svůj e-mail:<br><br>` +
    `<a href="${link}" style="display:inline-block;padding:10px 18px;background:#c9a24b;color:#14171f;text-decoration:none;font-weight:bold;">Potvrdit e-mail</a><br><br>` +
    `Pokud tlačítko nefunguje, otevři tento odkaz:<br><span style="font-size:12px;word-break:break-all;">${esc(link)}</span><br><br>` +
    `Pokud ses neregistroval(a), nech tento e-mail být.<br><br>Feedu zdar</div>`;
  await db.collection('mail').add({
    to: [user.email],
    message: { subject: 'Potvrď svůj e-mail na FEEDEEK LAN', text, html },
    createdBy: 'system-verify',
    createdAt: new Date().toISOString()
  });
  return { sent: true };
});

async function requireUsersAdmin(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Přihlaš se.');
  const me = await admin.firestore().doc(`users/${req.auth.uid}`).get();
  const d = me.exists ? me.data() : {};
  const ok = d.isSuperAdmin === true || (d.isAdmin === true && d.permissions && d.permissions.uzivatele === true);
  if (!ok) throw new HttpsError('permission-denied', 'Na to nemáš oprávnění.');
}

// Seznam, kdo má ověřený e-mail (pro správu uživatelů)
exports.adminListVerification = onCall({ region: REGION }, async (req) => {
  await requireUsersAdmin(req);
  const out = {};
  let token;
  do {
    const res = await admin.auth().listUsers(1000, token);
    res.users.forEach(u => { out[u.uid] = u.emailVerified === true; });
    token = res.pageToken;
  } while (token);
  return { verified: out };
});

// Ruční ověření e-mailu jedním klikem
exports.adminVerifyUser = onCall({ region: REGION }, async (req) => {
  await requireUsersAdmin(req);
  const uid = req.data && req.data.uid;
  if (!uid || typeof uid !== 'string') throw new HttpsError('invalid-argument', 'Chybí uživatel.');
  await admin.auth().updateUser(uid, { emailVerified: true });
  return { ok: true };
});


// ---------- Obnova hesla ----------
// Odkaz pro nastavení nového hesla se pošle z našeho Gmailu na registrační e-mail uživatele (přes kolekci "mail").
async function sendResetMailToUid(uid, byAdmin) {
  const db = admin.firestore();
  let user;
  try { user = await admin.auth().getUser(uid); } catch (e) { return false; }
  if (!user.email) return false;
  const ref = db.doc(`users/${uid}`);
  const snap = await ref.get();
  const last = snap.exists ? Number(snap.data().resetMailAt || 0) : 0;
  if (!byAdmin && Date.now() - last < 60 * 1000) return true;   // krátká pojistka proti zahlcení, navenek se tváří jako odesláno
  if (snap.exists) await ref.update({ resetMailAt: Date.now() });

  const link = await admin.auth().generatePasswordResetLink(user.email, { url: SITE_URL });
  const nick = snap.exists ? (snap.data().nick || '') : '';
  const text =
    `Ahoj feedere ${nick},\n\n` +
    `na webu FEEDEEK LAN byla vyžádána obnova hesla. Nové heslo nastavíš na tomto odkazu:\n\n${link}\n\n` +
    `Pokud jsi o to nežádal(a), nech tento e-mail být, heslo zůstane stejné.\n\nFeedu zdar`;
  const html =
    `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;">Ahoj feedere <b>${esc(nick)}</b>,<br><br>` +
    `na webu FEEDEEK LAN byla vyžádána obnova hesla:<br><br>` +
    `<a href="${link}" style="display:inline-block;padding:10px 18px;background:#c9a24b;color:#14171f;text-decoration:none;font-weight:bold;">Nastavit nové heslo</a><br><br>` +
    `Pokud tlačítko nefunguje, otevři tento odkaz:<br><span style="font-size:12px;word-break:break-all;">${esc(link)}</span><br><br>` +
    `Pokud jsi o to nežádal(a), nech tento e-mail být, heslo zůstane stejné.<br><br>Feedu zdar</div>`;
  await db.collection('mail').add({
    to: [user.email],
    message: { subject: 'Obnova hesla na FEEDEEK LAN', text, html },
    createdBy: byAdmin ? 'admin-reset' : 'system-reset',
    createdAt: new Date().toISOString()
  });
  return true;
}

// Zapomenuté heslo (bez přihlášení): zadá se přezdívka. Odpověď je vždy stejná, ať účet existuje nebo ne.
exports.requestPasswordReset = onCall({ region: REGION }, async (req) => {
  const nick = req.data && typeof req.data.nick === 'string' ? req.data.nick.trim().toLowerCase() : '';
  if (!nick || nick.length > 60 || nick.includes('/')) throw new HttpsError('invalid-argument', 'Zadej přezdívku.');
  try {
    const u = await admin.firestore().doc(`usernames/${nick}`).get();
    if (u.exists && u.data().uid) await sendResetMailToUid(u.data().uid, false);
  } catch (e) { console.error('requestPasswordReset', e); }
  return { ok: true };
});

// Admin pošle uživateli odkaz pro nové heslo na jeho registrační e-mail
exports.adminSendPasswordReset = onCall({ region: REGION }, async (req) => {
  await requireUsersAdmin(req);
  const uid = req.data && req.data.uid;
  if (!uid || typeof uid !== 'string') throw new HttpsError('invalid-argument', 'Chybí uživatel.');
  const ok = await sendResetMailToUid(uid, true);
  if (!ok) throw new HttpsError('failed-precondition', 'Uživatel nemá e-mail.');
  return { sent: true };
});


// ---------- Upozornění na nového člena ----------
// Když se někdo zaregistruje (vznikne záznam v users), pošle se e-mail všem hlavním adminům.
exports.notifyNewUser = onDocumentCreated(
  { document: 'users/{uid}', region: REGION },
  async (event) => {
    const u = event.data && event.data.data();
    if (!u || !u.nick || u.isSuperAdmin) return;
    const db = admin.firestore();
    const supers = await db.collection('users').where('isSuperAdmin', '==', true).get();
    const to = supers.docs.map(d => d.data().email).filter(Boolean);
    if (!to.length) return;
    const text =
      `Ahoj,\n\nna webu FEEDEEK LAN se právě zaregistroval nový člen:\n\n` +
      `Přezdívka: ${u.nick}\nE-mail: ${u.email || '—'}\nTelefon: ${u.phone || '—'}\n\n` +
      `Správa uživatelů: ${SITE_URL}\n\nFeedu zdar`;
    const html =
      `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;">Ahoj,<br><br>` +
      `na webu FEEDEEK LAN se právě zaregistroval nový člen:<br><br>` +
      `Přezdívka: <b>${esc(u.nick)}</b><br>E-mail: ${esc(u.email || '—')}<br>Telefon: ${esc(u.phone || '—')}<br><br>` +
      `<a href="${SITE_URL}">Otevřít web (Účet → Uživatelé)</a><br><br>Feedu zdar</div>`;
    await db.collection('mail').add({
      to,
      message: { subject: `Nový člen na FEEDEEK LAN: ${u.nick}`, text, html },
      createdBy: 'system-new-user',
      createdAt: new Date().toISOString()
    });
  }
);



// ---------- Přihlášení přezdívkou ----------
// Prohlížeč pošle přezdívku a heslo. Server najde účet, ověří heslo u Firebase Auth a teprve potom vrátí
// e-mail účtu (ten prohlížeč potřebuje k samotnému přihlášení). Bez správného hesla se e-mail nikdo nedozví.
const WEB_API_KEY = 'AIzaSyA3iXxS2Ffr1-DDyGHVFW4O2a5dKkOX6Q0'; // veřejný klíč webu (stejný jako v js/firebase.js)
exports.loginWithNick = onCall({ region: REGION }, async (req) => {
  const nick = req.data && typeof req.data.nick === 'string' ? req.data.nick.trim().toLowerCase() : '';
  const password = req.data && typeof req.data.password === 'string' ? req.data.password : '';
  if (!nick || nick.length > 60 || nick.includes('/') || !password || password.length > 200) {
    throw new HttpsError('invalid-argument', 'Zadej přezdívku a heslo.');
  }
  const db = admin.firestore();

  // pojistka proti zkoušení hesel (pokus se započítá PŘED ověřením hesla, v transakci, takže ji nejde obejít
  // mnoha souběžnými požadavky): max. 8 pokusů za 15 min z jedné IP adresy na přezdívku a max. 40 na přezdívku celkem
  // (díky druhému limitu nestačí cizímu člověku 8 špatných hesel, aby majitele zablokoval)
  const WINDOW = 15 * 60 * 1000;
  // IP adresa: první hodnoty v X-Forwarded-For si klient může poslat sám, poslední přidává Google (spolehlivá)
  const xff = String((req.rawRequest && req.rawRequest.headers['x-forwarded-for']) || '');
  const xffParts = xff.split(',').map(x => x.trim()).filter(Boolean);
  const ip = (xffParts[xffParts.length - 1] || (req.rawRequest && req.rawRequest.ip) || 'x').replace(/[^0-9a-fA-F:.]/g, '');
  console.log('loginWithNick XFF', JSON.stringify({ xff, rawIp: req.rawRequest && req.rawRequest.ip, used: ip }));   // dočasně: kontrola tvaru hlavičky
  const nickRef = db.doc(`loginThrottle/${nick}`);
  const ipRef = db.doc(`loginThrottle/${nick}__${ip}`);
  const allowed = await db.runTransaction(async (tx) => {
    const [a, b] = await Promise.all([tx.get(nickRef), tx.get(ipRef)]);
    const now = Date.now();
    const cnt = (d) => (d.exists && now - Number(d.data().since || 0) < WINDOW) ? Number(d.data().n || 0) : 0;
    const since = (d) => (d.exists && now - Number(d.data().since || 0) < WINDOW) ? d.data().since : now;
    const nA = cnt(a), nB = cnt(b);
    if (nA >= 40 || nB >= 8) return false;
    tx.set(nickRef, { n: nA + 1, since: since(a) });
    tx.set(ipRef, { n: nB + 1, since: since(b) });
    return true;
  });
  if (!allowed) throw new HttpsError('resource-exhausted', 'Příliš mnoho pokusů.');

  const u = await db.doc(`usernames/${nick}`).get();
  if (!u.exists || !u.data().uid) return { exists: false };
  let user;
  try { user = await admin.auth().getUser(u.data().uid); } catch (e) { return { exists: false }; }
  if (!user.email) throw new HttpsError('failed-precondition', 'Účet nemá e-mail.');
  if (!user.providerData.some(p => p.providerId === 'password')) {
    throw new HttpsError('failed-precondition', 'Účet se přihlašuje přes Google.');
  }

  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Referer': SITE_URL },
    body: JSON.stringify({ email: user.email, password, returnSecureToken: false })
  });
  if (!res.ok) {
    const msg = ((await res.json().catch(() => ({}))).error || {}).message || '';
    if (/TOO_MANY_ATTEMPTS/.test(msg)) throw new HttpsError('resource-exhausted', 'Příliš mnoho pokusů.');
    if (/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND/.test(msg)) {
      throw new HttpsError('permission-denied', 'Nesprávné heslo.');
    }
    console.error('loginWithNick: neočekávaná odpověď', res.status, msg);
    throw new HttpsError('internal', 'Přihlášení se nepovedlo.');
  }
  // úspěšné přihlášení: počítadla vynulovat
  await Promise.all([nickRef.delete(), ipRef.delete()]);
  return { exists: true, email: user.email };
});



// ---------- Počet obsazených míst na akci ----------
// Při každé změně přihlášek přepočítá, kolik lidí určitě jede, a uloží to do akce (goingCount).
// Pravidla podle toho nepustí přihlášení na plnou akci ani přímým zápisem mimo web.
async function recountGoing(eventId) {
  const db = admin.firestore();
  const regs = await db.collection(`events/${eventId}/registrations`).get();
  const going = regs.docs.filter(d => !['maybe', 'declined'].includes(d.data().status)).length;
  const evRef = db.doc(`events/${eventId}`);
  const ev = await evRef.get();
  if (ev.exists && ev.data().goingCount !== going) await evRef.update({ goingCount: going });
}
exports.countRegistrations = onDocumentWritten(
  { document: 'events/{eventId}/registrations/{regId}', region: REGION },
  (event) => recountGoing(event.params.eventId)
);
