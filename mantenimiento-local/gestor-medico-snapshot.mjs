// Read-only exporter for the local Gestor Medico profile. Does not export browser
// settings, alarms/family accounts or document binaries outside the imported workbook.
const LIMIT=12*1024*1024; // lower than the encrypted envelope cap after base64 overhead.
const asHex=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('');
function b64(b){let s='';for(let i=0;i<b.length;i+=0x4000)s+=String.fromCharCode(...b.subarray(i,i+0x4000));return btoa(s);}
export async function makeSnapshot({ready,readWorkbook,readStructured,readPhotos}){
  if(!ready())throw Error('El historial todav\u00eda no est\u00e1 preparado.');
  const bytes=await readWorkbook();
  if(!(bytes instanceof ArrayBuffer)||bytes.byteLength<4||bytes.byteLength>LIMIT)throw Error('El Excel falta o supera el tama\u00f1o compatible.');
  const first=new Uint8Array(bytes);
  if(first[0]!==80||first[1]!==75||first[2]!==3||first[3]!==4)throw Error('Formato Excel no verificado.');
  const a=readStructured();
  const stable=JSON.stringify(a);
  const photos=await readPhotos(a.tension_arterial);
  const check=await readWorkbook();
  if(!(check instanceof ArrayBuffer)||check.byteLength!==bytes.byteLength||await asHex(check)!==await asHex(bytes)||!ready()||JSON.stringify(readStructured())!==stable)throw Error('El contenido cambi\u00f3 durante la copia; se comprobar\u00e1 de nuevo.');
  const snapshot={proyecto:'Gestor m\u00e9dico',version:3,exportado:new Date().toISOString(),excel_base64:b64(first),
    medicacion:a.medicacion,citas_comentarios:a.citas_comentarios,tension_arterial:a.tension_arterial,
    fotos_tension:photos,aprobaciones_medicacion:a.aprobaciones_medicacion};
  if(new TextEncoder().encode(JSON.stringify(snapshot)).length>16*1024*1024)throw Error('La copia completa supera el tama\u00f1o compatible.');
  return snapshot;
}
