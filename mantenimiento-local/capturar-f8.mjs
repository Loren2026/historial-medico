import { makeSnapshot } from './gestor-medico-snapshot.mjs';

async function readWorkbook() {
  const db = await new Promise((resolve,reject) => {
    const request = indexedDB.open('HistorialMedico');
    request.onupgradeneeded = () => request.transaction.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('El historial guardado no está disponible en esta dirección.'));
    request.onblocked = () => reject(Error('Cierra las otras ventanas del historial.'));
  });
  try {
    return await new Promise((resolve,reject) => {
      const request=db.transaction('excel','readonly').objectStore('excel').get('ultimo');
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(Error('No se pudo leer el Excel guardado.'));
    });
  } finally { db.close(); }
}

function medication(workbook) {
  const sheet = workbook.Sheets['Medicación Actual'];
  if (!sheet) return [];
  const [,headers = [],...rows] = XLSX.utils.sheet_to_json(sheet,{header:1,defval:''});
  const norm = s => String(s??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
  const format = v => v instanceof Date ? v.toLocaleDateString('es-ES',{day:'2-digit',month:'2-digit',year:'numeric'}) : String(v||'');
  return rows.filter(row=>row[0]).map(row => {
    const m=Object.fromEntries(headers.map((heading,i)=>[heading,row[i]||'']));
    const farmaco=format(m['Fármaco']), dosis=format(m.Dosis);
    const key='med__'+norm(farmaco)+'__'+norm(dosis);
    const defaultActive=['sí','si','true','1'].includes(String(m['¿Tomando?']||'').toLowerCase());
    const defaultFin=format(m['Fecha Fin']);
    const stored=localStorage.getItem(key);
    const local=stored===null ? {} : JSON.parse(stored);
    return {farmaco,dosis,tomando:local.tomando??defaultActive,fin:local.fin??defaultFin};
  });
}

export async function capture() {
  const bytes=await readWorkbook();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength>12*1024*1024) throw Error('El Excel falta o supera el tamaño compatible.');
  const workbook=XLSX.read(bytes,{type:'array',cellDates:true});
  Clinical.load(workbook);
  return makeSnapshot({
    ready:()=>document.querySelector('#prepare')?.isConnected === true,
    readWorkbook:async () => {
      const current=await readWorkbook();
      const expectedBytes=new Uint8Array(bytes), currentBytes=new Uint8Array(current);
      if (currentBytes.length!==expectedBytes.length||!currentBytes.every((value,i)=>value===expectedBytes[i]))
        throw Error('El Excel cambió durante la copia. Vuelve a intentarlo.');
      return current;
    },
    readStructured:() => {
      const comentarios=Object.fromEntries(Object.keys(localStorage).filter(key=>key.startsWith('nota__')).sort()
        .map(key=>[key,localStorage.getItem(key)]));
      const aprobaciones=JSON.parse(localStorage.getItem(Clinical.AUDIT)||'[]');
      if(!Array.isArray(aprobaciones))throw Error('El registro de aprobaciones no es válido.');
      return {medicacion:medication(workbook),citas_comentarios:comentarios,
        tension_arterial:Clinical.snapshot(),aprobaciones_medicacion:aprobaciones};
    },
    readPhotos:async pressure => {
      const photos=await ClinicalPhotos.pack(pressure);
      await ClinicalPhotos.unpack(pressure,photos);
      return photos;
    }
  });
}
