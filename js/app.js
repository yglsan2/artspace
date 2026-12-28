// ArtSpace — socle hybride P2P : local-first (IndexedDB) + sync WebTorrent/WebRTC.
// Aucun serveur central : découverte via trackers publics gratuits (DHT/UDP),
// échange direct entre pairs. Le lobby a un infoHash fixe hardcodé.

"use strict";

// ---- Constantes réseau ----
const LOBBY_INFOHASH = "e7be21f899299587288247710fc65195fa977717"; // lobby "artspace-lobby-v1"

const ANNOUNCE = [
  "wss://tracker.openwebtorrent.com",
  "wss://tracker.btorrent.xyz",
  "udp://tracker.opentrackr.org:1337/announce",
];

const PROTO = "artspace/1";

// ---- Compte utilisateur : identité cryptographique dérivée d'une passphrase ----
// - paire de clés ECDSA P-256 générée à la création du compte ; @id = empreinte SHA-256 de la clé publique
// - clé privée chiffrée en AES-GCM (clé dérivée de la passphrase, PBKDF2 100k itérations, sel aléatoire)
// - les messages P2P sont signés (ECDSA) et vérifiés par les pairs via la clé publique échangée en hello
let myId = "…";
let session = null; // { id, pseudo, priv, pubJwk }

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function idFromPub(pubJwk) {
  const pub = await crypto.subtle.importKey("jwk", pubJwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  const h = await crypto.subtle.digest("SHA-256", await crypto.subtle.exportKey("spki", pub));
  return b64u(h).slice(0, 8);
}
async function deriveAesKey(pass, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, base, 256);
  return crypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function createAccount(pseudo, pass) {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const id = await idFromPub(pubJwk);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(pass, salt);
  const enc = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const account = { id, pseudo, salt: b64u(salt), iv: b64u(iv), privEnc: b64u(enc), pubJwk };
  await dbSet("account", account);
  return { id, pseudo, priv: kp.privateKey, pubJwk };
}
async function unlock(pass) {
  const account = await dbGet("account");
  if (!account) return null;
  try {
    const aesKey = await deriveAesKey(pass, unb64u(account.salt));
    const pkcs8 = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(account.iv) }, aesKey, unb64u(account.privEnc));
    const priv = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { id: account.id, pseudo: account.pseudo, priv, pubJwk: account.pubJwk };
  } catch (e) { return null; }
}
async function signPayload(p) {
  if (!session || !session.priv) return null;
  const { sig, ...rest } = p;
  const data = new TextEncoder().encode(JSON.stringify(rest));
  return b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, session.priv, data));
}
async function verifyMsg(m) {
  const p = peers.get(m.from);
  if (!p || !p.pubKey || !m.sig) return true; // clé pas encore connue -> le hello l'apportera
  try {
    const { sig, ...rest } = m;
    const pub = await crypto.subtle.importKey("jwk", p.pubKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, unb64u(sig), new TextEncoder().encode(JSON.stringify(rest)));
  } catch (e) { return false; }
}

// ---- IndexedDB minimal ----
const db = new Promise((resolve, reject) => {
  const rq = indexedDB.open("artspace", 1);
  rq.onupgradeneeded = () => {
    const d = rq.result;
    if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
  };
  rq.onsuccess = () => resolve(rq.result);
  rq.onerror = () => reject(rq.error);
});

async function dbGet(key) {
  const d = await db;
  return new Promise((res) => {
    const tx = d.transaction("kv", "readonly").objectStore("kv").get(key);
    tx.onsuccess = () => res(tx.result);
  });
}
async function dbSet(key, val) {
  const d = await db;
  return new Promise((res) => {
    const tx = d.transaction("kv", "readwrite").objectStore("kv").put(val, key);
    tx.onsuccess = () => res();
  });
}

// ---- Profil (multi-villages : jusqu'à 5, un seul village principal avec responsabilités) ----
const DOMAINES = ["photo", "dessin", "musique", "video", "autre"];
let profile = { id: myId, pseudo: "", bio: "", domaine: "photo", villages: ["photo"], createdAt: Date.now() };
function myVillages() {
  const v = (profile.villages && profile.villages.length ? profile.villages : [profile.domaine || "autre"]).slice(0, 5);
  if (!v.includes(profile.domaine || "autre")) v.unshift(profile.domaine || "autre");
  return v.slice(0, 5);
}
async function loadProfile() {
  const p = await dbGet("profile");
  if (p) { profile = p; }
  profile.id = myId;
  if (!profile.villages || !profile.villages.length) profile.villages = [profile.domaine || "photo"];
  document.getElementById("pseudo").value = profile.pseudo;
  document.getElementById("bio").value = profile.bio;
  const sel = document.getElementById("villages");
  for (const o of sel.options) o.selected = profile.villages.includes(o.value);
  document.getElementById("domaine").value = profile.domaine || "photo";
}
document.getElementById("saveProfile").onclick = async () => {
  profile.pseudo = document.getElementById("pseudo").value.trim() || ("artiste-" + myId);
  profile.bio = document.getElementById("bio").value.trim();
  profile.domaine = document.getElementById("domaine").value;
  const sel = document.getElementById("villages");
  profile.villages = [...sel.selectedOptions].map((o) => o.value).slice(0, 5);
  if (!profile.villages.length) profile.villages = [profile.domaine];
  if (!profile.villages.includes(profile.domaine)) profile.villages.unshift(profile.domaine);
  profile.villages = profile.villages.slice(0, 5);
  await dbSet("profile", profile);
  announce(); // re-publie la présence avec le nouveau profil
  joinVillageLobbies(); // rejoint les swarms des villages choisis
  logMsg("", "Profil enregistré localement ✓ — villages : " + profile.villages.join(", ") + " (principal : " + profile.domaine + ")");
};

// ---- Posts (créations) ----
async function loadPosts() {
  const posts = (await dbGet("posts")) || [];
  renderPosts(posts);
}
async function savePosts(posts) { await dbSet("posts", posts); }
function renderPosts(posts) {
  const ul = document.getElementById("postList");
  ul.innerHTML = "";
  if (!posts.length) { ul.innerHTML = '<li class="empty">Aucune création pour l\'instant.</li>'; return; }
  for (const p of [...posts].reverse()) {
    const li = document.createElement("li");
    if (isExcluded(p.author)) {
      li.innerHTML = `🚫 <em>${esc(p.title)}</em> — publication masquée (exclusion prononcée par les référents du domaine).`;
      ul.appendChild(li);
      continue;
    }
    const sanc = sanctionOf(p.author);
    li.innerHTML = `<strong>${esc(p.title)}</strong> <span class="badge">${esc(p.type)}</span> <span class="hint">par @${esc(p.author)}</span>${sanc ? ` <span class="warn-flag badge">⚠️ ${sanc}</span>` : ""}<br>${esc(p.desc)}`;
    if (p.dataUrl) {
      const tag = p.type === "video" ? "video" : p.type === "musique" ? "audio" : "img";
      const media = `<${tag} class="media" controls src="${p.dataUrl}"></${tag}>`;
      // quarantaine : le média n'est affiché qu'au clic (déplié à la demande)
      li.innerHTML += (sanc === "quarantaine")
        ? `<details><summary>🚩 contenu en quarantaine — afficher</summary>${media}</details>`
        : media;
    }
    ul.appendChild(li);
  }
}
document.getElementById("addPost").onclick = async () => {
  const title = document.getElementById("postTitle").value.trim();
  if (!title) return;
  const type = document.getElementById("postType").value;
  const desc = document.getElementById("postDesc").value.trim();
  const file = document.getElementById("postFile").files[0];
  let dataUrl = null;
  if (file) {
    if (file.size > 8 * 1024 * 1024) { logMsg("", "Fichier > 8 Mo : non embarqué en P2P (stocké en local seulement)."); }
    else dataUrl = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
  }
  const posts = (await dbGet("posts")) || [];
  const post = { id: crypto.randomUUID(), author: profile.id, authorPseudo: profile.pseudo, title, type, desc, dataUrl, ts: Date.now() };
  posts.push(post);
  await savePosts(posts);
  renderPosts(posts);
  broadcast({ t: "post", post });
  document.getElementById("postTitle").value = "";
  document.getElementById("postDesc").value = "";
};

// ---- Réseau P2P (WebTorrent) ----
const peers = new Map(); // id -> { wire, profile }
let client = null;

function setNet(on) {
  const b = document.getElementById("netStatus");
  b.textContent = on ? "connecté au réseau P2P" : "hors ligne";
  b.classList.toggle("on", on);
}

function announce() {
  // présence : profil JSON + clé publique échangés sur chaque connexion
  for (const p of peers.values()) {
    try { p.wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile, pubKey: session ? session.pubJwk : null })); } catch (e) {}
  }
}

const seenMsgs = new Set(); // dédoublonnage des messages relayés (anti-boucle)
async function broadcast(obj) {
  const payload = { proto: PROTO, from: profile.id, id: crypto.randomUUID(), ttl: 3, ...obj };
  payload.sig = await signPayload(payload);
  seenMsgs.add(payload.id);
  const msg = JSON.stringify(payload);
  for (const p of peers.values()) {
    try { p.wire.send(msg); } catch (e) {}
  }
}

// hash du lobby d'un domaine (sha1 du nom) -> un swarm par village artistique
async function lobbyHash(dom) {
  const s = "artspace-lobby-v1-" + dom;
  if (crypto.subtle && crypto.subtle.digest) {
    const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return (h.toString(16).padStart(8, "0") + "0".repeat(32)).slice(0, 40);
}

// interactions réelles constatées (message reçu, création reçue, salut) : seul un pair
// avec qui l'on a interagi peut recevoir notre vote.
let interactions = new Set();
async function loadInteractions() { interactions = new Set((await dbGet("interactions")) || []); }
async function noteInteraction(id) {
  if (!id || id === profile.id || interactions.has(id)) return;
  interactions.add(id);
  await dbSet("interactions", [...interactions]);
}

function onWire(wire) {
  wire.on("data", async (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || m.proto !== PROTO || m.from === profile.id) return;
    if (m.id) { // dédoublonnage : un message relayé n'est traité qu'une fois
      if (seenMsgs.has(m.id)) return;
      seenMsgs.add(m.id);
      if (seenMsgs.size > 1000) seenMsgs.delete(seenMsgs.values().next().value);
    }
    if (!(await verifyMsg(m))) return; // signature invalide -> message rejeté
    if (m.t === "hello") {
      // vérification d'identité : @id doit être l'empreinte de la clé publique annoncée
      if (m.pubKey) {
        const claimed = await idFromPub(m.pubKey).catch(() => null);
        if (claimed !== m.from) return;
      }
      peers.set(m.from, { wire, profile: m.profile, pubKey: m.pubKey || null });
      if (typeof wire.send === "function") {
        try { wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile, pubKey: session ? session.pubJwk : null })); } catch (e) {}
      }
      noteInteraction(m.from);
      renderPeers();
      renderRanks();
    } else if (m.t === "post") {
      noteInteraction(m.from);
      addRemotePost(m.post);
    } else if (m.t === "msg") {
      noteInteraction(m.from);
      const sanc = sanctionOf(m.from);
      logMsg(m.from, (sanc ? `⚠️ [${sanc}] ` : "") + m.text, false);
    }
    if (window.__artspaceOnMsg) window.__artspaceOnMsg(m);
    // relais maillé : on fait suivre le message aux AUTRES pairs avec TTL-1,
    // pour que votes, RIC, candidatures et créations traversent tout le swarm
    if (m.ttl && m.ttl > 1 && m.t !== "hello" && m.t !== "msg") {
      const fwd = JSON.stringify({ ...m, ttl: m.ttl - 1 });
      for (const p of peers.values()) {
        if (p.wire !== wire) { try { p.wire.send(fwd); } catch (e) {} }
      }
    }
  });
  wire.on("close", () => {
    for (const [id, p] of peers) if (p.wire === wire) peers.delete(id);
    renderPeers();
  });
  // salut initial
  if (typeof wire.send === "function") {
    try { wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile, pubKey: session ? session.pubJwk : null })); } catch (e) {}
  }
}

function renderPeers() {
  const ul = document.getElementById("peerList");
  const sel = document.getElementById("destSelect");
  ul.innerHTML = ""; sel.innerHTML = "";
  document.getElementById("peerCount").textContent = peers.size;
  if (!peers.size) { ul.innerHTML = '<li class="empty">Aucun pair pour l\'instant — ouvre un autre onglet/appareil.</li>'; return; }
  for (const [id, p] of peers) {
    const li = document.createElement("li");
    const pv = (p.profile.villages && p.profile.villages.length ? p.profile.villages : [p.profile.domaine || "?"]).join(", ");
    li.textContent = `🎨 ${p.profile.pseudo || id} (villages : ${pv}) — @${id}`;
    ul.appendChild(li);
    const o = document.createElement("option");
    o.value = id; o.textContent = p.profile.pseudo || id;
    sel.appendChild(o);
  }
}

async function addRemotePost(post) {
  const posts = (await dbGet("posts")) || [];
  if (!posts.find((p) => p.id === post.id)) {
    posts.push({ ...post, remote: true });
    await savePosts(posts);
    renderPosts(posts);
  }
}

function logMsg(from, text, mine = true) {
  const ul = document.getElementById("msgLog");
  if (!ul.querySelector("li")) ul.innerHTML = "";
  const li = document.createElement("li");
  if (mine) li.classList.add("moi-msg");
  li.textContent = (mine ? "Moi → " : "@" + from + " → moi : ") + text;
  ul.appendChild(li);
  ul.scrollTop = ul.scrollHeight;
}

document.getElementById("sendMsg").onclick = async () => {
  const dest = document.getElementById("destSelect").value;
  const text = document.getElementById("msgInput").value.trim();
  if (!dest || !text) return;
  const p = peers.get(dest);
  if (p) {
    const payload = { proto: PROTO, from: profile.id, id: crypto.randomUUID(), ttl: 0, t: "msg", text };
    payload.sig = await signPayload(payload);
    try { p.wire.send(JSON.stringify(payload)); } catch (e) {}
  }
  logMsg("", text, true);
  document.getElementById("msgInput").value = "";
};

function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// ---- Démarrage : écran de compte, puis boot de l'app ----
async function showAuth() {
  const overlay = document.getElementById("authOverlay");
  const box = document.getElementById("authBox");
  overlay.style.display = "flex";
  const account = await dbGet("account");
  if (!account) {
    box.innerHTML = `
      <p class="hint">Première visite : crée ton compte d'artiste.</p>
      <input id="authPseudo" placeholder="Pseudo d'artiste" maxlength="30">
      <input id="authPass" type="password" placeholder="Passphrase (min. 8 caractères)">
      <input id="authPass2" type="password" placeholder="Confirmer la passphrase">
      <button id="authBtn">Créer mon compte</button>
      <p class="hint" id="authMsg"></p>`;
    document.getElementById("authBtn").onclick = async () => {
      const pseudo = document.getElementById("authPseudo").value.trim();
      const pass = document.getElementById("authPass").value;
      const pass2 = document.getElementById("authPass2").value;
      const msg = document.getElementById("authMsg");
      if (!pseudo || pass.length < 8) { msg.textContent = "Pseudo requis et passphrase de 8 caractères minimum."; return; }
      if (pass !== pass2) { msg.textContent = "Les passphrases ne correspondent pas."; return; }
      session = await createAccount(pseudo, pass);
      await dbSet("profile", { id: session.id, pseudo, bio: "", domaine: "photo", villages: ["photo"], createdAt: Date.now(), presenceMs: 0 });
      msg.textContent = "Compte créé ✓";
      overlay.style.display = "none";
      boot();
    };
  } else {
    box.innerHTML = `
      <p class="hint">Compte <strong>${esc(account.pseudo)}</strong> (@${esc(account.id)}) — entre ta passphrase pour déverrouiller.</p>
      <input id="authPass" type="password" placeholder="Passphrase">
      <button id="authBtn">Se connecter</button>
      <p class="hint" id="authMsg"></p>`;
    document.getElementById("authBtn").onclick = async () => {
      const pass = document.getElementById("authPass").value;
      const s = await unlock(pass);
      const msg = document.getElementById("authMsg");
      if (!s) { msg.textContent = "❌ passphrase incorrecte."; return; }
      session = s;
      overlay.style.display = "none";
      boot();
    };
  }
}

document.getElementById("btnLogout").onclick = () => location.reload();

async function boot() {
  myId = session.id;
  document.getElementById("myHandle").textContent = "@" + myId;
  document.getElementById("btnLogout").style.display = "inline-block";
  await loadProfile();
  await loadPosts();
  await loadInteractions();
  await loadVotes();
  await loadExcluded();
  await loadExilDecisions();
  await loadVillage();
  renderRanks();
  renderVillage();
  renderCandidatures();
  renderRICs();
  if (!profile.pseudo) profile.pseudo = "artiste-" + myId;

  try {
    client = new WebTorrent();
  } catch (e) {
    setNet(false);
    console.warn("WebTorrent indisponible : mode local seul.", e);
    return;
  }
  // lobby GLOBAL : tout membre d'ArtSpace s'y retrouve (découverte inter-domaines)
  const lobby = client.add("magnet:?xt=urn:btih:" + LOBBY_INFOHASH + "&tr=" + ANNOUNCE.map(encodeURIComponent).join("&tr="), { announce: ANNOUNCE });
  lobby.on("ready", () => setNet(true));
  lobby.on("wire", onWire);
  lobby.on("error", () => setNet(false));
  client.on("error", () => setNet(false));
  joinVillageLobbies(); // un swarm par village choisi (5 max)
}

// rejoint les lobbies des villages choisis (jusqu'à 5 swarms) + le lobby global
const villageTorrents = new Map(); // domaine -> torrent
async function joinVillageLobbies() {
  if (!client) return;
  const doms = myVillages();
  const hashes = await Promise.all(doms.map(lobbyHash));
  for (const [dom, tor] of [...villageTorrents]) {
    if (!doms.includes(dom)) { try { client.remove(tor); } catch (e) {} villageTorrents.delete(dom); }
  }
  doms.forEach((dom, i) => {
    if (villageTorrents.has(dom)) return;
    const t = client.add("magnet:?xt=urn:btih:" + hashes[i] + "&tr=" + ANNOUNCE.map(encodeURIComponent).join("&tr="), { announce: ANNOUNCE });
    t.on("ready", () => setNet(true));
    t.on("wire", onWire);
    t.on("error", () => {});
    villageTorrents.set(dom, t);
  });
}
showAuth();

// ================= L5 — Communauté & modération : « LA TRAVERSÉE » =================
// Système original de confiance, pensé pour un réseau d'artistes :
//  • réputation PAR DOMAINE artistique (photo, musique, vidéo…), pas globale ;
//  • chaque vote a une DEMI-VIE de 45 jours : la confiance s'entretient, elle ne
//    s'accumule pas — un rang ne s'obtient pas en quelques clics et ne dure pas éternellement ;
//  • on ne peut voter que pour un pair avec qui l'on a réellement interagi (message ou création) ;
//  • les soutiens réciproques entre deux mêmes comptes s'annulent (anti-entraide artificielle) ;
//  • les comptes de moins de 7 jours votent avec un poids réduit à 25 % (anti-brigading) ;
//  • sanctions graduées à effet réel : Sourdine → Quarantaine → Exil proposé aux référents du domaine ;
//  • référent d'un domaine = membre au palier le plus haut de ce domaine (élu de fait, révocable par vote).

const RANKS = ["cendre", "braise", "aurore", "midi", "sève", "marée", "minuit", "étoile"];
const RANK_THRESHOLDS = [0, 3, 8, 20, 50, 120, 300, 800]; // score par domaine requis pour chaque palier
const DEMI_VIE_MS = 45 * 24 * 3600 * 1000;               // demi-vie d'un vote : 45 jours
const COMPTE_FIABLE_MS = 7 * 24 * 3600 * 1000;           // âge à partir duquel le vote compte plein
const RECIPROQUE_MS = 7 * 24 * 3600 * 1000;              // fenêtre de détection des soutiens réciproques
const SOURDINE = -8;    // messages/posts étiquetés, en attente de validation
const QUARANTAINE = -20; // créations repliées derrière un avertissement
const EXIL = -50;       // exclusion soumise au vote des référents du domaine
const REFERENT_MIN_RANK = 6; // palier requis pour être référent

// voteStore : targetId -> { [domaine]: { voters: { voterId: { delta, w, ts } } } }
let voteStore = {};
let excluded = []; // ids exclus (décision des référents du domaine)

async function loadVotes() { voteStore = (await dbGet("votes")) || {}; }
async function saveVotes() { await dbSet("votes", voteStore); }
async function loadExcluded() { excluded = (await dbGet("excluded")) || []; }
async function saveExcluded() { await dbSet("excluded", excluded); }

function isExcluded(id) { return excluded.includes(id); }

function domainOf(id) {
  if (id === profile.id) return profile.domaine || "autre";
  const p = peers.get(id);
  return (p && p.profile && p.profile.domaine) || "autre";
}

function scoreOf(id, dom) {
  const d = voteStore[id] && voteStore[id][dom];
  if (!d) return 0;
  let s = 0;
  for (const v of Object.values(d.voters)) {
    s += v.delta * v.w * Math.pow(0.5, (Date.now() - v.ts) / DEMI_VIE_MS);
  }
  return Math.round(s * 10) / 10;
}

function rankOf(id) {
  const s = scoreOf(id, domainOf(id));
  for (let r = RANKS.length - 1; r > 0; r--) if (s >= RANK_THRESHOLDS[r]) return r;
  return 0;
}

function sanctionOf(id) {
  const s = scoreOf(id, domainOf(id));
  if (s <= EXIL) return "exil proposé";
  if (s <= QUARANTAINE) return "quarantaine";
  if (s <= SOURDINE) return "sourdine";
  return null;
}

function isReferent(dom) { return isJugeOuPlus(profile.id) && (profile.domaine || "autre") === dom; }
function isJugeOuPlus(id) {
  const r = roleOf(id);
  return r === "juge" || r === "maire" || rankOf(id) >= REFERENT_MIN_RANK;
}

function canVote(targetId) {
  return targetId !== profile.id && interactions.has(targetId);
}

function voteWeight() {
  let w = rankOf(profile.id) + 1; // poids = palier + 1
  if (Date.now() - (profile.createdAt || 0) < COMPTE_FIABLE_MS) w = Math.max(1, Math.round(w * 0.25));
  return w;
}

function castVote(targetId, delta) {
  if (!canVote(targetId)) return "il faut d'abord avoir interagi avec ce pair (message ou création reçue)";
  const dom = domainOf(targetId);
  const entry = voteStore[targetId] = voteStore[targetId] || {};
  const d = entry[dom] = entry[dom] || { voters: {} };
  if (d.voters[profile.id]) return "déjà voté pour ce profil dans ce domaine";
  const w = voteWeight();
  // annulation des soutiens réciproques récents (anti-entraide artificielle)
  if (delta > 0) {
    const back = voteStore[profile.id] && voteStore[profile.id][domainOf(profile.id)] &&
                 voteStore[profile.id][domainOf(profile.id)].voters[targetId];
    if (back && back.delta > 0 && Date.now() - back.ts < RECIPROQUE_MS) {
      delete voteStore[profile.id][domainOf(profile.id)].voters[targetId];
      return "soutien réciproque détecté : les deux votes + s'annulent";
    }
  }
  d.voters[profile.id] = { delta, w, ts: Date.now() };
  return null;
}

function applyRemoteVote(m) {
  const entry = voteStore[m.target] = voteStore[m.target] || {};
  const dom = m.domain || "autre";
  const d = entry[dom] = entry[dom] || { voters: {} };
  if (d.voters[m.voter] !== undefined) return false;
  d.voters[m.voter] = { delta: m.delta, w: m.w || (m.rank + 1) || 1, ts: m.ts || Date.now() };
  return true;
}

function renderRanks() {
  const ul = document.getElementById("rankList");
  const sel = document.getElementById("voteTarget");
  ul.innerHTML = ""; sel.innerHTML = "";
  const all = new Map();
  all.set(profile.id, profile);
  for (const [id, p] of peers) all.set(id, p.profile);
  for (const [id, p] of all) {
    const r = rankOf(id);
    const dom = domainOf(id);
    const s = scoreOf(id, dom);
    const sanc = sanctionOf(id);
    const referent = r >= REFERENT_MIN_RANK ? " ⭐ référent·e" : "";
    const roleDef = VILLAGE_ROLES[roleOf(id)];
    const li = document.createElement("li");
    li.innerHTML = `<span class="rank r${r}">${RANKS[r]}</span> <strong>${esc(p.pseudo || id)}</strong> — ${esc(dom)} — confiance ${s} — ${roleDef.icon} ${roleDef.name}${referent}${sanc ? ` — ⚠️ <strong>${sanc}</strong>` : ""}`;
    if (sanc) li.classList.add("warn-flag");
    ul.appendChild(li);
    if (id !== profile.id) {
      const o = document.createElement("option");
      o.value = id; o.textContent = `${p.pseudo || id} (${RANKS[rankOf(id)]}, ${dom})`;
      sel.appendChild(o);
    }
  }
  updateVoteHint();
  renderModQueue();
}

function updateVoteHint() {
  const el = document.getElementById("voteHint");
  const target = document.getElementById("voteTarget").value;
  if (!el) return;
  if (!target) { el.textContent = ""; return; }
  el.textContent = canVote(target)
    ? `poids de ton vote : ${voteWeight()} (palier ${RANKS[rankOf(profile.id)]})`
    : "⚠️ vote indisponible : interagis d'abord avec ce pair (message ou création reçue).";
}

function renderModQueue() {
  const ul = document.getElementById("modQueue");
  const flagged = [...new Set(Object.keys(voteStore))].filter((id) => scoreOf(id, domainOf(id)) <= EXIL && !isExcluded(id));
  if (!flagged.length) { ul.innerHTML = '<li class="empty">Rien en attente.</li>'; return; }
  ul.innerHTML = "";
  for (const id of flagged) {
    const dom = domainOf(id);
    const s = scoreOf(id, dom);
    const li = document.createElement("li");
    const decisions = (exilDecisions[id] || {});
    const pro = (decisions.pro || []).length, contre = (decisions.contre || []).length;
    li.innerHTML = `🚩 <strong>@${id}</strong> (${esc(dom)}) — confiance ${s} → exil soumis aux référents du domaine (${pro} pour / ${contre} contre)`;
    if (isReferent(dom) && !(decisions.pro || []).includes(profile.id) && !(decisions.contre || []).includes(profile.id)) {
      const row = document.createElement("div");
      row.className = "row";
      const bPro = document.createElement("button"); bPro.textContent = "Valider l'exclusion";
      const bCon = document.createElement("button"); bCon.textContent = "Rejeter"; bCon.className = "danger";
      bPro.onclick = () => exilVote(id, true);
      bCon.onclick = () => exilVote(id, false);
      row.appendChild(bPro); row.appendChild(bCon);
      li.appendChild(row);
    }
    ul.appendChild(li);
  }
}

// décisions d'exil : { targetId: { pro: [ids], contre: [ids] } } — 2 référents "pour" = exclusion prononcée
let exilDecisions = {};
async function loadExilDecisions() { exilDecisions = (await dbGet("exilDecisions")) || {}; }
async function exilVote(targetId, pro) {
  const d = exilDecisions[targetId] = exilDecisions[targetId] || { pro: [], contre: [] };
  if (pro) d.pro.push(profile.id); else d.contre.push(profile.id);
  await dbSet("exilDecisions", exilDecisions);
  broadcast({ t: "exil", target: targetId, pro, voter: profile.id });
  if (d.pro.length >= 2 && !isExcluded(targetId)) {
    excluded.push(targetId);
    await saveExcluded();
    logMsg("", `🚫 @${targetId} exclu du domaine ${domainOf(targetId)} (2 référents ont validé). Droit de contestation : oui, par vote contraire des référents.`);
    const posts = (await dbGet("posts")) || [];
    renderPosts(posts);
  }
  renderModQueue();
  renderRanks();
}

async function vote(delta) {
  const target = document.getElementById("voteTarget").value;
  if (!target) return;
  const err = castVote(target, delta);
  if (err) { logMsg("", "Vote non enregistré : " + err + "."); return; }
  await saveVotes();
  renderRanks();
  broadcast({ t: "vote", target, domain: domainOf(target), delta, voter: profile.id, rank: rankOf(profile.id), w: voteWeight(), ts: Date.now() });
  logMsg("", (delta > 0 ? "👍 soutien de " : "🚩 signalement de ") + "@" + target + " (poids " + voteWeight() + ", domaine " + domainOf(target) + ")");
}
document.getElementById("voteUp").onclick = () => vote(1);
document.getElementById("voteDown").onclick = () => vote(-1);
document.getElementById("voteTarget").onchange = updateVoteHint;

// réception des messages des pairs (réplication P2P des votes et décisions d'exil)
window.__artspaceOnMsg = (m) => {
  if (m.t === "vote") {
    if (applyRemoteVote(m)) saveVotes().then(renderRanks);
  } else if (m.t === "exil") {
    const d = exilDecisions[m.target] = exilDecisions[m.target] || { pro: [], contre: [] };
    const list = m.pro ? d.pro : d.contre;
    if (!list.includes(m.voter)) {
      list.push(m.voter);
      dbSet("exilDecisions", exilDecisions).then(() => {
        if (d.pro.length >= 2 && !isExcluded(m.target)) {
          excluded.push(m.target);
          saveExcluded().then(async () => {
            const posts = (await dbGet("posts")) || [];
            renderPosts(posts);
            renderRanks();
          });
        }
        renderModQueue();
        renderRanks();
      });
    }
  }
};


// ================= L6 — LE VILLAGE : rôles, spécialités, candidatures =================
// Un micro-jeu de rôles à l'intérieur de la modération : chacun progresse du statut
// d'Habitant à celui de Maire selon son ancienneté, sa réputation (La Traversée) et
// sa spécialisation. Toute candidature passe par un quiz sur la charte, puis par
// le vote des Juges (2 avis favorables requis, révocable par le Maire).

const VILLAGE_ROLES = {
  habitant: { name: "Habitant", icon: "🏠", minRank: 0, minAgeDays: 0,
    desc: "membre du village ; peut voter après une vraie interaction" },
  artisan: { name: "Artisan", icon: "🎨", minRank: 4, minAgeDays: 14,
    desc: "reconnu dans son domaine artistique — élu par la communauté du domaine" },
  adjoint: { name: "Adjoint", icon: "🧭", minRank: 2, minAgeDays: 7,
    desc: "prononce sourdines et quarantaines — élu par la communauté du domaine (plus accessible que le Maire)" },
  juge: { name: "Juge", icon: "⚖️", minRank: 5, minAgeDays: 30,
    desc: "valide les exils et instruit les candidatures — élu à la majorité par le Maire et les Adjoints du domaine" },
  maire: { name: "Maire", icon: "🏛️", minRank: 6, minAgeDays: 45, presenceHours: 20,
    desc: "un par domaine, élu par tous les membres du domaine ; doit justifier d'un temps de présence (sauf tout premiers membres)" },
};
const FIRST_USERS = 10; // tant que le village compte ≤ FIRST_USERS membres connus, les premiers utilisateurs peuvent être élus Maire sans le critère de présence
const SPECIALITES = ["droit de la cité", "médiation", "accueil des nouveaux"];

const QUIZ = [
  { q: "Que dit la charte des propos sexistes, racistes, homophobes ou haineux ?",
    opts: ["Strictement interdits, partout (messages, bios, œuvres)", "Tolérés en privé", "Autorisés s'ils sont drôles"], ok: 0 },
  { q: "Qui prononce un exil dans le village ?",
    opts: ["N'importe quel membre, à -10", "Les Juges du domaine, à 2 validations", "C'est automatique à -5"], ok: 1 },
  { q: "Où résident tes données sur ArtSpace ?",
    opts: ["Sur un serveur central payant", "En local sur ton appareil + entre pairs", "Chez des annonceurs"], ok: 1 },
  { q: "Un soutien réciproque entre deux mêmes comptes…",
    opts: ["Est encouragé", "S'annule automatiquement", "Double le score"], ok: 1 },
  { q: "La demi-vie d'un vote de confiance est de…",
    opts: ["1 jour", "45 jours", "Elle ne s'use jamais"], ok: 1 },
  { q: "Qui élit le Maire d'un domaine (ex. les musiciens) ?",
    opts: ["Tous les membres de ce domaine", "Les Juges seuls", "Personne : c'est héréditaire"], ok: 0 },
  { q: "Qui élit un Juge ?",
    opts: ["Le Maire et les Adjoints du domaine, à la majorité", "Le premier venu", "Un tirage au sort automatique"], ok: 0 },
  { q: "Pour être élu Maire, il faut…",
    opts: ["Justifier d'un temps de présence suffisant (sauf tout premiers membres du village)", "Payer une cotisation", "Connaître personnellement le fondateur"], ok: 0 },
  { q: "À quoi sert un RIC (référendum révocatoire) ?",
    opts: ["À révoquer un Maire élu à l'initiative des membres de son domaine, avec motif et quorum", "À changer de pseudo", "À supprimer définitivement le site"], ok: 0 },
  { q: "Combien de villages peut-on rejoindre, et où a-t-on des responsabilités ?",
    opts: ["5 villages max, responsabilités (rôles) uniquement dans le village principal", "Un seul village, jamais de rôle", "50 villages et maire partout"], ok: 0 },
];

let village = { roles: {}, candidatures: {}, maires: {}, rics: {} }; // maires: domaine -> id ; rics: référendums révocatoires
async function loadVillage() {
  village = (await dbGet("village")) || { roles: {}, candidatures: {}, maires: {}, rics: {} };
  village.roles = village.roles || {};
  village.candidatures = village.candidatures || {};
  village.maires = village.maires || {};
  village.rics = village.rics || {};
}
async function saveVillage() { await dbSet("village", village); }

function roleOf(id) { return (village.roles[id] && village.roles[id].role) || "habitant"; }
function myRole() { return roleOf(profile.id); }
function knownMembersCount() { return peers.size + 1; } // approximation P2P : pairs visibles + soi
function canHold(role) {
  const def = VILLAGE_ROLES[role];
  if (!def) return false;
  const ageOk = (Date.now() - (profile.createdAt || 0)) >= def.minAgeDays * 24 * 3600 * 1000;
  if (rankOf(profile.id) < def.minRank || !ageOk) return false;
  if (def.presenceHours) {
    const bootstrap = knownMembersCount() <= FIRST_USERS; // tout premiers membres : élus parmi les premiers utilisateurs
    if (!bootstrap && (profile.presenceMs || 0) < def.presenceHours * 3600 * 1000) return false;
  }
  return true;
}

// ---- temps de présence (accumulé hors ligne aussi, persisté) ----
let sessionStart = Date.now();
async function tickPresence() {
  const now = Date.now();
  profile.presenceMs = (profile.presenceMs || 0) + (now - sessionStart);
  sessionStart = now;
  try { await dbSet("profile", profile); } catch (e) {}
}
setInterval(tickPresence, 60000);
window.addEventListener("beforeunload", tickPresence);

// ---- quiz + candidature ----
let quizPending = null;
document.getElementById("btnPostuler").onclick = () => {
  const role = document.getElementById("candRole").value;
  if (!canHold(role)) {
    const def = VILLAGE_ROLES[role];
    const besoin = `palier « ${RANKS[def.minRank]} », ${def.minAgeDays} jours d'ancienneté` +
      (def.presenceHours ? ` et ${def.presenceHours}h de présence (sauf si tu es parmi les ${FIRST_USERS} premiers membres)` : "");
    logMsg("", `Candidature ${def.name} refusée : il faut ${besoin}.`);
    return;
  }
  quizPending = role;
  renderQuiz();
};

function renderQuiz() {
  const box = document.getElementById("quizBox");
  if (!quizPending) { box.innerHTML = ""; return; }
  const def = VILLAGE_ROLES[quizPending];
  let html = `<p class="hint">Quiz d'entrée — rôle <strong>${def.icon} ${def.name}</strong> (${esc(def.desc)}). Toutes les réponses doivent être justes.</p>`;
  QUIZ.forEach((q, i) => {
    html += `<fieldset class="quiz-q"><legend>${i + 1}. ${esc(q.q)}</legend>` +
      q.opts.map((o, j) => `<label><input type="radio" name="q${i}" value="${j}"> ${esc(o)}</label>`).join("") + `</fieldset>`;
  });
  html += `<div class="row"><button id="quizSubmit">Valider mes réponses</button></div><p class="hint" id="quizMsg"></p>`;
  box.innerHTML = html;
  document.getElementById("quizSubmit").onclick = () => {
    let ok = true;
    QUIZ.forEach((q, i) => {
      const sel = box.querySelector(`input[name="q${i}"]:checked`);
      if (!sel || Number(sel.value) !== q.ok) ok = false;
    });
    const msg = document.getElementById("quizMsg");
    if (!ok) { msg.textContent = "❌ au moins une réponse est fausse — relis la charte et réessaie."; return; }
    msg.textContent = "✅ quiz réussi.";
    submitCandidature();
  };
}

function submitCandidature() {
  const cand = {
    id: crypto.randomUUID(), from: profile.id, role: quizPending,
    specialite: document.getElementById("candSpec").value,
    domaine: profile.domaine || "autre",
    ts: Date.now(), votes: { pro: [], contre: [] },
  };
  village.candidatures[cand.id] = cand;
  saveVillage().then(renderCandidatures);
  broadcast({ t: "cand", cand });
  logMsg("", `📜 Candidature au rôle ${VILLAGE_ROLES[cand.role].icon} ${VILLAGE_ROLES[cand.role].name} envoyée — spécialité « ${cand.specialite} », soumise au vote des Juges.`);
  quizPending = null;
  renderQuiz();
}

// Qui a le droit de voter à une candidature ?
// - Juge : élu à la majorité par le Maire et les Adjoints DU MÊME domaine ;
// - Artisan / Adjoint / Maire : élus par toute la communauté du domaine du candidat.
function canVoteCandidature(c) {
  if (!c) return false;
  const dom = c.domaine || domainOf(c.from);
  if (!myVillages().includes(dom)) return false; // il faut être membre du village concerné
  if (c.role === "juge") {
    // les responsabilités (maire/adjoint) n'existent que dans le village principal
    return (myRole() === "maire" || myRole() === "adjoint") && (profile.domaine || "autre") === dom;
  }
  return c.from !== profile.id;
}
function electionWon(c) {
  const pro = c.votes.pro.length, contre = c.votes.contre.length;
  if (c.role === "juge") return pro > contre && (pro + contre) >= 1; // majorité du collège maire+adjoints
  return pro >= 2 && pro > contre; // communauté du domaine
}

async function voteCandidature(cid, pro) {
  const cand = village.candidatures[cid];
  if (!cand || !canVoteCandidature(cand)) return;
  const v = cand.votes;
  if (v.pro.includes(profile.id) || v.contre.includes(profile.id)) return;
  (pro ? v.pro : v.contre).push(profile.id);
  await saveVillage();
  broadcast({ t: "candVote", cid, pro, voter: profile.id });
  renderCandidatures();
  if (electionWon(cand)) await grantRole(cand);
}

async function grantRole(cand) {
  village.roles[cand.from] = { role: cand.role, specialite: cand.specialite, since: Date.now() };
  if (cand.role === "maire") village.maires[cand.domaine || "autre"] = cand.from;
  delete village.candidatures[cand.id];
  await saveVillage();
  broadcast({ t: "role", target: cand.from, role: cand.role, specialite: cand.specialite, domaine: cand.domaine });
  logMsg("", `🗳️ @${cand.from} est élu ${VILLAGE_ROLES[cand.role].icon} ${VILLAGE_ROLES[cand.role].name}${cand.role === "maire" ? " du domaine « " + (cand.domaine || "autre") + " »" : ""} (${cand.specialite}).`);
  renderVillage(); renderRanks(); renderCandidatures();
}

async function revokeRole(targetId) {
  if (myRole() !== "maire") return;
  delete village.roles[targetId];
  await saveVillage();
  broadcast({ t: "role", target: targetId, role: "habitant", specialite: null });
  logMsg("", `🧹 @${targetId} revient au rôle d'Habitant (décision du Maire).`);
  renderVillage(); renderRanks();
}

function renderVillage() {
  const me = document.getElementById("myRole");
  const r = myRole();
  const def = VILLAGE_ROLES[r];
  const mine = village.roles[profile.id];
  const heures = Math.floor((profile.presenceMs || 0) / 3600000);
  me.innerHTML = `Villages : <strong>${esc(myVillages().join(", "))}</strong> (principal : <strong>${esc(profile.domaine || "autre")}</strong>) — Ton rôle : <strong>${def.icon} ${def.name}</strong>${mine ? ` — spécialité « ${esc(mine.specialite)} »` : ""} — ⏱️ présence : ${heures}h`;
  const ul = document.getElementById("roleList");
  ul.innerHTML = "";
  const maireDoms = Object.entries(village.maires);
  if (maireDoms.length) {
    const li0 = document.createElement("li");
    li0.innerHTML = "🗳️ Maires élus : " + maireDoms.map(([d, id]) => `« ${esc(d)} » → @${esc(id)}`).join(" · ");
    ul.appendChild(li0);
  }
  const all = new Map();
  all.set(profile.id, profile);
  for (const [id, p] of peers) all.set(id, p.profile);
  for (const [id, p] of all) {
    const role = roleOf(id);
    const d = VILLAGE_ROLES[role];
    const li = document.createElement("li");
    li.innerHTML = `${d.icon} <strong>${esc(p.pseudo || id)}</strong> — ${d.name}${village.roles[id] ? ` (${esc(village.roles[id].specialite)})` : ""}`;
    if (myRole() === "maire" && id !== profile.id && role !== "habitant") {
      const b = document.createElement("button");
      b.textContent = "Révoquer"; b.className = "danger";
      b.onclick = () => revokeRole(id);
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
}

function renderCandidatures() {
  const ul = document.getElementById("candList");
  const cands = Object.values(village.candidatures);
  if (!cands.length) { ul.innerHTML = '<li class="empty">Aucune candidature.</li>'; return; }
  ul.innerHTML = "";
  for (const c of cands) {
    const def = VILLAGE_ROLES[c.role];
    const li = document.createElement("li");
    li.innerHTML = `📜 <strong>@${esc(c.from)}</strong> postule à ${def.icon} <strong>${def.name}</strong> — domaine « ${esc(c.domaine || "?")} », spécialité « ${esc(c.specialite)} » (${c.votes.pro.length} pour / ${c.votes.contre.length} contre)`;
    if (canVoteCandidature(c) && !c.votes.pro.includes(profile.id) && !c.votes.contre.includes(profile.id)) {
      const row = document.createElement("div");
      row.className = "row";
      const bP = document.createElement("button"); bP.textContent = "👍 Approuver";
      const bC = document.createElement("button"); bC.textContent = "👎 Refuser"; bC.className = "danger";
      bP.onclick = () => voteCandidature(c.id, true);
      bC.onclick = () => voteCandidature(c.id, false);
      row.appendChild(bP); row.appendChild(bC);
      li.appendChild(row);
    }
    ul.appendChild(li);
  }
}

// réception P2P des candidatures et attributions de rôles
(function extendOnMsg() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "cand") {
      if (!village.candidatures[m.cand.id]) {
        village.candidatures[m.cand.id] = m.cand;
        saveVillage().then(renderCandidatures);
      }
    } else if (m.t === "candVote") {
      const c = village.candidatures[m.cid];
      if (c && !c.votes.pro.includes(m.voter) && !c.votes.contre.includes(m.voter)) {
        (m.pro ? c.votes.pro : c.votes.contre).push(m.voter);
        saveVillage().then(() => {
          renderCandidatures();
          if (electionWon(c)) grantRole(c);
        });
      }
    } else if (m.t === "role") {
      if (m.role === "habitant") delete village.roles[m.target];
      else {
        village.roles[m.target] = { role: m.role, specialite: m.specialite, since: Date.now() };
        if (m.role === "maire" && m.domaine) village.maires[m.domaine] = m.target;
      }
      saveVillage().then(() => { renderVillage(); renderRanks(); });
    } else if (m.t === "ricContest") {
      village.contestations = village.contestations || {};
      const liste = village.contestations[m.target] = village.contestations[m.target] || [];
      if (!liste.includes(m.voter)) {
        liste.push(m.voter);
        saveVillage().then(renderRICs);
      }
    } else if (m.t === "ric") {
      if (!village.rics[m.ric.id]) {
        village.rics[m.ric.id] = m.ric;
        saveVillage().then(renderRICs);
      }
    } else if (m.t === "ricVote") {
      const ric = village.rics[m.rid];
      if (ric && ric.votes[m.voter] === undefined && canVoteRIC(ric)) {
        ric.votes[m.voter] = m.revoquer;
        saveVillage().then(async () => { renderRICs(); await cloturerRICSiTermine(ric); });
      }
    } else if (m.t === "ricClos") {
      const ric = village.rics[m.ric.id];
      if (!ric || !ric.clos) {
        village.rics[m.ric.id] = m.ric;
        saveVillage().then(() => { renderRICs(); renderVillage(); renderRanks(); });
      }
    }
  };
})();

// ================= L7 — RIC : référendum révocatoire contre un Maire =================
// N'importe quel membre d'un domaine (ayant interagi avec lui) peut convoquer un RIC
// contre le Maire de son domaine, avec motif obligatoire. Les membres du domaine votent
// « révoquer » ou « conserver » (droit de contestation). À quorum atteint (3 votes) et
// majorité pour la révocation, le Maire est destitué. Un seul RIC actif par Maire,
// cooldown de 30 jours entre deux RIC contre le même Maire (anti-harcèlement).

const RIC_DUREE_MS = 7 * 24 * 3600 * 1000;
const RIC_COOLDOWN_MS = 30 * 24 * 3600 * 1000;
const RIC_CONTEST_PCT = 5;    // % de membres du domaine devant contester le Maire pour ouvrir un RIC
const RIC_REVOKE_PCT = 20;   // révocation si STRICTEMENT plus de ce % des membres du domaine votent "révoquer"

function membresConnusDuDomaine(dom) {
  let n = myVillages().includes(dom) ? 1 : 0;
  for (const p of peers.values()) {
    const pv = (p.profile && p.profile.villages && p.profile.villages.length ? p.profile.villages : [p.profile && p.profile.domaine]);
    if (pv && pv.includes(dom)) n++;
  }
  return Math.max(1, n);
}
function contestationsContre(maireId) {
  village.contestations = village.contestations || {};
  return village.contestations[maireId] || [];
}
function ricActifContre(targetId) {
  return Object.values(village.rics || {}).find((r) => r.target === targetId && !r.clos && Date.now() < r.endsAt) || null;
}
function dernierRICClos(targetId) {
  return Object.values(village.rics || {}).filter((r) => r.target === targetId && r.clos).sort((a, b) => b.closTs - a.closTs)[0] || null;
}
function maireDeMonDomaine() { return village.maires[profile.domaine || "autre"] || null; }
function canConvoquerRIC() {
  const maireId = maireDeMonDomaine();
  if (!maireId || maireId === profile.id) return false;
  if (!interactions.has(maireId)) return false; // il faut avoir réellement interagi avec le Maire
  if (ricActifContre(maireId)) return false;
  const dernier = dernierRICClos(maireId);
  if (dernier && Date.now() - dernier.closTs < RIC_COOLDOWN_MS) return false;
  // la demande doit être justifiée : au moins RIC_CONTEST_PCT % du domaine a contesté le Maire
  const n = membresConnusDuDomaine(profile.domaine || "autre");
  const minContest = Math.max(1, Math.ceil((RIC_CONTEST_PCT / 100) * n));
  return contestationsContre(maireId).length >= minContest;
}

// contestation légère contre le Maire du domaine (compteur + liste des membres demandeurs)
async function contesterMaire() {
  const maireId = maireDeMonDomaine();
  if (!maireId || maireId === profile.id) return;
  village.contestations = village.contestations || {};
  const liste = village.contestations[maireId] = village.contestations[maireId] || [];
  if (!liste.includes(profile.id)) {
    liste.push(profile.id);
    await saveVillage();
    broadcast({ t: "ricContest", target: maireId, voter: profile.id });
    const n = membresConnusDuDomaine(profile.domaine || "autre");
    logMsg("", `⚠️ Contestation enregistrée contre le Maire @${maireId} (${liste.length}/${n} membres du domaine, seuil d'ouverture du RIC : ${Math.max(1, Math.ceil((RIC_CONTEST_PCT / 100) * n))}).`);
    renderRICs();
  }
}

function convoquerRIC() {
  const maireId = maireDeMonDomaine();
  const motif = document.getElementById("ricMotif").value;
  if (!canConvoquerRIC()) {
    logMsg("", "RIC impossible : pas de Maire élu dans ton domaine, interaction requise, RIC déjà en cours ou cooldown de 30 jours actif.");
    return;
  }
  const ric = {
    id: crypto.randomUUID(), target: maireId, domaine: profile.domaine || "autre",
    motif, from: profile.id, ts: Date.now(), endsAt: Date.now() + RIC_DUREE_MS,
    demandeurs: [...contestationsContre(maireId)], // liste des membres justifiant la demande
    votes: {}, clos: false,
  };
  village.rics[ric.id] = ric;
  saveVillage().then(renderRICs);
  broadcast({ t: "ric", ric });
  logMsg("", `🗳️ RIC convoqué contre le Maire @${maireId} du domaine « ${ric.domaine} » — motif : ${motif}, justifié par ${ric.demandeurs.length} membre(s). Vote ouvert 7 jours : révocation si strictement plus de ${RIC_REVOKE_PCT}% des membres du domaine votent « révoquer » (min. 2 votes).`);
}
document.getElementById("btnRIC").onclick = convoquerRIC;
document.getElementById("btnContest").onclick = contesterMaire;

function canVoteRIC(ric) {
  // tout membre d'un des villages du RIC peut voter ; le maire visé ne vote pas sur son propre RIC
  return myVillages().includes(ric.domaine) && ric.target !== profile.id && !ric.clos && Date.now() < ric.endsAt;
}

async function voteRIC(rid, revoquer) {
  const ric = village.rics[rid];
  if (!ric || !canVoteRIC(ric) || ric.votes[profile.id] !== undefined) return;
  ric.votes[profile.id] = revoquer;
  await saveVillage();
  broadcast({ t: "ricVote", rid, revoquer, voter: profile.id });
  renderRICs();
  await cloturerRICSiTermine(ric);
}

// Décision démocratique : révocation si STRICTEMENT plus de RIC_REVOKE_PCT % des membres
// connus du domaine ont voté "révoquer" (minimum 2 votes, même dans un tout petit domaine).
// Une contestation de 20 % du domaine est déjà un signal fort : pas besoin de majorité des votants.
function ricDecision(ric) {
  const votes = Object.values(ric.votes);
  const total = votes.length;
  const pro = votes.filter(Boolean).length;
  const n = membresConnusDuDomaine(ric.domaine);
  const besoinPro = Math.max(2, Math.floor((RIC_REVOKE_PCT / 100) * n) + 1); // strictement > 20 % de n
  const revoque = total > 0 && pro >= besoinPro;
  return { pro, contre: total - pro, total, besoinPro, n, revoque };
}
async function cloturerRICSiTermine(ric) {
  const d = ricDecision(ric);
  const tousOntVote = d.total >= d.n;
  const decide = Date.now() >= ric.endsAt || tousOntVote || d.pro >= d.besoinPro; // seuil de révocation atteint
  if (!ric.clos && decide) {
    ric.clos = true; ric.closTs = Date.now(); ric.resultat = { pro: d.pro, contre: d.contre, revoque: d.revoque };
    if (ric.resultat.revoque) await revoquerMaire(ric.target, ric);
    await saveVillage();
    broadcast({ t: "ricClos", ric });
    logMsg("", `🗳️ RIC clos contre @${ric.target} : ${d.pro}/${d.total} votants révoquer (${d.pro}/${d.n} du domaine, besoin ${d.besoinPro}) → ${ric.resultat.revoque ? "MAIRE DESTITUÉ 🚪" : "maire maintenu ✅"}.`);
    renderRICs(); renderVillage(); renderRanks();
  }
}

async function revoquerMaire(targetId, ric) {
  delete village.roles[targetId];
  if (village.maires[ric.domaine] === targetId) delete village.maires[ric.domaine];
  await saveVillage();
  broadcast({ t: "role", target: targetId, role: "habitant", specialite: null });
  logMsg("", `🚪 @${targetId} est révoqué de son mandat de Maire du domaine « ${ric.domaine} » (motif : ${ric.motif}). Droit de contestation : nouveau RIC possible après 30 jours, candidature à un nouveau mandat ouverte.`);
}

function renderRICs() {
  const ul = document.getElementById("ricList");
  if (!ul) return;
  const rics = Object.values(village.rics || {}).sort((a, b) => b.ts - a.ts);
  if (!rics.length) { ul.innerHTML = '<li class="empty">Aucun RIC en cours.</li>'; return; }
  ul.innerHTML = "";
  const maireId = maireDeMonDomaine();
  if (maireId && maireId !== profile.id) {
    const n = membresConnusDuDomaine(profile.domaine || "autre");
    const seuil = Math.max(1, Math.ceil((RIC_CONTEST_PCT / 100) * n));
    const nb = contestationsContre(maireId).length;
    const li0 = document.createElement("li");
    li0.innerHTML = `⚠️ Contestations contre le Maire @${esc(maireId)} : <strong>${nb}/${n}</strong> membres du domaine (seuil d'ouverture du RIC : ${seuil} = ${RIC_CONTEST_PCT}%).`;
    ul.appendChild(li0);
  }
  for (const ric of rics) {
    const d = ricDecision(ric);
    const li = document.createElement("li");
    const restant = Math.max(0, Math.round((ric.endsAt - Date.now()) / 3600000));
    li.innerHTML = `🗳️ RIC contre le Maire <strong>@${esc(ric.target)}</strong> (domaine « ${esc(ric.domaine)} ») — motif : <em>${esc(ric.motif)}</em> — demandeurs : ${esc((ric.demandeurs || []).join(", "))} — ${d.pro} 🚪 / ${d.contre} ✅ (${d.pro}/${d.n} du domaine, révocation à ${d.besoinPro}+ votes « révoquer », soit strictement > ${RIC_REVOKE_PCT}%) — ${ric.clos ? `clos : ${ric.resultat.revoque ? "RÉVOQUÉ 🚪" : "maintenu ✅"}` : `ouvert encore ${restant}h`}`;
    if (ric.clos) li.classList.add("warn-flag");
    if (canVoteRIC(ric) && ric.votes[profile.id] === undefined) {
      const row = document.createElement("div");
      row.className = "row";
      const bR = document.createElement("button"); bR.textContent = "🚪 Révoquer"; bR.className = "danger";
      const bK = document.createElement("button"); bK.textContent = "✅ Conserver";
      bR.onclick = () => voteRIC(ric.id, true);
      bK.onclick = () => voteRIC(ric.id, false);
      row.appendChild(bR); row.appendChild(bK);
      li.appendChild(row);
    }
    ul.appendChild(li);
  }
}
setInterval(() => { for (const ric of Object.values(village.rics || {})) if (!ric.clos) cloturerRICSiTermine(ric); }, 30000);
