import { lock, newVault, newScope } from './backup-envelope.mjs';
import { capture } from './capturar-f8.mjs';
import { bytesEqual, decode, hash, prepareUpdate, readState, saveWorkbook } from './libro.mjs';

const roles = new Map([
  ['https://historial-medico-liard.vercel.app', ['pc', '/mantenimiento-local/']],
  ['https://loren2026.github.io', ['f8', '/historial-medico/mantenimiento-local/']],
]);
const safe = isSecureContext && self === top && Boolean(crypto.subtle);
const entry = roles.get(location.origin);
const configuredRole = safe && entry && [entry[1], entry[1] + 'index.html'].includes(location.pathname) ? entry[0] : null;
let role = null;
const el = id => document.getElementById(id);
let working = false, active = true;
let prepared, verified, candidate, reversible;
let downloadUrl;
function status(id, stage, message) {
  if (!active) return;
  el(id).dataset.stage = stage;
  el(id).textContent = message;
}
function controls() {
  const available = active && !working;
  for (const id of ['probe', 'prepare']) el(id).disabled = !available || !role;
  el('download').disabled = !available || !prepared;
  el('verify').disabled = !available || !safe || !el('file').files.length;
  el('preview').disabled = !available || !role || !verified?.matches || !el('patch').files.length;
  el('apply').disabled = !available || !role || !candidate;
  el('rollback').disabled = !available || !role || !reversible;
}
async function run(action) {
  if (working || !active) return;
  working = true;
  controls();
  try { await action(); } finally { working = false; controls(); }
}
async function checkProtection() {
  if (!configuredRole || !navigator.serviceWorker) return;
  const controller = navigator.serviceWorker.controller;
  const expectedScript = new URL('../sw.js', location.href).href;
  if (controller?.scriptURL !== expectedScript) {
    status('profile-status', 'worker', 'Este perfil aún necesita la actualización del Gestor. Actualízalo en su entrada habitual y vuelve aquí.');
    return;
  }
  const reply = await new Promise(resolve => {
    const link = new MessageChannel();
    const timeout = setTimeout(() => { link.port1.close(); resolve(false); }, 1800);
    link.port1.onmessage = event => {
      clearTimeout(timeout);
      link.port1.close();
      resolve(event.data?.noStore === true && event.data?.version === 1);
    };
    controller.postMessage({type:'GM_MAINTENANCE_CAPABILITIES'}, [link.port2]);
  });
  if (!active) return;
  if (reply && navigator.serviceWorker.controller === controller) {
    role = configuredRole;
    status('profile-status', 'protected', 'Protección activa. Puedes comprobar este perfil.');
  } else {
    role = null;
    status('profile-status', 'worker', 'El navegador todavía no usa la versión de mantenimiento. Actualiza el Gestor y vuelve aquí.');
  }
  controls();
}
function clearDownload() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  prepared = downloadUrl = undefined;
}
function canonical(value) {
  return JSON.stringify(value, (_key, item) => item && Object.getPrototypeOf(item) === Object.prototype
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
function profileSnapshot() {
  return capture().then(snapshot => ({...snapshot, origenLocal: location.origin}));
}
function snapshotsEqual(a, b) {
  const {exportado: _timeA, ...left} = a;
  const {exportado: _timeB, ...right} = b;
  return canonical(left) === canonical(right);
}
async function readFile(file, limit) {
  if (!file || !file.size || file.size > limit) throw Error();
  return JSON.parse(await file.text());
}
async function recoverWorkbook(snapshot) {
  const mapping = value => value && Object.getPrototypeOf(value) === Object.prototype;
  if (!mapping(snapshot) || snapshot.proyecto !== 'Gestor médico' || snapshot.version !== 3 ||
      !mapping(snapshot.citas_comentarios) ||
      !Object.entries(snapshot.citas_comentarios).every(([key,value]) => key.startsWith('nota__') && typeof value === 'string') ||
      !Array.isArray(snapshot.medicacion) || !Array.isArray(snapshot.aprobaciones_medicacion) ||
      !Array.isArray(snapshot.tension_arterial?.records) || !Array.isArray(snapshot.tension_arterial?.history) ||
      !mapping(snapshot.fotos_tension)) throw Error();
  const bytes = decode(snapshot.excel_base64).buffer;
  if (!XLSX.read(bytes,{type:'array',cellDates:true}).SheetNames.length) throw Error();
  await ClinicalPhotos.unpack(snapshot.tension_arterial,snapshot.fotos_tension);
  return bytes;
}
function clearValidation() {
  verified = candidate = reversible = undefined;
}
el('probe').onclick = () => run(async () => {
  try {
    await readState();
    status('profile-status', 'found', 'Hay un historial guardado en este perfil.');
  } catch {
    status('profile-status', 'unavailable', 'No se encontró un historial disponible en este perfil.');
  }
});
el('prepare').onclick = () => run(async () => {
  let phrase = el('pass').value;
  const repeated = el('confirm').value.normalize('NFC') === phrase.normalize('NFC');
  el('pass').value = el('confirm').value = '';
  clearDownload();
  if (!repeated || [...phrase].length < 20) {
    status('write-status', 'phrase', 'Las frases deben coincidir y tener al menos 20 caracteres.');
    return;
  }
  let vault;
  try {
    status('write-status','working','Preparando y cifrando la copia en el navegador…');
    vault = lock(newVault('gestor-medico', newScope()));
    await vault.unlock(phrase);
    phrase = '';
    const snapshot = await profileSnapshot();
    await recoverWorkbook(snapshot);
    const envelope = await vault.seal({kind:'gestor-medico-original-v1',role,id:crypto.randomUUID(),snapshot});
    const recovered = await vault.restore(envelope);
    if (!active || recovered.role !== role || !snapshotsEqual(recovered.snapshot, snapshot)) throw Error();
    prepared = new Blob([JSON.stringify(envelope)], {type:'application/json'});
    status('write-status','ready','Copia cifrada preparada. Descárgala y comprueba el archivo guardado.');
  } catch {
    status('write-status','failed','No se pudo preparar una copia completa. Revisa el historial de este perfil.');
  } finally { phrase = ''; vault?.lock(); }
});
el('download').onclick = () => {
  if (!prepared) return;
  downloadUrl ??= URL.createObjectURL(prepared);
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = 'gestor-medico-' + role + '.cifrado.json';
  document.body.append(a);
  a.click();
  a.remove();
  status('write-status','saved','Descarga solicitada. Elige el archivo en el apartado Comprobar la copia.');
};
el('verify').onclick = () => run(async () => {
  let phrase = el('check-pass').value;
  el('check-pass').value = '';
  clearValidation();
  let vault;
  try {
    status('read-status','working','Abriendo la copia en memoria…');
    const envelope = await readFile(el('file').files[0], 24 * 1024 * 1024);
    vault = lock({app:'gestor-medico',scope:envelope.scope,salt:envelope.kdf.salt});
    await vault.unlock(phrase);
    phrase = '';
    const restored = await vault.restore(envelope);
    const snapshot = restored.snapshot;
    if (restored.kind !== 'gestor-medico-original-v1' ||
        roles.get(snapshot.origenLocal)?.[0] !== restored.role ||
        snapshot.proyecto !== 'Gestor médico' || snapshot.version !== 3) throw Error();
    const bytes = await recoverWorkbook(snapshot);
    let matches = false;
    if (restored.role === role && snapshot.origenLocal === location.origin) {
      try {
        const current = await readState();
        matches = bytesEqual(bytes,current.bytes) && snapshotsEqual(snapshot,await profileSnapshot());
        const receipt = current.receipt;
        if (receipt?.origin === location.origin && receipt.backup === envelope.fingerprint &&
            receipt.before === await hash(bytes) && receipt.after === await hash(current.bytes)) reversible = receipt;
      } catch {
        matches = false;
      }
    }
    verified = {bytes, snapshot, fingerprint:envelope.fingerprint, matches};
    status('read-status','verified',matches ? 'Copia recuperada en memoria y cotejada con este perfil.'
      : reversible ? 'Copia anterior comprobada. Puedes revertir la última actualización.'
      : 'Copia recuperable. La actualización requiere una copia que coincida con el estado actual de este perfil.');
  } catch {
    status('read-status','failed','No se pudo comprobar el archivo. Revisa la copia elegida y la frase.');
  } finally { phrase = ''; vault?.lock(); }
});
el('preview').onclick = () => run(async () => {
  if (!verified?.matches) return;
  candidate = undefined;
  try {
    const current = await readState();
    const patch = await readFile(el('patch').files[0], 1024 * 1024);
    const result = await prepareUpdate(current.bytes, patch);
    if (!result.additions) {
      status('change-status','duplicate','La actualización ya figura en este libro. Cero altas.');
      return;
    }
    if (current.receipt || !bytesEqual(verified.bytes, current.bytes)) {
      throw Error('El libro cambió o ya tiene una actualización pendiente de cierre.');
    }
    candidate = {...result,before:await hash(current.bytes),after:await hash(result.bytes)};
    status('change-status','review','Se añadirán tres registros. Las notas y los adjuntos locales se conservan.');
  } catch (error) {
    status('change-status','failed',error.message || 'El archivo no es compatible con este libro.');
  }
});
el('apply').onclick = () => run(async () => {
  if (!candidate || !verified?.matches) return;
  try {
    if (!snapshotsEqual(verified.snapshot,await profileSnapshot())) {
      throw Error('El perfil cambió después de la comprobación. Prepara una copia nueva.');
    }
    const receipt = {id:candidate.id, origin:location.origin, backup:verified.fingerprint,
      before:candidate.before, after:candidate.after};
    await saveWorkbook(verified.bytes,candidate.bytes,null,receipt);
    verified.matches = false;
    candidate = undefined;
    const saved = await readState();
    if (receipt.after !== await hash(saved.bytes) || saved.receipt?.id !== receipt.id) throw Error('Guardado pendiente de verificación. Comprueba de nuevo la copia antes de continuar.');
    reversible = receipt;
    status('change-status','applied','Tres registros incorporados y releídos en este perfil.');
  } catch (error) {
    candidate = undefined;
    status('change-status','failed',error.message || 'No se pudo completar la incorporación.');
  }
});
el('rollback').onclick = () => run(async () => {
  if (!reversible || !verified) return;
  try {
    const {bytes} = await readState();
    if (reversible.before !== await hash(verified.bytes) || reversible.after !== await hash(bytes)) {
      throw Error('El historial cambió después de la incorporación. La reversión automática está bloqueada.');
    }
    await saveWorkbook(bytes,verified.bytes,reversible,null);
    const saved = await readState();
    if (!bytesEqual(saved.bytes,verified.bytes) || saved.receipt) throw Error('Reversión pendiente de comprobación.');
    clearValidation();
    status('change-status','reverted','Libro anterior recuperado y verificado. Las notas y los adjuntos siguen en el perfil.');
  } catch (error) {
    status('change-status','failed',error.message || 'No se pudo revertir la actualización.');
  }
});
el('show').onchange = event => {
  for (const id of ['pass','confirm','check-pass']) el(id).type = event.target.checked ? 'text' : 'password';
};
el('file').onchange = () => { clearValidation(); controls(); };
el('patch').onchange = () => { candidate = undefined; controls(); };
window.addEventListener('pagehide', () => {
  active = false;
  clearDownload();
  clearValidation();
  for (const id of ['pass','confirm','check-pass']) el(id).value = '';
  controls();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
controls();
checkProtection();
