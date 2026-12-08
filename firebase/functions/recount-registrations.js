// Jednorázově spočítá obsazená místa (goingCount) u všech akcí. Dál je udržuje funkce countRegistrations.
// Použití (v Cloud Shellu ve složce functions):  node recount-registrations.js
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'lan-feedek' });
(async () => {
  const db = admin.firestore();
  const events = await db.collection('events').get();
  for (const ev of events.docs) {
    const regs = await ev.ref.collection('registrations').get();
    const going = regs.docs.filter(d => !['maybe', 'declined'].includes(d.data().status)).length;
    await ev.ref.update({ goingCount: going });
    console.log(`${ev.data().name || ev.id}: ${going} / ${ev.data().cap ?? '?'}`);
  }
  console.log('Hotovo.');
})().catch(e => { console.error('CHYBA:', e.message); process.exit(1); });
