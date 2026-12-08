// Jednorázově odstraní e-maily z kolekce "usernames" (přihlašování přezdívkou je teď přes funkci loginWithNick).
// Použití (v Cloud Shellu ve složce functions):  node strip-username-emails.js
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'lan-feedek' });
(async () => {
  const db = admin.firestore();
  const snap = await db.collection('usernames').get();
  const withEmail = snap.docs.filter(d => d.data().email !== undefined);
  for (let i = 0; i < withEmail.length; i += 400) {
    const batch = db.batch();
    withEmail.slice(i, i + 400).forEach(d => batch.update(d.ref, { email: admin.firestore.FieldValue.delete() }));
    await batch.commit();
  }
  console.log(`Hotovo: e-mail odstraněn u ${withEmail.length} z ${snap.size} přezdívek.`);
})().catch(e => { console.error('CHYBA:', e.message); process.exit(1); });
