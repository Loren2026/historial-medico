const MAX_XML = 512 * 1024;
const MAX_PACKAGE = 12 * 1024 * 1024;
const MAX_ITEMS = 512;
const receiptKey = 'mantenimiento-local-ultimo';
const hashPattern = /^[a-f0-9]{64}$/;
export function bytesEqual(left, right) {
  const a = new Uint8Array(left), b = new Uint8Array(right);
  return a.length === b.length && a.every((value, i) => value === b[i]);
}
export async function hash(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    value => value.toString(16).padStart(2, '0')).join('');
}
function sameKeys(data, keys) {
  return data && Object.getPrototypeOf(data) === Object.prototype &&
    Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key));
}
function validPath(path) {
  return /^xl\/(?:workbook\.xml|styles\.xml|_rels\/workbook\.xml\.rels|worksheets\/(?:_rels\/)?sheet[1-9]\d{0,3}\.xml(?:\.rels)?)$/.test(path);
}
function decode(value, maximum = MAX_PACKAGE) {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4) throw Error();
  const raw = Uint8Array.from(atob(value), char => char.charCodeAt(0));
  if (raw.length > maximum) throw Error();
  return raw;
}
export { decode };
function combine(original, edits) {
  let total = original.length, previous = 0;
  const parts = [];
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 200) throw Error();
  for (const edit of edits) {
    if (!sameKeys(edit, ['start', 'end', 'insert'])) throw Error();
    const { start, end } = edit;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < previous || end < start || end > original.length) throw Error();
    const data = decode(edit.insert, MAX_XML);
    total += data.length - (end - start);
    if (total > MAX_XML || total < 0) throw Error();
    parts.push(original.subarray(previous, start), data);
    previous = end;
  }
  parts.push(original.subarray(previous));
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
const conflict = () => Error('El libro de este perfil no coincide con la base comprobada. No se ha modificado.');
function validFormat(patch) {
  const required = ['xl/workbook.xml', 'xl/styles.xml', 'xl/_rels/workbook.xml.rels'];
  return sameKeys(patch, ['format','id','additions','requires','parts']) &&
    patch.format === 'gestor-parche-xlsx-v1' && typeof patch.id === 'string' &&
    /^[a-f0-9-]{36}$/.test(patch.id) && patch.additions === 3 &&
    sameKeys(patch.requires, required) && required.every(path => hashPattern.test(patch.requires[path])) &&
    Array.isArray(patch.parts) && patch.parts.length === 2;
}
export async function prepareUpdate(workbook, patch) {
  if (!validFormat(patch) || workbook.byteLength > MAX_PACKAGE) throw Error('Archivo de actualización no compatible.');
  const statement = patch.parts[0], links = patch.parts[1];
  if (!sameKeys(statement, ['path','before','after','edits']) || !sameKeys(links, ['path','before','after','edits']) ||
      !/^xl\/worksheets\/sheet[1-9]\d{0,3}\.xml$/.test(statement.path) ||
      links.path !== statement.path.replace('/worksheets/', '/worksheets/_rels/') + '.rels' ||
      !hashPattern.test(statement.before) || links.before !== null ||
      !patch.parts.every(part => validPath(part.path) && hashPattern.test(part.after))) {
    throw Error('Formato de actualización no compatible.');
  }
  const zip = await JSZip.loadAsync(workbook);
  const xlsx = Object.values(zip.files).filter(file => !file.dir);
  if (xlsx.length > MAX_ITEMS || xlsx.some(file => file.unsafeOriginalName && file.name !== file.unsafeOriginalName)) throw conflict();
  async function part(path) {
    const file = zip.file(path);
    if (!file) return null;
    const value = await file.async('uint8array');
    if (value.length > MAX_XML) throw conflict();
    return value;
  }
  for (const [path, expected] of Object.entries(patch.requires)) {
    const actual = await part(path);
    if (!actual || await hash(actual) !== expected) throw conflict();
  }
  const draft = [];
  for (const item of patch.parts) {
    const current = await part(item.path);
    const digest = current ? await hash(current) : null;
    if (digest === item.after) {
      draft.push(null);
    } else {
      if (digest !== item.before) throw conflict();
      const value = combine(current ?? new Uint8Array(), item.edits);
      if (await hash(value) !== item.after) throw Error('El archivo privado no supera la comprobación de integridad.');
      draft.push(value);
    }
  }
  if (draft.every(value => !value)) return { additions: 0 };
  if (draft.some(value => !value)) throw conflict();
  patch.parts.forEach((item, index) => zip.file(item.path, draft[index]));
  const updated = await zip.generateAsync({type:'arraybuffer', compression:'DEFLATE', streamFiles:false});
  if (updated.byteLength > MAX_PACKAGE) throw conflict();
  const result = XLSX.read(updated, {type:'array', cellDates:true});
  if (!result.SheetNames.length) throw conflict();
  return { additions: patch.additions, bytes: updated, id: patch.id };
}

async function database() {
  return await new Promise((resolve, reject) => {
    const request = indexedDB.open('HistorialMedico');
    request.onupgradeneeded = () => request.transaction.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('Este perfil no tiene un libro disponible.'));
    request.onblocked = () => reject(Error('Cierra otras ventanas del Gestor de este dispositivo.'));
  });
}
export async function readState() {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('excel', 'readonly');
      const store = tx.objectStore('excel');
      const workbook = store.get('ultimo');
      const receipt = store.get(receiptKey);
      tx.oncomplete = () => {
        if (!(workbook.result instanceof ArrayBuffer) || !workbook.result.byteLength) reject(Error('Este perfil no tiene un libro disponible.'));
        else resolve({ bytes: workbook.result, receipt: receipt.result ?? null });
      };
      tx.onabort = tx.onerror = () => reject(Error('No se pudo leer el perfil.'));
    });
  } finally { db.close(); }
}
export async function saveWorkbook(expected, replacement, expectedReceipt, nextReceipt) {
  const db = await database();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('excel', 'readwrite');
      const store = tx.objectStore('excel');
      const workbook = store.get('ultimo');
      const receipt = store.get(receiptKey);
      let mismatch = false;
      receipt.onsuccess = () => {
        const previous = workbook.result;
        if (!(previous instanceof ArrayBuffer) || !bytesEqual(expected, previous) ||
            JSON.stringify(receipt.result ?? null) !== JSON.stringify(expectedReceipt)) {
          mismatch = true;
          tx.abort();
          return;
        }
        store.put(replacement, 'ultimo');
        if (nextReceipt === null) store.delete(receiptKey);
        else store.put(nextReceipt, receiptKey);
      };
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(mismatch ? conflict() : Error('No se pudo guardar la actualización local.'));
    });
  } finally { db.close(); }
}
