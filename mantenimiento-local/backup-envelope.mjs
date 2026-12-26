const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", {fatal:true});
const V = 1, rounds = 600_000, FORMAT = "loren-health-backup", MAX = 16 * 1024 * 1024;
const DEFAULT_VOLATILE = ["exportedAt","exportado"];
const APPS = new Set(["nutrisalud","gestor-medico"]);
const hdrKeys = ["v","format","app","scope","kdf","cipher","iv","createdAt","fingerprint"];
const fail = () => { throw Error("Copia o clave no válida"); };

function clean(x) {
  if (x === null || typeof x === "string" || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) return x;
  if (Array.isArray(x)) return x.map(clean);
  if (!x || Object.getPrototypeOf(x)!==Object.prototype) fail();
  return Object.fromEntries(Object.keys(x).sort().map(k=>[k,clean(x[k])]));
}
const canonical = x => encoder.encode(JSON.stringify(clean(x)));
function b64(arr) {
  let s="";
  for(let i=0;i<arr.length;i+=0x4000) s+=String.fromCharCode(...arr.subarray(i,i+0x4000));
  return btoa(s);
}
function decode(s, size) {
  if(typeof s!=="string"||s.length>Math.ceil((size??(MAX+16))/3)*4) fail();
  const a=Uint8Array.from(atob(s),x=>x.charCodeAt(0));
  if(size!==undefined&&a.length!==size||b64(a)!==s) fail();
  return a;
}
function exact(x, keys) {
  if(!x||Object.getPrototypeOf(x)!==Object.prototype||Object.keys(x).length!==keys.length||keys.some(k=>!Object.hasOwn(x,k))) fail();
}
function context(app, scope) {
  if (!APPS.has(app)||typeof scope!=="string"||!/^[-_A-Za-z0-9]{12,90}$/.test(scope)) fail();
}
// Scope is an opaque random per-owner/dataset identifier, never an identity string.
// Keep separate scopes for replicas until a canonical sync/merge is guaranteed.
export const newScope = () => b64(crypto.getRandomValues(new Uint8Array(24))).replaceAll("+","-").replaceAll("/","_");
function header(e) { return Object.fromEntries(hdrKeys.map(k=>[k,e[k]])); }

export function newVault(app, scope) {
  context(app,scope);
  return Object.freeze({app,scope,salt:b64(crypto.getRandomValues(new Uint8Array(16)))});
}
export function lock(vault) {
  exact(vault,["app","scope","salt"]);
  const {app,scope,salt}=vault;
  context(app,scope);
  const saltBytes=decode(salt,16);
  let keys=null, epoch=0;
  const kdf=Object.freeze({name:"PBKDF2-SHA-256",rounds,salt});
  async function unlock(passphrase) {
    lockNow();
    if(typeof passphrase!=="string"||[...passphrase].length<20||passphrase.length>4096) fail();
    const ticket=epoch;
    const passBytes=encoder.encode(passphrase.normalize("NFC"));
    let bits;
    try {
      const material=await crypto.subtle.importKey("raw",passBytes,"PBKDF2",false,["deriveBits"]);
      bits=new Uint8Array(await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt:canonical({format:FORMAT,v:V,app,scope,salt:b64(saltBytes)}),iterations:rounds},material,512));
      const [enc,mac]=await Promise.all([
        crypto.subtle.importKey("raw",bits.subarray(0,32),"AES-GCM",false,["encrypt","decrypt"]),
        crypto.subtle.importKey("raw",bits.subarray(32),{name:"HMAC",hash:"SHA-256"},false,["sign"]),
      ]);
      if(epoch===ticket) keys={enc,mac};
      return epoch===ticket;
    }finally{passBytes.fill(0); bits?.fill(0);}
  }
  function lockNow(){keys=null;epoch++;}
  function active() {if(!keys) throw Error("Copia bloqueada"); return {keys,epoch};}
  function ensure(s) { if(keys!==s.keys || epoch!==s.epoch) throw Error("Copia bloqueada"); }
  async function digest(snapshot,s) {
    const payload=clean(snapshot);
    if (!payload||Object.getPrototypeOf(payload)!==Object.prototype) fail();
    for(const key of DEFAULT_VOLATILE) delete payload[key]; // Root fields only; item dates remain meaningful.
    return b64(new Uint8Array(await crypto.subtle.sign("HMAC",s.keys.mac,canonical({format:FORMAT,v:V,app,scope,payload}))));
  }
  async function seal(snapshot,s) {
    const body=canonical(snapshot);
    if(body.length>MAX) fail();
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const h={v:V,format:FORMAT,app,scope,kdf,cipher:"AES-256-GCM",iv:b64(iv),createdAt:new Date().toISOString(),fingerprint:await digest(snapshot,s)};
    const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:canonical(h),tagLength:128},s.keys.enc,body);
    ensure(s);
    return {...h,body:b64(new Uint8Array(ciphertext))};
  }
  async function open(e,s) {
    try {
      exact(e,[...hdrKeys,"body"]);
      exact(e.kdf,["name","rounds","salt"]);
      if(e.v!==V||e.format!==FORMAT||e.app!==app||e.scope!==scope||e.cipher!=="AES-256-GCM"||e.kdf.name!==kdf.name||e.kdf.rounds!==rounds||e.kdf.salt!==salt||typeof e.createdAt!=="string"||!Number.isFinite(Date.parse(e.createdAt))) fail();
      decode(e.fingerprint,32);
      const body=decode(e.body);
      if(body.length<16||body.length>MAX+16) fail();
      const p=JSON.parse(decoder.decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(e.iv,12),additionalData:canonical(header(e)),tagLength:128},s.keys.enc,body)));
      if(await digest(p,s)!==e.fingerprint) fail();
      ensure(s);
      return p;
    }catch{fail();}
  }
  async function checkAndSave({snapshot, fetchLatest, publish}) {
    // All adapters are inert while locked. Remote client must authenticate and enforce app/scope.
    const s=active();
    const latest=await fetchLatest();
    ensure(s);
    if(latest!==null) {
      // Verify authenticated duplicate, not just an untrusted hash or an upload acknowledgement.
      await open(latest,s);
      if(await digest(snapshot,s)===latest.fingerprint) {ensure(s); return {state:"unchanged"};}
    }
    const e=await seal(snapshot,s);
    ensure(s);
    // Adapter must conditionally publish versus the supplied latest identity, re-read exact bytes from Drive,
    // and only rotate its verified managed snapshots after successful authenticated readback.
    const returned=await publish(e,latest);
    const restored=await open(returned,s);
    if(returned.fingerprint!==e.fingerprint || returned.body!==e.body || returned.iv!==e.iv) fail();
    ensure(s);
    return {state:"verified"};
  }
  return Object.freeze({unlock, lock:lockNow, seal:p=>seal(p,active()), restore:e=>open(e,active()), checkAndSave});
}
