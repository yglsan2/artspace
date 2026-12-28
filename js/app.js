// ArtSpace — socle hybride P2P : local-first (IndexedDB) + sync WebTorrent/WebRTC.
// Aucun serveur central : découverte via trackers publics gratuits (DHT/UDP),
// échange direct entre pairs. Le lobby a un infoHash fixe hardcodé.

"use strict";

// ---- Constantes réseau ----
// lobby public fixe par défaut ; ?lobby=<infoHash 40 hex> permet un lobby privé invité
const LOBBY_INFOHASH = (() => {
  const q = new URLSearchParams(location.search).get("lobby") || "";
  return /^[0-9a-f]{40}$/i.test(q) ? q.toLowerCase() : "e7be21f899299587288247710fc65195fa977717"; // lobby "artspace-lobby-v1"
})();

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
function emailHash(email) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase())).then((h) => b64u(h));
}
async function createAccount(pseudo, email, pass) {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const id = await idFromPub(pubJwk);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(pass, salt);
  const enc = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  // l'email est chiffré avec la même clé : jamais stocké en clair ; seul son empreinte est publiée
  const eiv = crypto.getRandomValues(new Uint8Array(12));
  const emailEnc = await crypto.subtle.encrypt({ name: "AES-GCM", iv: eiv }, aesKey, new TextEncoder().encode(email.trim().toLowerCase()));
  const account = { id, pseudo, emailEnc: b64u(emailEnc), emailIv: b64u(eiv), emailHash: await emailHash(email), salt: b64u(salt), iv: b64u(iv), privEnc: b64u(enc), pubJwk };
  await dbSet("account", account);
  return { id, pseudo, priv: kp.privateKey, pubJwk };
}
async function accountEmail(sess, pass) {
  // déchiffre l'email du compte (nécessite la passphrase)
  const account = await dbGet("account");
  if (!account || !account.emailEnc) return null;
  try {
    const aesKey = await deriveAesKey(pass, unb64u(account.salt));
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(account.emailIv) }, aesKey, unb64u(account.emailEnc));
    return new TextDecoder().decode(raw);
  } catch (e) { return null; }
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
// Villages d'ArtSpace : identifiants stables (ids) + identités fun (affichage)
const DOMAINES = [
  { id: "photo",    icon: "📷", name: "Les Chasseurs d'Instants", tag: "Chaque seconde mérite son cliché." },
  { id: "dessin",   icon: "✏️", name: "Les Gribouilleurs",        tag: "Le gribouillis d'abord, le talent ensuite." },
  { id: "peinture", icon: "🖌️", name: "Les Éclaboussures",        tag: "La peinture, c'est du dessin qui a peur du vide." },
  { id: "musique",  icon: "🎵", name: "La Bande à Bruit",         tag: "On fait du bruit, mais joli." },
  { id: "video",    icon: "🎬", name: "Les Monteurs en Herbe",    tag: "Couper, coller, rêver — et recommencer." },
  { id: "autre",    icon: "✨", name: "Les Électrons Libres",     tag: "Ni case ni étiquette." },
];
function domaineDef(id) { return DOMAINES.find((d) => d.id === id) || DOMAINES[DOMAINES.length - 1]; }
function domaineLabel(id) { const d = domaineDef(id); return d.icon + " " + d.name; }
function domaineTags(ids) { return (ids || []).map((d) => domaineLabel(d)).join(", "); }
// remplit les listes déroulantes des villages avec les identités (noms courts, taglines à part)
function renderVillagesTags() {
  const el = document.getElementById("villagesTags");
  if (el) el.innerHTML = DOMAINES.map((d) => `<span class="vtag">${d.icon} <strong>${d.name}</strong> — <em>${d.tag}</em></span>`).join("<br>");
}
(function remplirListesVillages() {
  const opts = DOMAINES.map((d) => `<option value="${d.id}">${d.icon} ${d.name}</option>`).join("");
  const v = document.getElementById("villages"); if (v) v.innerHTML = opts;
  const d = document.getElementById("domaine"); if (d) d.innerHTML = opts;
  renderVillagesTags();
  const majTag = () => { const el = document.getElementById("domaineTag"); if (el) el.textContent = "🏷️ " + domaineDef(document.getElementById("domaine").value).tag; };
  if (d) d.addEventListener("change", majTag);
  window.__majDomaineTag = majTag;
})();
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
  document.getElementById("domaine").value = domaineDef(profile.domaine).id;
  if (window.__majDomaineTag) window.__majDomaineTag();
  document.getElementById("apiUrl").value = profile.apiUrl || "";
  document.getElementById("donUrl").value = profile.donUrl || "";
  document.getElementById("statutPro").value = profile.statutPro || "";
  renderLiensEditor();
  updateMaxMediaHint();
}
function updateMaxMediaHint() {
  const el = document.getElementById("maxMediaHint");
  if (el) el.textContent = `Taille max des médias P2P : ${maxMediaMBAuto()} Mo (automatique, selon ta connexion${profile.apiUrl ? " ; au-delà, envoi au serveur" : ""}).`;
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
  if (!Array.isArray(profile.liens)) profile.liens = myLiens();
  profile.statutPro = document.getElementById("statutPro").value;
  profile.apiUrl = document.getElementById("apiUrl").value.trim().replace(/\/$/, "");
  profile.donUrl = document.getElementById("donUrl").value.trim().replace(/\/$/, "");
  await dbSet("profile", profile);
  if (profile.apiUrl) mirrorProfileToServer(); // publie le profil public sur l'API (recherche globale)
  announce(); // re-publie la présence avec le nouveau profil
  joinVillageLobbies(); // rejoint les swarms des villages choisis
  logMsg("", "Profil enregistré localement ✓ — villages : " + domaineTags(profile.villages) + " (principal : " + domaineLabel(profile.domaine) + ")");
};

// ---- Posts (créations) ----
async function loadPosts() {
  const posts = (await dbGet("posts")) || [];
  renderPosts(posts);
}
async function savePosts(posts) { await dbSet("posts", posts); }
const REACTIONS = ["👍", "❤️", "👏"];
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
    li.innerHTML = `<strong>${esc(p.title)}</strong> <span class="badge">${esc(p.type)}</span> <span class="hint">par @${esc(p.author)}${p.remote ? " (pair)" : ""}</span>${sanc ? ` <span class="warn-flag badge">⚠️ ${sanc}</span>` : ""}<br>${esc(p.desc)}`;
    const mediaSrc = p.dataUrl || p.mediaUrl;
    if (mediaSrc) {
      const tag = p.type === "video" ? "video" : p.type === "musique" ? "audio" : "img";
      const media = `<${tag} class="media" controls src="${mediaSrc}"></${tag}>`;
      // quarantaine/sourdine : le média n'est affiché qu'au clic (lecture seule / validation)
      li.innerHTML += (sanc === "quarantaine" || sanc === "sourdine")
        ? `<details><summary>🚩 contenu en ${sanc} — afficher</summary>${media}</details>`
        : media;
    }
    // réactions
    const r = reactions[p.id] || {};
    const row = document.createElement("div");
    row.className = "row";
    for (const kind of REACTIONS) {
      const n = Object.keys(r[kind] || {}).length;
      const b = document.createElement("button");
      b.textContent = `${kind} ${n}`;
      b.style.padding = "3px 8px"; b.style.fontSize = "0.75rem";
      b.onclick = () => react(p.id, kind);
      row.appendChild(b);
    }
    if (p.author !== profile.id) {
      const bp = document.createElement("button");
      bp.textContent = "📣 Promouvoir";
      bp.style.padding = "3px 8px"; bp.style.fontSize = "0.75rem";
      bp.title = "Promouvoir cette création (+XP de bienveillance)";
      bp.onclick = () => promouvoir(p.id);
      row.appendChild(bp);
    }
    li.appendChild(row);
    // commentaires
    const cl = comments[p.id] || [];
    if (cl.length) {
      const box = document.createElement("div");
      box.className = "hint";
      for (const c of cl) box.innerHTML += `<div>💬 <strong>@${esc(c.from)}</strong> : ${esc(c.text)}</div>`;
      li.appendChild(box);
    }
    const crow = document.createElement("div");
    crow.className = "row";
    const inp = document.createElement("input");
    inp.placeholder = "Commenter…"; inp.maxLength = 300;
    const cb = document.createElement("button");
    cb.textContent = "💬"; cb.style.padding = "3px 8px";
    cb.onclick = () => { if (inp.value.trim()) addComment(p.id, inp.value.trim()); };
    crow.appendChild(inp); crow.appendChild(cb);
    li.appendChild(crow);
    ul.appendChild(li);
  }
}
document.getElementById("addPost").onclick = async () => {
  const title = document.getElementById("postTitle").value.trim();
  if (!title) return;
  const type = document.getElementById("postType").value;
  const bloque = peutPublier(type);
  if (bloque) { logMsg("", bloque); return; }
  const desc = document.getElementById("postDesc").value.trim();
  const file = document.getElementById("postFile").files[0];
  let dataUrl = null;
  let mediaUrl = null;
  if (file) {
    const maxMB = maxMediaMBAuto();
    if (file.size > maxMB * 1024 * 1024 && profile.apiUrl) {
      // gros média : upload vers l'API serveur optionnelle (L7), le post P2P ne contient que l'URL
      try {
        const fd = new FormData();
        fd.append("file", file);
        fd.append("handle", profile.id);
        fd.append("kind", type);
        fd.append("title", title);
        const r = await fetch(profile.apiUrl.replace(/\/$/, "") + "/api/media/", { method: "POST", body: fd });
        if (r.ok) { const j = await r.json(); mediaUrl = profile.apiUrl.replace(/\/$/, "") + j.url; logMsg("", `📦 Gros média envoyé au serveur (${j.size} o, sha256 ${j.sha256.slice(0, 8)}…).`); }
        else logMsg("", "Upload serveur échoué (" + r.status + ") — média non embarqué.");
      } catch (e) { logMsg("", "API injoignable : média non embarqué (stocké en local seulement)."); }
    } else if (file.size > maxMB * 1024 * 1024) {
      logMsg("", `Fichier > ${maxMB} Mo : non embarqué en P2P (défini une URL d'API serveur pour les gros médias).`);
    } else {
      dataUrl = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
    }
  }
  const posts = (await dbGet("posts")) || [];
  const post = { id: crypto.randomUUID(), author: profile.id, authorPseudo: profile.pseudo, title, type, desc, dataUrl, mediaUrl, ts: Date.now() };
  posts.push(post);
  await savePosts(posts);
  await consommerQuota("posts"); if (type === "photo") await consommerQuota("photos"); if (type === "video" || type === "musique") await consommerQuota("videos");
  renderPosts(posts);
  renderDroits();
  renderAlbum();
  renderAvatar();
  broadcast({ t: "post", post });
  mirrorPostToServer(post);
  document.getElementById("postTitle").value = "";
  document.getElementById("postDesc").value = "";
};


// ---------- Fontaine des vœux : lien de don ----------
const DON_URL_DEFAUT = "https://github.com/sponsors/artspace"; // GitHub Sponsors : 0 % de commission plateforme
function urlDeDon() {
  if (profile.donUrl) return profile.donUrl;
  const l = (profile.liens || []).find((x) => /tipeee|ko-fi|kofi|buymeacoffee|buy-me-a-coffee|paypal|liberapay|donate|sponsors/i.test((x.label || "") + " " + (x.url || "")));
  return (l && l.url) || DON_URL_DEFAUT;
}
document.getElementById("btnDonate").onclick = () => {
  window.open(urlDeDon(), "_blank", "noopener");
};

// ================= SYNC SERVEUR (Render) — miroir persistant du fil =================
let srvUp = false;
async function apiFetch(path, opts, timeoutMs) {
  if (!profile.apiUrl) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || 4000);
  try {
    const r = await fetch(profile.apiUrl.replace(/\/$/, "") + path, { ...opts, signal: ctrl.signal });
    clearTimeout(t);
    return r.ok ? await r.json() : null;
  } catch (e) { clearTimeout(t); return null; }
}
function setSrv(up) {
  srvUp = up;
  const el = document.getElementById("srvStatus");
  if (el) {
    el.textContent = up ? "☁️ serveur éveillé" : "💤 serveur dort (P2P actif)";
    el.style.opacity = up ? "1" : "0.65";
  }
}
async function feedSync() {
  if (!profile.apiUrl) { setSrv(false); return; }
  const data = await apiFetch("/api/feed/");
  if (!data) { setSrv(false); return; }
  setSrv(true);
  // fusion des posts distants dans le store local
  const local = (await dbGet("posts")) || [];
  const byId = new Map(local.map((p) => [p.id, p]));
  let changed = false;
  for (const sp of data.posts || []) {
    if (!byId.has(sp.id)) {
      byId.set(sp.id, { id: sp.id, author: sp.handle, authorPseudo: sp.handle, title: sp.title, type: sp.type, desc: sp.desc, mediaUrl: sp.media_url || undefined, ts: sp.ts, remote: true });
      changed = true;
    }
  }
  if (changed) { const posts = [...byId.values()].sort((a, b) => b.ts - a.ts); await savePosts(posts); renderPosts(posts); }
  // fusion des commentaires distants
  const cm = (await dbGet("comments")) || {};
  let cChanged = false;
  for (const c of data.comments || []) {
    const list = cm[c.post] = cm[c.post] || [];
    if (!list.some((x) => x.id === c.id)) { list.push({ id: String(c.id), postId: c.post, from: c.handle, text: c.text, ts: c.ts, remote: true }); cChanged = true; }
  }
  if (cChanged) { await dbSet("comments", cm); comments = cm; }
}
// publie un post vers le serveur (miroir) quand il est éveillé
async function mirrorPostToServer(post) {
  await apiFetch("/api/feed/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: post.id, handle: profile.pseudo || myId, title: post.title, type: post.type, desc: post.desc, mediaUrl: post.mediaUrl || null, ts: post.ts }) });
}
async function mirrorCommentToServer(postId, c) {
  await apiFetch("/api/feed/" + postId + "/comments/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ handle: profile.pseudo || myId, text: c.text, ts: c.ts }) });
}

// ---- Réseau P2P (WebTorrent) ----
const peers = new Map(); // id -> { wire, profile }
let client = null;

// ---------- Invitation : copier le lien du lobby ----------
function lienInvitation() {
  const base = location.origin + location.pathname;
  return LOBBY_INFOHASH === "e7be21f899299587288247710fc65195fa977717" ? base : base + "?lobby=" + LOBBY_INFOHASH;
}
document.getElementById("btnInvite").onclick = async () => {
  const lien = lienInvitation();
  try { await navigator.clipboard.writeText(lien); logMsg("", "🔗 Lien d'invitation copié : " + lien + " — ouvre-le sur un autre appareil pour rejoindre le même réseau."); }
  catch (e) { logMsg("", "🔗 Lien d'invitation : " + lien); }
};

function setNet(on) {
  const b = document.getElementById("netStatus");
  const v = villageTorrents ? villageTorrents.size : 0;
  const s = secteurTorrents ? secteurTorrents.size : 0;
  b.textContent = on ? `connecté · ${v} village(s) · ${s} secteur(s)` : "hors ligne";
  b.classList.toggle("on", on);
}

function announce() {
  // présence : profil JSON + clé publique échangés sur chaque connexion
  syncProfileSecteurs();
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
  if (!peers.size) { await outboxPush(payload); return; } // hors-ligne : file d'attente, renvoyée à la prochaine connexion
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
  syncProfileSecteurs();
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
      outboxFlush(wire); // renvoyer les messages mis en file d'attente hors-ligne
      noteInteraction(m.from);
      renderPeers();
      renderRanks();
    } else if (m.t === "post") {
      noteInteraction(m.from);
      notif("postsCard");
      addRemotePost(m.post);
    } else if (m.t === "msg") {
      noteInteraction(m.from);
      notif("chatCard");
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
    const pv = domaineTags(p.profile.villages && p.profile.villages.length ? p.profile.villages : [p.profile.domaine || "?"]);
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
  xpAccueil(dest);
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
      <input id="authEmail" type="email" placeholder="Email (chiffré localement, empreinte publiée)" maxlength="120">
      <input id="authPass" type="password" placeholder="Passphrase (min. 8 caractères)">
      <input id="authPass2" type="password" placeholder="Confirmer la passphrase">
      <button id="authBtn">Créer mon compte</button>
      <p class="hint" id="authMsg"></p>
      <hr style="border-color:#2e3542">
      <p class="hint">Tu as déjà un compte sur un autre appareil ? <input type="file" id="importFile" accept=".json,application/json"><button id="btnImport" style="margin-top:6px">Importer un compte exporté</button></p>`;
    document.getElementById("authBtn").onclick = async () => {
      const pseudo = document.getElementById("authPseudo").value.trim();
      const email = document.getElementById("authEmail").value.trim();
      const pass = document.getElementById("authPass").value;
      const pass2 = document.getElementById("authPass2").value;
      const msg = document.getElementById("authMsg");
      if (!pseudo || pass.length < 8) { msg.textContent = "Pseudo requis et passphrase de 8 caractères minimum."; return; }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = "Email invalide."; return; }
      if (pass !== pass2) { msg.textContent = "Les passphrases ne correspondent pas."; return; }
      session = await createAccount(pseudo, email, pass);
      await dbSet("profile", { id: session.id, pseudo, bio: "", domaine: "photo", villages: ["photo"], createdAt: Date.now(), presenceMs: 0 });
      msg.textContent = "Compte créé ✓";
      overlay.style.display = "none";
      boot();
    };
    document.getElementById("btnImport").onclick = async () => {
      const f = document.getElementById("importFile").files[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!data.account || !data.account.id || !data.account.privEnc) throw new Error("format invalide");
        await dbSet("account", data.account);
        for (const k of ["profile", "posts", "rep", "village", "secteurs", "journal"]) if (data[k] !== undefined) await dbSet(k, data[k]);
        location.reload();
      } catch (e) { document.getElementById("authMsg").textContent = "❌ fichier d'export invalide."; }
    };
  } else {
    box.innerHTML = `
      <p class="hint">Compte <strong>${esc(account.pseudo)}</strong> (@${esc(account.id)}) — empreinte email : <code>${esc((account.emailHash || "").slice(0, 12))}…</code> — entre ta passphrase pour déverrouiller.</p>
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
  await loadSocial();
  await loadInteractions();
  await loadVotes();
  await loadExcluded();
  await loadExilDecisions();
  await loadVillage();
  await loadSecteurs();
  await loadEvents();
  await loadJournal();
  await loadAppels();
  await loadSoutiens();
  await loadXP();
  await loadWishes();
  await loadQuotas();
  await loadAlbum();
  renderRanks();
  renderStampHint();
  checkStamp();
  renderVillageStats();
  renderJournal();
  checkLevelUp(profile.id);
  renderWishes();
  renderDroits();
  renderVillage();
  renderCandidatures();
  renderStampReqs();
  renderRICs();
  renderSecteurs();
  syncProfileSecteurs();
  for (const g of mesSecteurs()) joinSecteurLobby(g.id);
  applyTheme();
  if (profile.apiUrl) { mirrorProfileToServer(); feedSync(); setInterval(feedSync, 120000); } else setSrv(false);
  if (!profile.onboarded) showOnboarding();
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

// ================= L5 — Réputation & modération : « L'ESCALIER DE L'ATELIER » =================
// Remplace l'ancien système de votes pondérés (trop concentré entre les hauts paliers).
// La réputation repose sur TROIS piliers simples, visibles et non pondérés :
//   • ancienneté du compte (jours) × 0,5
//   • temps de présence sur le site (heures) × 2
//   • parrainages reçus : UN par membre ayant réellement interagi, demi-vie 60 jours,
//     parrainages réciproques annulés (anti-entraide artificielle) × 10
// Chaque membre compte pareil : pas de poids de vote, pas de score cumulable à l'infini.
// Sanctions par signalements (un par membre, demi-vie 60 jours) :
//   sourdine ≥ 3 · quarantaine ≥ 6 · exil proposé ≥ 12 (validé par 2 référents, palier ≥ 6).

const RANKS = ["novice", "padawan", "compagnon", "maître", "érudit", "sage", "étoile", "légende"];
const RANK_THRESHOLDS = [0, 10, 30, 80, 200, 500, 1200, 3000]; // score requis par palier
const PARRAINAGE_DEMI_VIE_MS = 60 * 24 * 3600 * 1000;         // demi-vie d'un parrainage : 60 jours
const RECIPROQUE_MS = 7 * 24 * 3600 * 1000;                  // fenêtre de détection des parrainages réciproques
const SOURDINE_N = 3, QUARANTAINE_N = 6, EXIL_N = 12;        // seuils de signalements actifs
const REFERENT_MIN_RANK = 6;                                 // palier requis pour être référent

// rep : id -> { parrainages: { voterId: ts }, signalements: { voterId: ts } }
let rep = {};
let excluded = []; // ids exclus (décision des référents)

async function loadVotes() { rep = (await dbGet("rep")) || {}; }
async function saveVotes() { await dbSet("rep", rep); }
async function loadExcluded() { excluded = (await dbGet("excluded")) || []; }
async function saveExcluded() { await dbSet("excluded", excluded); }

function isExcluded(id) { return excluded.includes(id); }

function domainOf(id) {
  if (id === profile.id) return profile.domaine || "autre";
  const p = peers.get(id);
  return (p && p.profile && p.profile.domaine) || "autre";
}

function infosOf(id) {
  if (id === profile.id) return { ageJours: (Date.now() - (profile.createdAt || Date.now())) / 86400000, presenceH: (profile.presenceMs || 0) / 3600000 };
  const p = peers.get(id);
  if (p && p.profile) return { ageJours: (Date.now() - (p.profile.createdAt || Date.now())) / 86400000, presenceH: (p.profile.presenceMs || 0) / 3600000 };
  return { ageJours: 0, presenceH: 0 };
}
function parrainagesActifs(id) {
  const r = rep[id] && rep[id].parrainages; if (!r) return 0;
  let n = 0; for (const ts of Object.values(r)) if (Date.now() - ts < PARRAINAGE_DEMI_VIE_MS) n++;
  return n;
}
function signalementsActifs(id) {
  const r = rep[id] && rep[id].signalements; if (!r) return 0;
  let n = 0; for (const ts of Object.values(r)) if (Date.now() - ts < PARRAINAGE_DEMI_VIE_MS) n++;
  return n;
}
function xpOf(id) { const x = xpStore[id]; return x ? x.xp : 0; }
function scoreOf(id) {
  const i = infosOf(id);
  // XP = ancienneté + présence + parrainages + points d'action (accueil, promotion, aide)
  return Math.round((i.ageJours * 0.5 + i.presenceH * 2 + parrainagesActifs(id) * 10 + xpOf(id)) * 10) / 10;
}
function rankOf(id) {
  const s = scoreOf(id);
  for (let r = RANKS.length - 1; r > 0; r--) if (s >= RANK_THRESHOLDS[r]) return r;
  return 0;
}
function sanctionOf(id) {
  const n = signalementsActifs(id);
  if (n >= EXIL_N) return "exil proposé";
  if (n >= QUARANTAINE_N) return "quarantaine";
  if (n >= SOURDINE_N) return "sourdine";
  return null;
}

function isReferent(dom) { return isJugeOuPlus(profile.id) && (profile.domaine || "autre") === dom; }
function isJugeOuPlus(id) {
  const r = roleOf(id);
  return r === "juge" || r === "maire" || droitsOf(id).referent;
}

function canVote(targetId) {
  return targetId !== profile.id && interactions.has(targetId);
}

function castVote(targetId, delta) {
  if (!canVote(targetId)) return "il faut d'abord avoir interagi avec ce pair (message ou création reçue)";
  const r = rep[targetId] = rep[targetId] || { parrainages: {}, signalements: {} };
  if (delta > 0) {
    if (r.parrainages[profile.id]) return "déjà parrainé";
    const back = rep[profile.id] && rep[profile.id].parrainages && rep[profile.id].parrainages[targetId];
    if (back && Date.now() - back < RECIPROQUE_MS) {
      delete rep[profile.id].parrainages[targetId];
      return "parrainage réciproque détecté : les deux parrainages s'annulent";
    }
    r.parrainages[profile.id] = Date.now();
  } else {
    if (r.signalements[profile.id]) return "déjà signalé";
    r.signalements[profile.id] = Date.now();
  }
  return null;
}

function applyRemoteVote(m) {
  const r = rep[m.target] = rep[m.target] || { parrainages: {}, signalements: {} };
  const store = m.delta > 0 ? r.parrainages : r.signalements;
  if (store[m.voter] !== undefined) return false;
  store[m.voter] = m.ts || Date.now();
  return true;
}

// Escalier de l'Atelier : révélation progressive (atteints = nommés, suivant = teaser, au-delà = verrouillé)
function renderRankLadder() {
  const ul = document.getElementById("rankLadder");
  if (!ul) return;
  const r = rankOf(profile.id);
  ul.innerHTML = "";
  RANKS.forEach((name, i) => {
    const li = document.createElement("li");
    if (i < r) {
      li.className = "ladder-done";
      li.innerHTML = `<span class="rank r${i}">${name}</span> <span class="hint">✓ palier gravi</span>`;
    } else if (i === r) {
      li.className = "ladder-current";
      li.innerHTML = `<span class="rank r${i}">${name}</span> <strong>← tu es ici</strong>`;
    } else if (i === r + 1) {
      li.className = "ladder-next";
      li.innerHTML = `<span class="rank r${i}">❓</span> <em>prochain palier — poursuis tes belles actions…</em>`;
    } else {
      li.className = "ladder-locked";
      li.innerHTML = `🔒 <span class="hint">un palier à découvrir…</span>`;
    }
    ul.appendChild(li);
  });
}
function renderRanks() {
  renderRankLadder();
  const ul = document.getElementById("rankList");
  const sel = document.getElementById("voteTarget");
  ul.innerHTML = ""; sel.innerHTML = "";
  const all = new Map();
  all.set(profile.id, profile);
  for (const [id, p] of peers) all.set(id, p.profile);
  for (const [id, p] of all) {
    const r = rankOf(id);
    const dom = domainOf(id);
    const s = scoreOf(id);
    const sanc = sanctionOf(id);
    const referent = r >= REFERENT_MIN_RANK ? " ⭐ référent·e" : "";
    const st = stampOf(p);
    const tampon = st ? (st.stale || st.rank !== r ? " ⚠️ tampon invalide" : ` 🏷️ tamponné${st.by && st.by !== id ? " par @" + st.by.slice(0, 6) : ""}`) : "";
    const roleDef = VILLAGE_ROLES[roleOf(id)];
    const li = document.createElement("li");
    li.innerHTML = `${p.avatar ? `<img src="${esc(p.avatar)}" style="width:22px;height:22px;border-radius:50%;object-fit:cover;vertical-align:middle">` : ""} <span class="rank r${r}">${RANKS[r]}</span> <strong>${esc(p.pseudo || id)}</strong> — ${esc(dom)} — ${roleDef.icon} ${roleDef.name}${liensBadge(p)}${statutBadge(p)}${referent}${tampon}${sanc ? ` — ⚠️ <strong>${sanc}</strong>` : ""}${p.bio ? `<br><span class="hint">${esc(p.bio)}</span>` : ""}`;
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
    ? `parrainage possible : 1 par membre, demi-vie 60 jours (palier actuel : ${RANKS[rankOf(profile.id)]})`
    : "⚠️ indisponible : interagis d'abord avec ce pair (message ou création reçue).";
}

function renderModQueue() {
  const ul = document.getElementById("modQueue");
  const flagged = Object.keys(rep).filter((id) => signalementsActifs(id) >= EXIL_N && !isExcluded(id));
  if (!flagged.length && !excluded.length) { ul.innerHTML = '<li class="empty">Rien en attente.</li>'; return; }
  ul.innerHTML = "";
  for (const id of excluded) {
    const li = document.createElement("li");
    li.classList.add("warn-flag");
    let h = `🚫 <strong>@${id}</strong> — exclu.`;
    if (id === profile.id) h += ' <button class="appelBtn" style="padding:3px 8px;font-size:0.75rem">⚖️ Faire appel</button>';
    if (isReferent(domainOf(id)) && !(appels[id] || { pro: [] }).pro.length) h += ' <button class="reintBtn" style="padding:3px 8px;font-size:0.75rem">Réintégrer (0/2)</button>';
    if (appels[id] && appels[id].pro.length) h += ` — appel en cours (${appels[id].pro.length}/2)`;
    li.innerHTML = h;
    ul.appendChild(li);
    const bA = li.querySelector(".appelBtn"); if (bA) bA.onclick = () => faireAppel(id);
    const bR = li.querySelector(".reintBtn"); if (bR) bR.onclick = () => voterAppel(id, true);
  }
  ul.innerHTML = "";
  for (const id of flagged) {
    const dom = domainOf(id);
    const li = document.createElement("li");
    const decisions = (exilDecisions[id] || {});
    const pro = (decisions.pro || []).length, contre = (decisions.contre || []).length;
    li.innerHTML = `🚩 <strong>@${id}</strong> (${esc(dom)}) — ${signalementsActifs(id)} signalements actifs → exil soumis aux référents (${pro} pour / ${contre} contre)`;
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
    await logJournal("exil", `@${targetId} exclu (2 référents ont validé).`);
    logMsg("", `🚫 @${targetId} exclu (2 référents ont validé). Droit de contestation : oui.`);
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
  if (err) { logMsg("", "Non enregistré : " + err + "."); return; }
  await saveVotes();
  renderRanks();
  if (delta > 0) addXP(profile.id, 5, "parrainage");
  broadcast({ t: "vote", target, delta, voter: profile.id, ts: Date.now() });
  logMsg("", (delta > 0 ? "🤝 parrainage de " : "🚩 signalement de ") + "@" + target);
}
document.getElementById("voteUp").onclick = () => vote(1);
document.getElementById("voteDown").onclick = () => vote(-1);
document.getElementById("voteSoutien").onclick = () => soutenir(document.getElementById("voteTarget").value);
document.getElementById("voteTarget").onchange = updateVoteHint;

// réception des messages des pairs (réplication P2P des parrainages/signalements et décisions d'exil)
window.__artspaceOnMsg = (m) => {
  if (m.t === "stampReq") {
    notif("villageCard");
    village.stampReqs[m.from] = { rank: m.rank, ts: m.ts, by: null, done: false };
    saveVillage().then(renderStampReqs);
  } else if (m.t === "stampApply") {
    if (m.target === profile.id) {
      profile.stamp = { rank: m.rank, ts: m.ts, by: m.by, stale: false };
      dbSet("profile", profile).then(async () => {
        await addXP(profile.id, 5, "fiche tamponnée officiellement par le Tampographe");
        logMsg("", `🏷️ Ta fiche a été tamponnée officiellement par @${m.by} au grade « ${RANKS[m.rank]} » : +5 points de dévotion.`);
        renderStampHint(); renderRanks(); announce();
      });
    }
  } else if (m.t === "vote") {
    notif("modCard");
    if (applyRemoteVote(m)) saveVotes().then(renderRanks);
  } else if (m.t === "exil") {
    notif("modCard");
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
// d'Habitant à celui de Maire selon son ancienneté, sa réputation (Escalier de l'Atelier) et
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
  tampographe: { name: "Tampographe", icon: "🏷️", minRank: 3, minAgeDays: 21,
    desc: "applique les tampons officiels des fiches (grade réel constaté) — élu par la communauté du domaine" },
};
const FIRST_USERS = 10; // tant que le village compte ≤ FIRST_USERS membres connus, les premiers utilisateurs peuvent être élus Maire sans le critère de présence
const SPECIALITES = ["droit de la cité", "médiation", "accueil des nouveaux", "tamponnage des fiches"];

const QUIZ = [
  { q: "Que dit la charte des propos sexistes, racistes, homophobes ou haineux ?",
    opts: ["Strictement interdits, partout (messages, bios, œuvres)", "Tolérés en privé", "Autorisés s'ils sont drôles"], ok: 0 },
  { q: "Qui prononce un exil dans le village ?",
    opts: ["N'importe quel membre, à -10", "Les Juges du domaine, à 2 validations", "C'est automatique à -5"], ok: 1 },
  { q: "Où résident tes données sur ArtSpace ?",
    opts: ["Sur un serveur central payant", "En local sur ton appareil + entre pairs", "Chez des annonceurs"], ok: 1 },
  { q: "Un parrainage réciproque entre deux mêmes comptes…",
    opts: ["Est encouragé", "S'annule automatiquement", "Double la réputation"], ok: 1 },
  { q: "La demi-vie d'un parrainage est de…",
    opts: ["1 jour", "60 jours", "Elle ne s'use jamais"], ok: 1 },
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

let village = { roles: {}, candidatures: {}, maires: {}, rics: {}, stampReqs: {} }; // maires: domaine -> id ; rics: référendums révocatoires
async function loadVillage() {
  village = (await dbGet("village")) || { roles: {}, candidatures: {}, maires: {}, rics: {} };
  village.roles = village.roles || {};
  village.candidatures = village.candidatures || {};
  village.maires = village.maires || {};
  village.rics = village.rics || {};
  village.stampReqs = village.stampReqs || {};
}
async function saveVillage() { await dbSet("village", village); }

function roleOf(id) { return (village.roles[id] && village.roles[id].role) || "habitant"; }
function myRole() { return roleOf(profile.id); }
function knownMembersCount() { return peers.size + 1; } // approximation P2P : pairs visibles + soi
function canHold(role) {
  const def = VILLAGE_ROLES[role];
  if (!def) return false;
  const d = droitsOf(profile.id);
  if (role === "artisan" && !d.peutPostuler) return false;
  if (role === "adjoint" && !d.adjoint) return false;
  if (role === "juge" && !d.juge) return false;
  if (role === "maire" && !d.maire) return false;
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
  await logJournal("rôle", `@${cand.from} élu ${VILLAGE_ROLES[cand.role].name} (${cand.specialite}).`);
  logMsg("", `🗳️ @${cand.from} est élu ${VILLAGE_ROLES[cand.role].icon} ${VILLAGE_ROLES[cand.role].name}${cand.role === "maire" ? " du domaine « " + (cand.domaine || "autre") + " »" : ""} (${cand.specialite}).`);
  renderVillage(); renderRanks(); renderCandidatures();
}

async function revokeRole(targetId) {
  if (myRole() !== "maire") return;
  delete village.roles[targetId];
  await saveVillage();
  broadcast({ t: "role", target: targetId, role: "habitant", specialite: null });
  await logJournal("rôle", `@${targetId} révoqué de son rôle (décision du Maire).`);
  logMsg("", `🧹 @${targetId} revient au rôle d'Habitant (décision du Maire).`);
  renderVillage(); renderRanks();
}

function renderVillage() {
  const me = document.getElementById("myRole");
  const r = myRole();
  const def = VILLAGE_ROLES[r];
  const mine = village.roles[profile.id];
  const heures = Math.floor((profile.presenceMs || 0) / 3600000);
  me.innerHTML = `Villages : <strong>${esc(domaineTags(myVillages()))}</strong> (principal : <strong>${esc(domaineLabel(profile.domaine || "autre"))}</strong>) — Ton rôle : <strong>${def.icon} ${def.name}</strong>${mine ? ` — spécialité « ${esc(mine.specialite)} »` : ""} — ⏱️ présence : ${heures}h`;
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
    li.innerHTML = `📜 <strong>@${esc(c.from)}</strong> postule à ${def.icon} <strong>${def.name}</strong> — village « ${esc(domaineLabel(c.domaine || "?"))} », spécialité « ${esc(c.specialite)} » (${c.votes.pro.length} pour / ${c.votes.contre.length} contre)`;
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
      notif("villageCard");
      if (!village.candidatures[m.cand.id]) {
        village.candidatures[m.cand.id] = m.cand;
        saveVillage().then(renderCandidatures);
      }
    } else if (m.t === "candVote") {
      notif("villageCard");
      const c = village.candidatures[m.cid];
      if (c && !c.votes.pro.includes(m.voter) && !c.votes.contre.includes(m.voter)) {
        (m.pro ? c.votes.pro : c.votes.contre).push(m.voter);
        saveVillage().then(() => {
          renderCandidatures();
          if (electionWon(c)) grantRole(c);
        });
      }
    } else if (m.t === "role") {
      notif("villageCard");
      if (m.role === "habitant") delete village.roles[m.target];
      else {
        village.roles[m.target] = { role: m.role, specialite: m.specialite, since: Date.now() };
        if (m.role === "maire" && m.domaine) village.maires[m.domaine] = m.target;
      }
      saveVillage().then(() => { renderVillage(); renderRanks(); });
    } else if (m.t === "ricContest") {
      notif("villageCard");
      village.contestations = village.contestations || {};
      const liste = village.contestations[m.target] = village.contestations[m.target] || [];
      if (!liste.includes(m.voter)) {
        liste.push(m.voter);
        saveVillage().then(renderRICs);
      }
    } else if (m.t === "ric") {
      notif("villageCard");
      if (!village.rics[m.ric.id]) {
        village.rics[m.ric.id] = m.ric;
        saveVillage().then(renderRICs);
      }
    } else if (m.t === "ricVote") {
      notif("villageCard");
      const ric = village.rics[m.rid];
      if (ric && ric.votes[m.voter] === undefined && canVoteRIC(ric)) {
        ric.votes[m.voter] = m.revoquer;
        saveVillage().then(async () => { renderRICs(); await cloturerRICSiTermine(ric); });
      }
    } else if (m.t === "ricClos") {
      notif("villageCard");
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
  await logJournal("RIC", `@${targetId} révoqué du mandat de Maire du domaine « ${ric.domaine} » (motif : ${ric.motif}).`);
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
    li.innerHTML = `🗳️ RIC contre le Maire <strong>@${esc(ric.target)}</strong> (village « ${esc(domaineLabel(ric.domaine))} ») — motif : <em>${esc(ric.motif)}</em> — demandeurs : ${esc((ric.demandeurs || []).join(", "))} — ${d.pro} 🚪 / ${d.contre} ✅ (${d.pro}/${d.n} du domaine, révocation à ${d.besoinPro}+ votes « révoquer », soit strictement > ${RIC_REVOKE_PCT}%) — ${ric.clos ? `clos : ${ric.resultat.revoque ? "RÉVOQUÉ 🚪" : "maintenu ✅"}` : `ouvert encore ${restant}h`}`;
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

// ================= L8 — SECTEURS : sous-communautés créées par les membres =================
// Inspired de loin des BBS orientés jeu de rôles, sans rien recopier : chaque membre
// assez ancien (palier compagnon, 7 jours) peut fonder un SECTEUR (nom, description),
// qui a son propre swarm P2P, ses membres, et sa hiérarchie interne :
//   Fondateur (créateur) → Régent élu par les membres du secteur → RIC de secteur possible.
let secteurs = {}; // id -> { id, nom, desc, fondateur, membres:[], regent, candidatures:{}, rics:{}, contestations:[] }
async function loadSecteurs() { secteurs = (await dbGet("secteurs")) || {}; }
async function saveSecteurs() { await dbSet("secteurs", secteurs); }

const secteurTorrents = new Map(); // secteurId -> torrent
function mesSecteurs() { return Object.values(secteurs).filter((g) => g.membres.includes(profile.id)); }
function syncProfileSecteurs() { profile.secteurs = mesSecteurs().map((g) => g.id); }
async function joinSecteurLobby(id) {
  if (!client || secteurTorrents.has(id)) return;
  const h = await lobbyHash("secteur-" + id);
  const t = client.add("magnet:?xt=urn:btih:" + h + "&tr=" + ANNOUNCE.map(encodeURIComponent).join("&tr="), { announce: ANNOUNCE });
  t.on("ready", () => setNet(true));
  t.on("wire", onWire);
  t.on("error", () => {});
  secteurTorrents.set(id, t);
}
function leaveSecteurLobby(id) {
  const t = secteurTorrents.get(id);
  if (t) { try { client.remove(t); } catch (e) {} secteurTorrents.delete(id); }
}
function membresConnusSecteur(g) {
  let n = g.membres.includes(profile.id) ? 1 : 0;
  for (const p of peers.values()) {
    const ps = p.profile && p.profile.secteurs;
    if (ps && ps.includes(g.id)) n++;
  }
  return Math.max(1, n);
}
function canCreerSecteur() {
  return droitsOf(profile.id).peutFonderSecteur && (Date.now() - (profile.createdAt || 0)) >= 7 * 86400000;
}
async function creerSecteur() {
  const nom = document.getElementById("sectNom").value.trim();
  const desc = document.getElementById("sectDesc").value.trim();
  if (!nom) return;
  if (!canCreerSecteur()) { logMsg("", "Création de secteur réservée au palier « compagnon » et 7 jours d'ancienneté."); return; }
  const g = { id: crypto.randomUUID().slice(0, 8), nom, desc, fondateur: profile.id, membres: [profile.id], regent: null, candidatures: {}, rics: {}, contestations: [], ts: Date.now() };
  secteurs[g.id] = g;
  await saveSecteurs();
  syncProfileSecteurs();
  joinSecteurLobby(g.id);
  broadcast({ t: "secteur", groupe: g });
  await logJournal("secteur", `Secteur « ${nom} » fondé par @${profile.id}.`);
  logMsg("", `🏰 Secteur « ${nom} » fondé ! Swarm P2P rejoint, membres : @${profile.id}.`);
  renderSecteurs();
}
document.getElementById("btnCreerSecteur").onclick = creerSecteur;
async function rejoindreSecteur(id) {
  const g = secteurs[id];
  if (!g || g.membres.includes(profile.id)) return;
  g.membres.push(profile.id);
  await saveSecteurs(); syncProfileSecteurs(); joinSecteurLobby(id);
  broadcast({ t: "secteur", groupe: g });
  renderSecteurs();
}
async function quitterSecteur(id) {
  const g = secteurs[id];
  if (!g) return;
  g.membres = g.membres.filter((m) => m !== profile.id);
  await saveSecteurs(); syncProfileSecteurs(); leaveSecteurLobby(id);
  broadcast({ t: "secteur", groupe: g });
  renderSecteurs();
}

// ---- élections de Régent dans un secteur (membres du secteur uniquement) ----
async function postulerRegent(gid) {
  const g = secteurs[gid];
  if (!g || !g.membres.includes(profile.id) || g.regent === profile.id) return;
  const c = { id: crypto.randomUUID(), from: profile.id, ts: Date.now(), votes: { pro: [], contre: [] } };
  g.candidatures[c.id] = c;
  await saveSecteurs();
  broadcast({ t: "secteurCand", gid, cand: c });
  renderSecteurs();
}
function secteurElectionGagnee(g, c) {
  const n = membresConnusSecteur(g);
  return c.votes.pro.length > c.votes.contre.length && c.votes.pro.length >= 1 && (c.votes.pro.length + c.votes.contre.length) >= Math.min(2, n);
}
async function checkElectionSecteur(g, c) {
  if (secteurElectionGagnee(g, c)) {
    g.regent = c.from;
    delete g.candidatures[c.id];
    await saveSecteurs();
    broadcast({ t: "secteurRole", gid: g.id, target: c.from, role: "regent" });
    logMsg("", `👑 @${c.from} est élu Régent du secteur « ${g.nom} ».`);
    renderSecteurs();
  }
}
async function voterCandidatureSecteur(gid, cid, pro) {
  const g = secteurs[gid];
  const c = g && g.candidatures[cid];
  if (!g || !c || !g.membres.includes(profile.id) || c.from === profile.id) return;
  if (c.votes.pro.includes(profile.id) || c.votes.contre.includes(profile.id)) return;
  (pro ? c.votes.pro : c.votes.contre).push(profile.id);
  await saveSecteurs();
  broadcast({ t: "secteurCandVote", gid, cid, pro, voter: profile.id });
  renderSecteurs();
  await checkElectionSecteur(g, c);
}

// ---- RIC de secteur contre le Régent (mêmes seuils démocratiques que le RIC de village) ----
function ricSecteurActif(g) { return Object.values(g.rics).find((r) => !r.clos && Date.now() < r.endsAt) || null; }
function canConvoquerRICSecteur(g) {
  if (!g || !g.regent || g.regent === profile.id || !g.membres.includes(profile.id)) return false;
  if (!interactions.has(g.regent)) return false;
  if (ricSecteurActif(g)) return false;
  const n = membresConnusSecteur(g);
  return g.contestations.length >= Math.max(1, Math.ceil((RIC_CONTEST_PCT / 100) * n));
}
async function contesterRegent(gid) {
  const g = secteurs[gid];
  if (!g || !g.regent || g.regent === profile.id) return;
  if (!g.contestations.includes(profile.id)) {
    g.contestations.push(profile.id);
    await saveSecteurs();
    broadcast({ t: "secteurContest", gid, voter: profile.id });
    renderSecteurs();
  }
}
async function convoquerRICSecteur(gid) {
  const g = secteurs[gid];
  if (!canConvoquerRICSecteur(g)) return;
  const ric = { id: crypto.randomUUID(), target: g.regent, motif: document.getElementById("ricMotif").value, from: profile.id, ts: Date.now(), endsAt: Date.now() + RIC_DUREE_MS, demandeurs: [...g.contestations], votes: {}, clos: false };
  g.rics[ric.id] = ric;
  await saveSecteurs();
  broadcast({ t: "secteurRIC", gid, ric });
  logMsg("", `🗳️ RIC de secteur convoqué contre le Régent @${g.regent} de « ${g.nom} » (motif : ${ric.motif}).`);
  renderSecteurs();
}
function ricSecteurDecision(g, ric) {
  const votes = Object.values(ric.votes);
  const pro = votes.filter(Boolean).length;
  const n = membresConnusSecteur(g);
  const besoin = Math.max(2, Math.floor((RIC_REVOKE_PCT / 100) * n) + 1);
  return { pro, contre: votes.length - pro, total: votes.length, besoin, n, revoque: votes.length > 0 && pro >= besoin };
}
async function voterRICSecteur(gid, rid, revoquer) {
  const g = secteurs[gid];
  const ric = g && g.rics[rid];
  if (!g || !ric || ric.clos || ric.target === profile.id || !g.membres.includes(profile.id)) return;
  if (ric.votes[profile.id] !== undefined) return;
  ric.votes[profile.id] = revoquer;
  await saveSecteurs();
  broadcast({ t: "secteurRICVote", gid, rid, revoquer, voter: profile.id });
  renderSecteurs();
  await cloturerRICSecteur(g, ric);
}
async function cloturerRICSecteur(g, ric) {
  const d = ricSecteurDecision(g, ric);
  if (!ric.clos && (Date.now() >= ric.endsAt || d.total >= d.n || d.pro >= d.besoin)) {
    ric.clos = true; ric.closTs = Date.now(); ric.resultat = { pro: d.pro, contre: d.contre, revoque: d.revoque };
    if (d.revoque) await logJournal("RIC secteur", `Régent @${ric.target} révoqué du secteur « ${g.nom} » (${d.pro}/${d.n}).`);
    if (d.revoque) { g.regent = null; logMsg("", `🚪 Régent @${ric.target} révoqué du secteur « ${g.nom} » (${d.pro}/${d.n}, besoin ${d.besoin}).`); }
    else logMsg("", `✅ Régent @${ric.target} maintenu dans « ${g.nom} » (${d.pro} révoquer / ${d.contre} conserver).`);
    await saveSecteurs();
    broadcast({ t: "secteurRICClos", gid, ric });
    renderSecteurs();
  }
}

// ---- rendu + réception P2P des secteurs ----
function renderSecteurs() {
  const ul = document.getElementById("sectList");
  if (!ul) return;
  const liste = Object.values(secteurs).sort((a, b) => b.ts - a.ts);
  if (!liste.length) { ul.innerHTML = '<li class="empty">Aucun secteur pour l\'instant.</li>'; return; }
  ul.innerHTML = "";
  for (const g of liste) {
    const n = membresConnusSecteur(g);
    const suisMembre = g.membres.includes(profile.id);
    const li = document.createElement("li");
    let html = `🏰 <strong>${esc(g.nom)}</strong> (${esc(g.id)}) — ${esc(g.desc || "")}<br>
      👤 fondateur @${esc(g.fondateur)} · 👑 régent ${g.regent ? "@" + esc(g.regent) : "aucun"} · ${g.membres.length} membre(s) déclarés, ~${n} connus · contestations ${g.contestations.length}/${Math.max(1, Math.ceil((RIC_CONTEST_PCT / 100) * n))}`;
    li.innerHTML = html;
    const row = document.createElement("div");
    row.className = "row";
    if (suisMembre) {
      const bQ = document.createElement("button"); bQ.textContent = "Quitter"; bQ.className = "danger";
      bQ.onclick = () => quitterSecteur(g.id);
      const bP = document.createElement("button"); bP.textContent = "Postuler Régent";
      bP.onclick = () => postulerRegent(g.id);
      const bC = document.createElement("button"); bC.textContent = "⚠️ Contester le Régent";
      bC.onclick = () => contesterRegent(g.id);
      const bR = document.createElement("button"); bR.textContent = "🗳️ RIC secteur"; bR.className = "danger";
      bR.onclick = () => convoquerRICSecteur(g.id);
      row.appendChild(bQ); row.appendChild(bP); row.appendChild(bC); row.appendChild(bR);
    } else {
      const bJ = document.createElement("button"); bJ.textContent = "Rejoindre";
      bJ.onclick = () => rejoindreSecteur(g.id);
      row.appendChild(bJ);
    }
    li.appendChild(row);
    // messagerie de groupe du secteur (membres uniquement)
    if (suisMembre) {
      const mrow = document.createElement("div");
      mrow.className = "row";
      const minp = document.createElement("input");
      minp.placeholder = "Message au secteur « " + g.nom + " »…"; minp.maxLength = 500;
      const mb = document.createElement("button");
      mb.textContent = "📣"; mb.style.padding = "3px 8px";
      mb.onclick = () => { envoyerMsgSecteur(g.id, minp.value.trim()); minp.value = ""; };
      mrow.appendChild(minp); mrow.appendChild(mb);
      li.appendChild(mrow);
    }
    // événements (défis) du secteur
    for (const e of eventsDuSecteur(g.id)) {
      const ev = document.createElement("div");
      ev.className = "hint";
      const clot = Math.max(0, Math.round((e.cloture - Date.now()) / 86400000));
      ev.innerHTML = `🎯 <strong>${esc(e.titre)}</strong> — ${esc(e.desc || "")} (${e.soumissions.length} soumission(s), ${cl} j restants)`;
      if (suisMembre && Date.now() < e.cloture) {
        const srow = document.createElement("div");
        srow.className = "row";
        const sel = document.createElement("select");
        sel.innerHTML = '<option value="">— choisir une de mes créations —</option>';
        (async () => { const posts = (await dbGet("posts")) || []; for (const p of posts.filter((x) => x.author === profile.id)) { const o = document.createElement("option"); o.value = p.id; o.textContent = p.title; sel.appendChild(o); } })();
        const sb = document.createElement("button");
        sb.textContent = "Soumettre"; sb.style.padding = "3px 8px";
        sb.onclick = () => { if (sel.value) soumettreEvent(e.id, sel.value); };
        srow.appendChild(sel); srow.appendChild(sb);
        ev.appendChild(srow);
      }
      li.appendChild(ev);
    }
    if (suisMembre && peutGererEvent(g)) {
      const erow = document.createElement("div");
      erow.className = "row";
      const ei = document.createElement("input");
      ei.placeholder = "Titre du défi…"; ei.maxLength = 60;
      const eb = document.createElement("button");
      eb.textContent = "🎯 Créer un événement"; eb.style.padding = "3px 8px";
      eb.onclick = () => { if (ei.value.trim()) creerEvent(g.id, ei.value.trim(), ""); };
      erow.appendChild(ei); erow.appendChild(eb);
      li.appendChild(erow);
    }
    // candidatures en cours
    for (const c of Object.values(g.candidatures)) {
      const sub = document.createElement("div");
      sub.className = "hint";
      sub.textContent = `📜 @${esc(c.from)} candidat·e Régent (${c.votes.pro.length} pour / ${c.votes.contre.length} contre)`;
      if (suisMembre && c.from !== profile.id && !c.votes.pro.includes(profile.id) && !c.votes.contre.includes(profile.id)) {
        const r2 = document.createElement("div"); r2.className = "row";
        const bP = document.createElement("button"); bP.textContent = "👍";
        const bC = document.createElement("button"); bC.textContent = "👎"; bC.className = "danger";
        bP.onclick = () => voterCandidatureSecteur(g.id, c.id, true);
        bC.onclick = () => voterCandidatureSecteur(g.id, c.id, false);
        r2.appendChild(bP); r2.appendChild(bC);
        sub.appendChild(r2);
      }
      li.appendChild(sub);
    }
    // RIC en cours
    for (const ric of Object.values(g.rics)) {
      if (ric.clos) continue;
      const d = ricSecteurDecision(g, ric);
      const sub = document.createElement("div");
      sub.className = "hint";
      sub.textContent = `🗳️ RIC contre @${esc(ric.target)} — motif « ${esc(ric.motif)} » — ${d.pro} 🚪 / ${d.contre} ✅ (besoin ${d.besoin}/${d.n})`;
      if (suisMembre && ric.target !== profile.id && ric.votes[profile.id] === undefined) {
        const r2 = document.createElement("div"); r2.className = "row";
        const bR = document.createElement("button"); bR.textContent = "🚪 Révoquer"; bR.className = "danger";
        const bK = document.createElement("button"); bK.textContent = "✅ Conserver";
        bR.onclick = () => voterRICSecteur(g.id, ric.id, true);
        bK.onclick = () => voterRICSecteur(g.id, ric.id, false);
        r2.appendChild(bR); r2.appendChild(bK);
        sub.appendChild(r2);
      }
      li.appendChild(sub);
    }
    ul.appendChild(li);
  }
}

(function extendOnMsgSecteurs() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "secteur") {
      notif("secteursCard");
      const g = m.groupe;
      if (g && !secteurs[g.id]) { secteurs[g.id] = g; saveSecteurs().then(renderSecteurs); }
      else if (g) { secteurs[g.id] = { ...secteurs[g.id], ...g }; saveSecteurs().then(renderSecteurs); }
      if (g && g.membres.includes(profile.id)) joinSecteurLobby(g.id);
    } else if (m.t === "secteurCand") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid];
      if (g && !g.candidatures[m.cand.id]) { g.candidatures[m.cand.id] = m.cand; saveSecteurs().then(renderSecteurs); }
    } else if (m.t === "secteurCandVote") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid]; const c = g && g.candidatures[m.cid];
      if (c && !c.votes.pro.includes(m.voter) && !c.votes.contre.includes(m.voter)) {
        (m.pro ? c.votes.pro : c.votes.contre).push(m.voter);
        saveSecteurs().then(() => { renderSecteurs(); checkElectionSecteur(g, c); });
      }
    } else if (m.t === "secteurRole") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid];
      if (g && m.role === "regent") { g.regent = m.target; saveSecteurs().then(renderSecteurs); }
    } else if (m.t === "secteurContest") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid];
      if (g && !g.contestations.includes(m.voter)) { g.contestations.push(m.voter); saveSecteurs().then(renderSecteurs); }
    } else if (m.t === "secteurRIC") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid];
      if (g && !g.rics[m.ric.id]) { g.rics[m.ric.id] = m.ric; saveSecteurs().then(renderSecteurs); }
    } else if (m.t === "secteurRICVote") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid]; const ric = g && g.rics[m.rid];
      if (ric && ric.votes[m.voter] === undefined) { ric.votes[m.voter] = m.revoquer; saveSecteurs().then(async () => { renderSecteurs(); await cloturerRICSecteur(g, ric); }); }
    } else if (m.t === "secteurRICClos") {
      notif("secteursCard");
      notif("secteursCard");
      const g = secteurs[m.gid];
      if (g) { g.rics[m.ric.id] = m.ric; if (m.ric.resultat && m.ric.resultat.revoque) g.regent = null; saveSecteurs().then(renderSecteurs); }
    }
  };
})();

// ================= L9 — Ergonomie : onboarding, recherche, notifications, thème =================
// ---- Notifications : badge sur la carte concernée quand un événement arrive ----
const notifCounts = {};
function updateNotifBadge(cardId) {
  const h = document.querySelector("#" + cardId + " h2");
  if (!h) return;
  let b = h.querySelector(".notif-badge");
  const n = notifCounts[cardId] || 0;
  if (n > 0) {
    if (!b) { b = document.createElement("span"); b.className = "notif-badge"; h.appendChild(b); }
    b.textContent = n > 9 ? "9+" : String(n);
  } else if (b) b.remove();
}
function notif(cardId) { notifCounts[cardId] = (notifCounts[cardId] || 0) + 1; updateNotifBadge(cardId); }
for (const cardId of ["profilCard", "pairsCard", "chatCard", "modCard", "villageCard", "secteursCard", "postsCard", "yggdrasilCard", "journalCard"]) {
  const el = document.getElementById(cardId);
  if (el) el.addEventListener("click", () => { notifCounts[cardId] = 0; updateNotifBadge(cardId); });
}

// ---- Recherche globale : filtre les listes (pairs, paliers, secteurs) ----
document.getElementById("searchInput").addEventListener("input", (e) => {
  const q = e.target.value.trim().toLowerCase();
  for (const listId of ["peerList", "rankList", "sectList", "postList", "candList", "ricList"]) {
    const ul = document.getElementById(listId);
    if (!ul) continue;
    for (const li of ul.querySelectorAll("li")) {
      li.style.display = !q || li.textContent.toLowerCase().includes(q) ? "" : "none";
    }
  }
});

// ---- Thème clair / sombre ----
const THEMES = [
  { id: "dark",   cls: "",        label: "🌌 Nuit" },
  { id: "noir",   cls: "noir",    label: "🖤 Encre" },
  { id: "brume",  cls: "brume",   label: "🌫️ Brume" },
  { id: "ocean",  cls: "ocean",   label: "🌊 Océan" },
  { id: "aurore", cls: "aurore",  label: "🌿 Aurore" },
  { id: "sable",  cls: "sable",   label: "🏜️ Sable" },
  { id: "sunset", cls: "sunset",  label: "🌆 Crépuscule" },
  { id: "light",  cls: "light",   label: "☀️ Clair" },
  { id: "lin",    cls: "lin",     label: "🤍 Lin" },
];
const THEME_CLASSES = ["light", "sunset", "ocean", "aurore", "sable", "noir", "brume", "lin"];
function applyTheme() {
  const t = (profile.theme && THEMES.some((x) => x.id === profile.theme)) ? profile.theme : "dark";
  const cur = THEMES.find((x) => x.id === t) || THEMES[0];
  for (const c of THEME_CLASSES) document.body.classList.toggle(c, cur.cls === c);
  const sel = document.getElementById("themeSelect");
  if (sel) sel.value = t;
}
document.getElementById("logoTitle").onclick = async () => {
  const cur = THEMES.findIndex((x) => x.id === (profile.theme || "dark"));
  profile.theme = THEMES[(cur + 1) % THEMES.length].id;
  await dbSet("profile", profile);
  applyTheme();
};
document.getElementById("themeSelect").onchange = async (e) => {
  profile.theme = e.target.value;
  await dbSet("profile", profile);
  applyTheme();
};

// ---- Onboarding guidé (première ouverture du compte) ----
function showOnboarding() {
  const overlay = document.getElementById("onboardOverlay");
  const box = document.getElementById("onboardBox");
  overlay.style.display = "flex";
  const opts = DOMAINES.map((d) => `<option value="${d.id}">${d.icon} ${d.name}</option>`).join("");
  box.innerHTML = `
    <p class="hint">3 étapes pour commencer :</p>
    <input id="obPseudo" placeholder="Ton pseudo d'artiste" maxlength="30">
    <label class="hint">Tes villages (5 max, Ctrl/Cmd pour plusieurs) :</label>
    <select id="obVillages" multiple size="5">${opts}</select>
    <label class="hint">Village principal (tes responsabilités y seront) :</label>
    <select id="obDomaine">${opts}</select>
    <textarea id="obBio" placeholder="Ta bio courte…" maxlength="140"></textarea>
    <button id="obBtn">C'est parti ! 🚀</button>
    <p class="hint" id="obMsg"></p>`;
  document.getElementById("obBtn").onclick = async () => {
    const pseudo = document.getElementById("obPseudo").value.trim();
    const msg = document.getElementById("obMsg");
    if (!pseudo) { msg.textContent = "Choisis un pseudo."; return; }
    profile.pseudo = pseudo;
    profile.bio = document.getElementById("obBio").value.trim();
    profile.domaine = document.getElementById("obDomaine").value;
    const sel = document.getElementById("obVillages");
    profile.villages = [...sel.selectedOptions].map((o) => o.value).slice(0, 5);
    if (!profile.villages.length) profile.villages = [profile.domaine];
    if (!profile.villages.includes(profile.domaine)) profile.villages.unshift(profile.domaine);
    profile.onboarded = true;
    await dbSet("profile", profile);
    overlay.style.display = "none";
    syncProfileSecteurs();
    joinVillageLobbies();
    announce();
    renderVillage();
    logMsg("", "🎉 Bienvenue, " + pseudo + " ! Tu es membre de : " + domaineTags(profile.villages) + " (principal : " + domaineLabel(profile.domaine) + ").");
  };
}

// ================= L10 — Fil public social : réactions & commentaires (signés, répliqués P2P) =================
let reactions = {}; // postId -> { kind: { userId: ts } }
let comments = {};  // postId -> [{ id, postId, from, text, ts }]
async function loadSocial() {
  reactions = (await dbGet("reactions")) || {};
  comments = (await dbGet("comments")) || {};
}
async function saveSocial() { await dbSet("reactions", reactions); await dbSet("comments", comments); }
function react(postId, kind) {
  (async () => { const posts = (await dbGet("posts")) || []; const p = posts.find((x) => x.id === postId); if (p && p.author !== profile.id) addXP(profile.id, 2, "réaction bienveillante"); })();
  const r = reactions[postId] = reactions[postId] || {};
  const k = r[kind] = r[kind] || {};
  k[profile.id] = Date.now();
  saveSocial().then(async () => renderPosts((await dbGet("posts")) || []));
  broadcast({ t: "react", postId, kind, from: profile.id, ts: Date.now() });
}
async function addComment(postId, text) {
  const c = { id: crypto.randomUUID(), postId, from: profile.id, text, ts: Date.now() };
  (comments[postId] = comments[postId] || []).push(c);
  mirrorCommentToServer(postId, c);
  await saveSocial();
  const posts = (await dbGet("posts")) || [];
  renderPosts(posts);
  broadcast({ t: "comment", comment: c });
  notif("postsCard");
}
(function extendOnMsgSocial() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "react") {
      const r = reactions[m.postId] = reactions[m.postId] || {};
      const k = r[m.kind] = r[m.kind] || {};
      if (!k[m.from]) { k[m.from] = m.ts || Date.now(); saveSocial().then(async () => { const posts = (await dbGet("posts")) || []; renderPosts(posts); }); }
    } else if (m.t === "comment") {
      const list = comments[m.comment.postId] = comments[m.comment.postId] || [];
      if (!list.find((c) => c.id === m.comment.id)) {
        list.push(m.comment);
        saveSocial().then(async () => { const posts = (await dbGet("posts")) || []; renderPosts(posts); });
        notif("postsCard");
      }
    }
  };
})();

// ================= L11 — Engagement : événements de secteur, messagerie de groupe, statistiques =================
// Événements (défis) de secteur : créés par le fondateur ou le Régent, soumissions des membres.
let events = {}; // id -> { id, gid, titre, desc, from, ts, cloture, soumissions: [{postId, from, ts}] }
async function loadEvents() { events = (await dbGet("events")) || {}; }
async function saveEvents() { await dbSet("events", events); }
function eventsDuSecteur(gid) { return Object.values(events).filter((e) => e.gid === gid); }
function peutGererEvent(g) { return g.fondateur === profile.id || g.regent === profile.id || droitsOf(profile.id).peutCreerEvent; }
async function creerEvent(gid, titre, desc) {
  const g = secteurs[gid];
  if (!g || !g.membres.includes(profile.id) || !peutGererEvent(g) || !titre) return;
  const e = { id: crypto.randomUUID().slice(0, 8), gid, titre, desc, from: profile.id, ts: Date.now(), cloture: Date.now() + 7 * 86400000, soumissions: [] };
  events[e.id] = e;
  await saveEvents();
  broadcast({ t: "event", event: e });
  renderSecteurs();
}
async function soumettreEvent(eid, postId) {
  const e = events[eid];
  if (!e || Date.now() > e.cloture) return;
  const g = secteurs[e.gid];
  if (!g || !g.membres.includes(profile.id)) return;
  const posts = (await dbGet("posts")) || [];
  const p = posts.find((x) => x.id === postId);
  if (!p || p.author !== profile.id) return;
  if (e.soumissions.find((s) => s.postId === postId)) return;
  e.soumissions.push({ postId, from: profile.id, ts: Date.now() });
  await saveEvents();
  broadcast({ t: "event", event: e });
  renderSecteurs();
}
// Messagerie de groupe d'un secteur (relayée à tous les membres du swarm)
async function envoyerMsgSecteur(gid, text) {
  if (!text) return;
  broadcast({ t: "sectMsg", gid, text, from: profile.id, pseudo: profile.pseudo, ts: Date.now() });
  logMsg("secteur " + gid, text, true);
}
// Statistiques du village (carte Village)
function renderVillageStats() {
  const el = document.getElementById("villageStats");
  if (!el) return;
  const cands = Object.values(village.candidatures).length;
  const rics = Object.values(village.rics || {}).filter((r) => !r.clos).length;
  el.textContent = `📊 ${peers.size} pair(s) connectés · ${cands} candidature(s) en cours · ${rics} RIC ouvert(s) · ${Object.keys(secteurs).length} secteur(s) connus`;
}
(function extendOnMsgEvents() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "event") {
      if (!events[m.event.id] || JSON.stringify(events[m.event.id]) !== JSON.stringify(m.event)) {
        events[m.event.id] = m.event;
        saveEvents().then(renderSecteurs);
        notif("secteursCard");
      }
    } else if (m.t === "sectMsg") {
      const g = secteurs[m.gid];
      if (g && g.membres.includes(profile.id)) { logMsg("secteur « " + g.nom + " » @" + m.from, m.text, false); notif("secteursCard"); }
    }
  };
})();
setInterval(renderVillageStats, 15000);

// ================= L12 — Transparence : journal public des décisions + appels (contestation formelle) =================
let journal = []; // [{ ts, type, text }]
async function loadJournal() { journal = (await dbGet("journal")) || []; }
async function saveJournal() { await dbSet("journal", journal.slice(-200)); }
async function logJournal(type, text) {
  journal.push({ ts: Date.now(), type, text });
  await saveJournal();
  renderJournal();
  broadcast({ t: "journal", entry: journal[journal.length - 1] });
}
function renderJournal() {
  const ul = document.getElementById("journalList");
  if (!ul) return;
  if (!journal.length) { ul.innerHTML = '<li class="empty">Aucune décision enregistrée.</li>'; return; }
  ul.innerHTML = "";
  for (const e of [...journal].reverse().slice(0, 30)) {
    const li = document.createElement("li");
    li.textContent = `${new Date(e.ts).toLocaleString("fr-FR")} — [${e.type}] ${e.text}`;
    ul.appendChild(li);
  }
}
// Appel contre une exclusion : l'exclu convoque les référents, 2 votes "réintégrer" lèvent l'exclusion
let appels = {}; // targetId -> { pro: [ids], ts }
async function loadAppels() { appels = (await dbGet("appels")) || {}; }
async function saveAppels() { await dbSet("appels", appels); }
async function faireAppel(targetId) {
  if (!isExcluded(targetId) || targetId !== profile.id) return;
  appels[targetId] = appels[targetId] || { pro: [], ts: Date.now() };
  await saveAppels();
  broadcast({ t: "appel", target: targetId, voter: profile.id });
  await logJournal("appel", `@${targetId} fait appel de son exclusion — vote des référents ouvert.`);
  renderModQueue();
}
async function voterAppel(targetId, pro) {
  if (!isReferent(domainOf(targetId))) return;
  const a = appels[targetId] = appels[targetId] || { pro: [], ts: Date.now() };
  if (pro) { if (!a.pro.includes(profile.id)) a.pro.push(profile.id); }
  await saveAppels();
  broadcast({ t: "appelVote", target: targetId, pro, voter: profile.id });
  renderModQueue();
  if (a.pro.length >= 2 && isExcluded(targetId)) {
    excluded = excluded.filter((x) => x !== targetId);
    await saveExcluded();
    delete appels[targetId];
    await saveAppels();
    await logJournal("appel accepté", `@${targetId} est réintégré (2 référents ont voté la levée de l'exclusion).`);
    const posts = (await dbGet("posts")) || [];
    renderPosts(posts);
    renderModQueue(); renderRanks();
  }
}
(function extendOnMsgJournal() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "journal") {
      if (!journal.find((e) => e.ts === m.entry.ts && e.text === m.entry.text)) {
        journal.push(m.entry); saveJournal().then(renderJournal);
      }
    } else if (m.t === "appel") {
      appels[m.target] = appels[m.target] || { pro: [], ts: Date.now() };
      saveAppels().then(renderModQueue);
      notif("modCard");
    } else if (m.t === "appelVote") {
      const a = appels[m.target] = appels[m.target] || { pro: [], ts: Date.now() };
      if (m.pro && !a.pro.includes(m.voter)) { a.pro.push(m.voter); saveAppels().then(renderModQueue); }
    }
  };
})();

// ================= L13 — Technique : export des données, file d'attente hors-ligne, soutien =================
// Export complet des données (promis par la charte)
document.getElementById("btnExport").onclick = async () => {
  const keys = ["account", "profile", "posts", "rep", "interactions", "excluded", "exilDecisions", "village", "secteurs", "events", "journal", "appels", "reactions", "comments", "soutiens", "outbox"];
  const data = {};
  for (const k of keys) data[k] = await dbGet(k);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "artspace-export-" + new Date().toISOString().slice(0, 10) + ".json";
  a.click();
  URL.revokeObjectURL(a.href);
  logMsg("", "📦 Export généré (" + Object.keys(data).length + " tables).");
};

// File d'attente hors-ligne : si aucun pair n'est connecté, le message est stocké et renvoyé à la prochaine connexion
async function outboxPush(payload) {
  const q = (await dbGet("outbox")) || [];
  q.push(payload);
  await dbSet("outbox", q.slice(-50));
}
async function outboxFlush(wire) {
  const q = (await dbGet("outbox")) || [];
  if (!q.length) return;
  await dbSet("outbox", []);
  for (const payload of q) {
    try { wire.send(JSON.stringify(payload)); } catch (e) {}
  }
}

// Soutien entre artistes (optionnel, sans pub) : un soutien signé par membre, répliqué P2P
let soutiens = {}; // targetId -> { from: ts }
async function loadSoutiens() { soutiens = (await dbGet("soutiens")) || {}; }
async function saveSoutiens() { await dbSet("soutiens", soutiens); }
async function soutenir(targetId) {
  if (!canVote(targetId)) { logMsg("", "Soutien indisponible : interagis d'abord avec ce membre."); return; }
  const s = soutiens[targetId] = soutiens[targetId] || {};
  if (s[profile.id]) return;
  s[profile.id] = Date.now();
  await saveSoutiens();
  broadcast({ t: "soutien", target: targetId, from: profile.id, ts: Date.now() });
  await logJournal("soutien", `@${profile.id} soutient @${targetId}.`);
  renderRanks();
  logMsg("", `💝 Tu soutiens @${targetId}.`);
}
(function extendOnMsgSoutien() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "soutien") {
      const s = soutiens[m.target] = soutiens[m.target] || {};
      if (!s[m.from]) { s[m.from] = m.ts || Date.now(); saveSoutiens().then(renderRanks); }
    }
  };
})();

// ================= L14 — Client de l'API serveur optionnelle (gros médias + recherche globale) =================
async function mirrorProfileToServer() {
  if (!profile.apiUrl) return;
  try {
    await fetch(profile.apiUrl + "/api/profiles/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: profile.id, email_hash: (await dbGet("account"))?.emailHash || null, pseudo: profile.pseudo, domaine: profile.domaine, villages: myVillages(), bio: profile.bio, liens: myLiens(), statut_pro: profile.statutPro || "", pubkey: session ? session.pubJwk : {} }),
    });
  } catch (e) {}
}
// recherche globale : résultats du serveur (si API configurée) + filtre local
document.getElementById("searchInput").addEventListener("input", async (e) => {
  const q = e.target.value.trim();
  const ul = document.getElementById("searchResults");
  if (!q || !profile.apiUrl) { if (ul) ul.innerHTML = ""; return; }
  try {
    const r = await fetch(profile.apiUrl + "/api/search/?q=" + encodeURIComponent(q));
    if (!r.ok) return;
    const j = await r.json();
    ul.innerHTML = "";
    for (const p of j.profiles) {
      const li = document.createElement("li");
      li.textContent = `🌐 @${p.handle} ${p.pseudo} (${domaineLabel(p.domaine)}) — ${p.bio || ""}`;
      ul.appendChild(li);
    }
    for (const m of j.media) {
      const li = document.createElement("li");
      li.textContent = `🌐 📦 ${m.title} (${m.kind}, par @${m.uploader_handle || "?"}) — ${profile.apiUrl}${m.url}`;
      ul.appendChild(li);
    }
    if (!j.profiles.length && !j.media.length) ul.innerHTML = '<li class="empty">Aucun résultat serveur.</li>';
  } catch (e) {}
});

// ================= L15 — Import de données depuis d'autres réseaux =================
// Supporte : Facebook (posts JSON), Instagram (export JSON), YouTube/Google Takeout
// (watch-history.json, subscriptions.csv), X/Twitter (data/tweets.js), Myspace, Pinterest
// et tout export JSON générique. Plusieurs fichiers peuvent être sélectionnés d'un coup.
function parseSocialExport(text) {
  text = text.trim();
  // X/Twitter : "window.YTD.tweets.part0 = [...]"
  const xMatch = text.match(/window\.YTD\.[\w.]+\s*=\s*([\s\S]*)$/);
  if (xMatch) text = xMatch[1];
  let data;
  try { data = JSON.parse(text); } catch (e) {
    // CSV (ex. subscriptions YouTube) : une ligne = une entrée
    if (text.includes(",") && text.split("\n").length > 1 && !text.startsWith("[") && !text.startsWith("{")) {
      const lines = text.split("\n").filter((l) => l.trim());
      const head = lines[0].toLowerCase();
      return lines.slice(1).map((l) => {
        const cols = l.split(/,(?=")/).map((c) => c.replace(/^"|"$/g, ""));
        if (head.includes("channel")) return { text: "Abonnement : " + (cols[2] || cols[0] || cols.join(" ")), ts: Date.now(), media: [], source: "youtube" };
        return { text: cols.join(" — "), ts: Date.now(), media: [], source: "csv" };
      });
    }
    return [];
  }
  const norm = (t, ts, media, source) => t ? { text: t, ts: ts || Date.now(), media: media || [], source } : null;
  const items = [];
  const arr = Array.isArray(data) ? data : (data.posts || (data.data && Array.isArray(data.data) ? data.data : (data.items || (data.messages ? [data] : []))));
  for (const it of arr) {
    if (!it || typeof it !== "object") continue;
    // X/Twitter : {tweet:{full_text, created_at}}
    if (it.tweet && it.tweet.full_text) {
      const p = norm(it.tweet.full_text, Date.parse(it.tweet.created_at) || Date.now(), [], "twitter");
      if (p) items.push(p);
      continue;
    }
    // Facebook : {timestamp, data:[{post}], attachments:[{media:{uri}}]}
    if (it.data && it.data[0] && (it.data[0].post || it.data[0].comment)) {
      const media = (it.attachments || []).map((a) => (a.media && a.media.uri) || a.uri).filter(Boolean);
      const p = norm(it.data[0].post || it.data[0].comment, (it.timestamp || 0) * 1000, media, "facebook");
      if (p) items.push(p);
      continue;
    }
    // Instagram : string_map_data / media
    if (it.string_map_data || (it.media && Array.isArray(it.media))) {
      const sm = it.string_map_data || {};
      const cap = (sm["Caption"] && sm["Caption"].value) || it.title || "";
      const taken = (sm["Taken at"] && sm["Taken at"].value) || it.taken_at || null;
      const ts = taken ? new Date(taken).getTime() : ((it.timestamp || it.creation_timestamp || 0) * 1000 || Date.now());
      const media = (it.media || []).map((m) => m.uri).filter(Boolean);
      const p = norm(cap, ts, media, "instagram");
      if (p) items.push(p);
      continue;
    }
    // YouTube watch-history : {title, titleUrl, time}
    if (it.title && (it.time || it.titleUrl)) {
      const ts = it.time ? new Date(it.time).getTime() : Date.now();
      const p = norm("▶ " + it.title + (it.titleUrl ? " (" + it.titleUrl + ")" : ""), ts, [], "youtube");
      if (p) items.push(p);
      continue;
    }
    // générique (Myspace, Pinterest, etc.)
    const text2 = it.post || it.message || it.text || it.body || it.caption || "";
    const tsRaw = it.created_at || it.time || it.date || 0;
    const ts2 = tsRaw ? (new Date(tsRaw).getTime() || (it.timestamp || it.created_time || 0) * 1000) : ((it.timestamp || it.created_time || 0) * 1000 || Date.now());
    const media2 = (it.attachments || it.media || it.images || []).map((a) => (a.media && a.media.uri) || a.uri || a.url).filter(Boolean);
    const p = norm(text2, ts2 || Date.now(), media2, it.source || "export");
    if (p) items.push(p);
  }
  return items;
}
async function importSocialFile(file) {
  const text = await file.text();
  const parsed = parseSocialExport(text);
  if (!parsed.length) { logMsg("", `❌ Aucune donnée reconnue dans « ${file.name} » (export JSON/CSV attendu).`); return 0; }
  const posts = (await dbGet("posts")) || [];
  let n = 0;
  const sources = new Set();
  for (const p of parsed) {
    sources.add(p.source);
    const post = { id: crypto.randomUUID(), author: profile.id, authorPseudo: profile.pseudo, title: p.text.slice(0, 60), type: p.media.length ? "photo" : "texte", desc: p.text, mediaUrl: p.media[0] || null, ts: p.ts || Date.now(), imported: true, source: p.source };
    posts.push(post);
    broadcast({ t: "post", post });
    n++;
  }
  await savePosts(posts);
  renderPosts(posts);
  await logJournal("import", `@${profile.id} a importé ${n} élément(s) depuis ${[...sources].join(", ")} (${file.name}).`);
  logMsg("", `📥 ${n} élément(s) importé(s) depuis « ${file.name} » (${[...sources].join(", ")}).`);
  notif("postsCard");
  return n;
}
document.getElementById("btnImportSocial").onclick = () => document.getElementById("importSocialFile").click();
document.getElementById("importSocialFile").onchange = async (e) => {
  let total = 0;
  for (const f of e.target.files) {
    try { total += await importSocialFile(f); } catch (err) { logMsg("", `❌ « ${f.name} » illisible : export JSON/CSV attendu.`); }
  }
  if (total) logMsg("", `📥 Total importé : ${total} élément(s).`);
  e.target.value = "";
};

// ================= L16 — Liens de soutien multiples + support par email =================
const SUPPORT_EMAIL = "support@artspace.example";

// Taille max P2P AUTOMATIQUE (zéro friction pour l'utilisateur) :
// - si une API serveur est configurée, les gros médias y partent de toute façon
// - sinon selon la qualité de connexion (navigator.connection) et la mémoire de l'appareil
function maxMediaMBAuto() {
  if (profile.apiUrl) return 20;
  const conn = (navigator.connection && navigator.connection.effectiveType) || "";
  const memGB = navigator.deviceMemory || 4;
  if (memGB <= 2) return 2;
  if (conn === "2g" || conn === "slow-2g") return 2;
  if (conn === "3g") return 5;
  return 8; // 4g ou inconnu
}
document.getElementById("supportMail").href = "mailto:" + SUPPORT_EMAIL;

// liens de soutien du profil : [{label, url}] (rétro-compat avec l'ancien lienSoutien)
function myLiens() {
  if (Array.isArray(profile.liens)) return profile.liens;
  return profile.lienSoutien ? [{ label: "💝 Soutien", url: profile.lienSoutien }] : [];
}
function renderLiensEditor() {
  const ul = document.getElementById("liensList");
  if (!ul) return;
  ul.innerHTML = "";
  for (const [i, l] of myLiens().entries()) {
    const li = document.createElement("li");
    li.innerHTML = l.url
      ? `💝 <a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label || l.url)}</a>`
      : `💝 <em>${esc(l.label)}</em> <span class="hint">(coordonnées communiquées en privé)</span>`;
    const b = document.createElement("button");
    b.textContent = "✖"; b.className = "danger"; b.style.padding = "2px 8px"; b.style.marginLeft = "6px";
    b.onclick = () => { profile.liens = myLiens().filter((_, j) => j !== i); dbSet("profile", profile).then(renderLiensEditor); };
    li.appendChild(b);
    ul.appendChild(li);
  }
}
document.getElementById("btnAddLien").onclick = () => {
  const preset = document.getElementById("lienPreset").value;
  const url = (document.getElementById("lienUrl").value.trim() || preset).trim();
  const label = document.getElementById("lienPreset").selectedOptions[0].textContent;
  // les presets "Virement" / "Facturation" n'ont pas d'URL : entrée texte, pas de lien
  const noUrl = label.includes("Virement") || label.includes("Facturation");
  if (!noUrl && !/^https?:\/\/.+/.test(url)) { logMsg("", "URL de soutien invalide (https://… attendu)."); return; }
  profile.liens = [...myLiens(), { label: "💝 " + label, url: noUrl ? "" : url }];
  dbSet("profile", profile).then(renderLiensEditor);
  document.getElementById("lienUrl").value = "";
};

// affichage public des liens de soutien dans la liste des membres
function liensBadge(p) {
  const ls = (p && Array.isArray(p.liens) && p.liens.length ? p.liens : (p && p.lienSoutien ? [{ label: "💝", url: p.lienSoutien }] : []));
  if (!ls.length) return "";
  return " " + ls.map((l) => l.url
    ? `<a href="${esc(l.url)}" target="_blank" rel="noopener" title="${esc(l.label || "soutenir")}">💝</a>`
    : `<span title="${esc(l.label || "soutenir")}">💝</span>`).join(" ");
}
function statutBadge(p) {
  const labels = { "intermittent": "🎭 intermittent", "auto-entreprise": "🧾 auto-entreprise", "association": "🏛️ asso", "guso": "🎟️ GUSO", "cesu": "🏠 CESU", "non-pro": "🎨 non-pro" };
  return p && p.statutPro && labels[p.statutPro] ? ` <span class="badge">${labels[p.statutPro]}</span>` : "";
}

// formulaire de support : envoi via l'API serveur si configurée, sinon mailto
document.getElementById("btnSupport").onclick = () => {
  const f = document.getElementById("supportForm");
  f.style.display = f.style.display === "none" ? "block" : "none";
};
document.getElementById("supSend").onclick = async () => {
  const subject = document.getElementById("supSubject").value.trim() || "(sans sujet)";
  const message = document.getElementById("supMsg").value.trim();
  if (!message) return;
  const acc = await dbGet("account");
  if (profile.apiUrl) {
    try {
      const r = await fetch(profile.apiUrl + "/api/support/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handle: profile.id, email_hash: acc ? acc.emailHash : null, subject, message }),
      });
      logMsg("", r.ok ? "🆘 Message envoyé au support ✓" : "🆘 Échec de l'envoi API (" + r.status + ") — essaie par email direct.");
    } catch (e) { logMsg("", "🆘 API injoignable — écris directement à " + SUPPORT_EMAIL); }
  } else {
    location.href = "mailto:" + SUPPORT_EMAIL + "?subject=" + encodeURIComponent("[ArtSpace] " + subject) + "&body=" + encodeURIComponent(message + "\n\n— @" + profile.id);
  }
  document.getElementById("supMsg").value = "";
};

// ================= L17 — Bulles d'aide contextuelles (mode ❓, zéro friction) =================
let helpMode = false;
function toggleHelp() {
  helpMode = !helpMode;
  document.getElementById("btnHelp").style.background = helpMode ? "#4fc3f7" : "";
  document.querySelectorAll("[data-help]").forEach((el) => {
    let b = el.querySelector(":scope > .help-bubble");
    if (helpMode && !b) {
      b = document.createElement("div");
      b.className = "help-bubble";
      b.textContent = "💡 " + el.getAttribute("data-help");
      el.style.position = "relative";
      el.appendChild(b);
    } else if (!helpMode && b) b.remove();
  });
}
document.getElementById("btnHelp").onclick = toggleHelp;

// ================= L18 — Points de bonheur (XP) & montée de grade =================
// Les points de bonheur sont la monnaie factice du jeu : JAMAIS affichés, seulement ressentis via les grades et les faveurs.
// L'utilisateur ne voit JAMAIS ses points : seul le nom du grade s'affiche.
// L'XP se gagne surtout par les BONNES ACTIONS (plus que par l'ancienneté) :
//   accueillir un nouveau membre (< 7 jours) par un premier message : +15
//   promouvoir la création d'un autre artiste (📣) : +10
//   parrainer un membre : +5 · réagir à la création d'un autre : +2
//   ancienneté +0,5/jour · présence +2/h (déjà comptées dans le score)
let xpStore = {}; // id -> { xp, lastRank, accueils: {newbieId: ts} }
async function loadXP() { xpStore = (await dbGet("xp")) || {}; }
async function saveXP() { await dbSet("xp", xpStore); }

async function addXP(id, amount, reason) {
  const x = xpStore[id] = xpStore[id] || { xp: 0, lastRank: 0, accueils: {} };
  x.xp += amount;
  await saveXP();
  broadcast({ t: "xp", target: id, amount, reason, from: profile.id });
  checkLevelUp(id);
}
function checkLevelUp(id) {
  const x = xpStore[id] = xpStore[id] || { xp: 0, lastRank: 0, accueils: {} };
  const r = rankOf(id);
  if (x.lastRank === undefined) x.lastRank = 0;
  if (r > x.lastRank) {
    x.lastRank = r;
    saveXP();
    if (id === profile.id || peers.has(id)) envoyerLettre(id, r);
  }
}
// La lettre à l'ancienne, publiée pour tous (journal + message + annonce P2P)
async function envoyerLettre(id, rank) {
  const nom = RANKS[rank];
  const lettre = `🎖️ LETTRE DE FÉLICITATIONS — Cher ${id === profile.id ? "camarade" : "@" + id}, c'est avec une immense joie que le Village constate ta fidélité, ta loyauté et ta bienveillance envers les autres. Par tes gestes d'accueil, de soutien et de partage, tu élèves la communauté tout entière. Nous avons l'honneur de t'annoncer ta promotion au rang de « ${nom.toUpperCase()} ». Continue ainsi, et que ta créativité illumine encore longtemps ArtSpace. — Le Village, avec toute sa considération.`;
  await logJournal("grade", `🎖️ @${id} passe au rang de « ${nom} ». ${lettre.slice(0, 120)}…`);
  logMsg("", lettre);
  notif("modCard");
  broadcast({ t: "levelup", id, rank });
}
// Accueil d'un nouveau : premier message à un compte de moins de 7 jours
async function xpAccueil(destId) {
  const p = peers.get(destId);
  const ageJours = p && p.profile && p.profile.createdAt ? (Date.now() - p.profile.createdAt) / 86400000 : 99;
  if (ageJours >= 7) return;
  const x = xpStore[profile.id] = xpStore[profile.id] || { xp: 0, lastRank: 0, accueils: {} };
  if (x.accueils[destId]) return;
  x.accueils[destId] = Date.now();
  await addXP(profile.id, 15, "accueil d'un nouveau membre");
  logMsg("", "🌱 Ton message de bienvenue a été remarqué : +XP d'accueil (les points restent secrets 😉).");
}
// Promotion d'un artiste : bouton 📣 sur une création
async function promouvoir(postId) {
  const posts = (await dbGet("posts")) || [];
  const p = posts.find((x) => x.id === postId);
  if (!p || p.author === profile.id) return;
  await addXP(profile.id, 10, "promotion d'un artiste");
  broadcast({ t: "promo", postId, from: profile.id });
  logMsg("", "📣 Tu as promu une création d'un autre artiste : +XP de bienveillance.");
}
(function extendOnMsgXP() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "xp") {
      const x = xpStore[m.target] = xpStore[m.target] || { xp: 0, lastRank: rankOf(m.target), accueils: {} };
      x.xp += m.amount;
      saveXP().then(() => { checkLevelUp(m.target); renderRanks(); });
    } else if (m.t === "levelup") {
      const x = xpStore[m.id] = xpStore[m.id] || { xp: 0, lastRank: m.rank, accueils: {} };
      x.lastRank = Math.max(x.lastRank || 0, m.rank);
      saveXP().then(renderRanks);
      logMsg("", `🎖️ @${m.id} vient de passer au rang de « ${RANKS[m.rank]} » — félicitations !`);
      notif("modCard");
    }
  };
})();

// ================= L19 — 🌳 L'YGGDRASIL, l'arbre à souhaits =================
// Chaque membre dépose un vœu (suggestion, prière, idée, remerciement) : il reçoit une rune,
// flotte sur l'arbre, et peut recevoir des ✨ bénédictions. À 3 bénédictions il fleurit 🌸
// et est consigné dans le journal. Le Grand Ancien (admin) voit tous les vœux.
const RUNES = ["ᚠ", "ᚢ", "ᚦ", "ᚨ", "ᚱ", "ᚲ", "ᚷ", "ᚹ", "ᚺ", "ᚾ", "ᛁ", "ᛃ", "ᛇ", "ᛈ", "ᛉ", "ᛊ", "ᛏ", "ᛒ", "ᛖ", "ᛗ", "ᛚ", "ᛜ", "ᛞ", "ᛟ"];
let wishes = []; // [{ id, from, pseudo, kind, text, rune, ts, benedictions: {id: ts}, fleuri }]
async function loadWishes() { wishes = (await dbGet("wishes")) || []; }
async function saveWishes() { await dbSet("wishes", wishes); }
async function deposerVoeu() {
  const text = document.getElementById("wishText").value.trim();
  if (!text) return;
  const bloqueV = peutVoeu();
  if (bloqueV) { logMsg("", bloqueV); return; }
  const kind = document.getElementById("wishKind").value;
  const w = { id: crypto.randomUUID(), from: profile.id, pseudo: profile.pseudo, kind, text, rune: RUNES[Math.floor(Math.random() * RUNES.length)], ts: Date.now(), benedictions: {}, fleuri: false };
  wishes.push(w);
  await saveWishes();
  await consommerQuota("voeux");
  renderDroits();
  broadcast({ t: "wish", wish: w });
  renderWishes();
  document.getElementById("wishText").value = "";
  logMsg("", `🌳 Ton vœu « ${text.slice(0, 40)}… » flotte désormais sur l'Yggdrasil (rune ${w.rune}).`);
  notif("yggdrasilCard");
}
document.getElementById("btnWish").onclick = deposerVoeu;
async function benir(wishId) {
  const w = wishes.find((x) => x.id === wishId);
  if (!w || w.benedictions[profile.id] || w.from === profile.id) return;
  const bloqueB = peutBenir();
  if (bloqueB) { logMsg("", bloqueB); return; }
  w.benedictions[profile.id] = Date.now();
  await consommerQuota("benedictions");
  await saveWishes();
  addXP(profile.id, 3, "bénédiction d'un vœu");
  broadcast({ t: "benediction", wishId, from: profile.id });
  renderWishes();
  const n = Object.keys(w.benedictions).length;
  if (n >= 3 && !w.fleuri) {
    w.fleuri = true;
    w.exauce = true; // selon la tradition, le vœu fleuri s'exauce
    await saveWishes();
    broadcast({ t: "wishFleuri", wishId, exauce: true });
    await logJournal("yggdrasil", `🌟 Le vœu ${w.rune} de @${w.from} (« ${w.text.slice(0, 60)}… ») a fleuri puis s'est EXAUcé sur l'Yggdrasil (3 bénédictions) — la tradition le proclame exaucé.`);
    logMsg("", `🌟 PROCLAMATION DE L'ARBRE — « Le vœu ${w.rune} de @${w.from} a fleuri… et s'exauce. » Selon la tradition, ainsi en est-il des vœux sincères bénis trois fois.`);
    // Récompense EXPONENTIELLE : chaque vœu exaucé consécutif rapporte le double du précédent
    // 1er = 20, 2e = 40, 3e = 80… (plafonné à 2560 points de bonheur)
    const x = xpStore[w.from] = xpStore[w.from] || { xp: 0, lastRank: 0, accueils: {}, streakVoeux: 0 };
    x.streakVoeux = (x.streakVoeux || 0) + 1;
    const streak = x.streakVoeux;
    const recompense = Math.min(20 * Math.pow(2, streak - 1), 2560);
    saveXP();
    if (w.from === profile.id) {
      await addXP(profile.id, recompense, `vœu exaucé n°${streak} par l'Yggdrasil`); // addXP broadcaste déjà l'XP
    } else {
      broadcast({ t: "xp", target: w.from, amount: recompense, reason: `vœu exaucé n°${streak} par l'Yggdrasil` });
    }
    if (w.from === profile.id) {
      logMsg("", `🌳 L'Yggdrasil exauce ton vœu n°${streak} : faveur de ${recompense} points de bonheur (secret 😉).`);
      if ([3, 5, 8, 13].includes(streak)) {
        await logJournal("faveur", `🌳 FAVEUR DE L'ARBRE — @${profile.id} en est à ${streak} vœux exaucés : l'Yggdrasil le comble de ses faveurs (lettre de félicitations envoyée).`);
        logMsg("", `📜 LETTRE DE L'ARBRE — Cher @${profile.id}, ${streak} vœux exaucés ! L'Yggdrasil te couvre de ses faveurs : ta fidélité et ta bienveillance envers les autres âmes ne passent pas inaperçues. — L'Arbre, avec toute sa majesté.`);
      }
    }
    notif("yggdrasilCard");
    renderWishes();
  }
}
function renderWishes() {
  const ul = document.getElementById("wishList");
  if (!ul) return;
  if (!wishes.length) { ul.innerHTML = '<li class="empty">Aucun vœu pour l\'instant — l\'arbre attend tes feuilles.</li>'; return; }
  ul.innerHTML = "";
  const exauces = wishes.filter((w) => w.exauce).length;
  const stats = document.getElementById("wishStats");
  if (stats) stats.textContent = String(exauces);
  const myStreak = (xpStore[profile.id] && xpStore[profile.id].streakVoeux) || 0;
  let streakEl = document.getElementById("wishStreak");
  if (!streakEl) { streakEl = document.createElement("p"); streakEl.id = "wishStreak"; streakEl.className = "hint"; ul.parentElement.insertBefore(streakEl, ul); }
  streakEl.textContent = myStreak > 0 ? `🔥 Ta série de vœux exaucés : ${myStreak} — chaque prochain vœu exaucé rapportera encore plus de bonheur…` : "";
  for (const w of [...wishes].reverse()) {
    const n = Object.keys(w.benedictions).length;
    const li = document.createElement("li");
    li.innerHTML = `${w.exauce ? "🌟" : w.fleuri ? "🌸" : "🌿"} <strong class="rune">${w.rune}</strong> <span class="badge">${esc(w.kind)}</span> <strong>@${esc(w.from)}</strong> (${esc(w.pseudo || "")}) : <em>${esc(w.text)}</em> — ${n} ✨`;
    if (w.from !== profile.id && !w.benedictions[profile.id]) {
      const b = document.createElement("button");
      b.textContent = "✨ Bénir"; b.style.padding = "2px 8px"; b.style.fontSize = "0.72rem"; b.style.marginLeft = "6px";
      b.onclick = () => benir(w.id);
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
}
(function extendOnMsgWishes() {
  const prev = window.__artspaceOnMsg;
  window.__artspaceOnMsg = (m) => {
    if (prev) prev(m);
    if (m.t === "wish") {
      if (!wishes.find((w) => w.id === m.wish.id)) { wishes.push(m.wish); saveWishes().then(renderWishes); notif("yggdrasilCard"); }
    } else if (m.t === "benediction") {
      const w = wishes.find((x) => x.id === m.wishId);
      if (w && !w.benedictions[m.from]) { w.benedictions[m.from] = Date.now(); saveWishes().then(renderWishes); }
    } else if (m.t === "wishFleuri") {
      const w = wishes.find((x) => x.id === m.wishId);
      if (w && !w.fleuri) {
        w.fleuri = true; w.exauce = !!m.exauce;
        saveWishes().then(renderWishes);
        logMsg("", m.exauce ? `🌟 Un vœu s'est EXAUcé sur l'Yggdrasil !` : `🌸 Un vœu a fleuri sur l'Yggdrasil !`);
        if (m.exauce && w.from === profile.id) {
          (async () => {
            const x = xpStore[profile.id] = xpStore[profile.id] || { xp: 0, lastRank: 0, accueils: {}, streakVoeux: 0 };
            x.streakVoeux = (x.streakVoeux || 0) + 1;
            const streak = x.streakVoeux;
            const recompense = Math.min(20 * Math.pow(2, streak - 1), 2560);
            await saveXP();
            await addXP(profile.id, recompense, `vœu exaucé n°${streak} par l'Yggdrasil`);
            logMsg("", `🌳 L'Yggdrasil exauce ton vœu n°${streak} : faveur de ${recompense} points de bonheur (secret 😉).`);
            if ([3, 5, 8, 13].includes(streak)) {
              await logJournal("faveur", `🌳 FAVEUR DE L'ARBRE — @${profile.id} en est à ${streak} vœux exaucés : l'Yggdrasil le comble de ses faveurs.`);
              logMsg("", `📜 LETTRE DE L'ARBRE — Cher @${profile.id}, ${streak} vœux exaucés ! L'Yggdrasil te couvre de ses faveurs. — L'Arbre, avec toute sa majesté.`);
            }
            renderWishes();
          })();
        }
      }
    }
  };
})();

// ================= L20 — Droits du Village : exponentiels dans le jeu, stables hors jeu =================
// Hors jeu, tout le monde a les MÊMES limites de contenu (pas de punition au début) :
//   10 publications/jour, 5 photos/jour, 3 vidéos/jour — identiques pour novice comme pour légende.
// Dans le jeu, les droits croissent avec le grade (exponentiel) :
//   vœux/jour = grade+1 · bénédictions/jour = grade+1 · fonder un secteur dès padawan ·
//   postuler dès padawan · adjoint dès compagnon · juge dès sage · maire dès étoile · référent dès étoile.
const QUOTAS = { posts: 10, photos: 5, videos: 3 }; // identiques pour tous, hors jeu
function droitsOf(id) {
  const r = rankOf(id);
  return {
    grade: r,
    voeuxJour: r + 1,
    benedictionsJour: Math.max(1, r),
    peutFonderSecteur: r >= 1,
    peutPostuler: r >= 1,
    peutCreerEvent: r >= 1,
    adjoint: r >= 2, juge: r >= 5, maire: r >= 6, referent: r >= 6, revoquer: r >= 6,
  };
}
// quotas journaliers locaux
let quotas = {};
async function loadQuotas() { quotas = (await dbGet("quotas")) || {}; }
async function saveQuotas() { await dbSet("quotas", quotas); }
function jourKey() { return new Date().toISOString().slice(0, 10); }
function quotaAujourdhui(kind) {
  if (quotas.day !== jourKey()) quotas = { day: jourKey(), posts: 0, photos: 0, videos: 0, voeux: 0, benedictions: 0 };
  return quotas[kind] || 0;
}
async function consommerQuota(kind) { quotas[kind] = quotaAujourdhui(kind) + 1; await saveQuotas(); }
function peutPublier(type) {
  if (quotaAujourdhui("posts") >= QUOTAS.posts) return "✋ Doucement ! Limite de " + QUOTAS.posts + " publications/jour atteinte (pareil pour tout le monde) — reviens demain 🌅";
  if (type === "photo" && quotaAujourdhui("photos") >= QUOTAS.photos) return "✋ " + QUOTAS.photos + " photos/jour max (même limite pour tous) — demain on repart !";
  if ((type === "video" || type === "musique") && quotaAujourdhui("videos") >= QUOTAS.videos) return "✋ " + QUOTAS.videos + " vidéos/musiques/jour max (même limite pour tous) — demain !";
  return null;
}
function peutVoeu() {
  const d = droitsOf(profile.id);
  if (quotaAujourdhui("voeux") >= d.voeuxJour) return `🌳 Limite de ${d.voeuxJour} vœu(x)/jour atteinte à ton grade « ${RANKS[d.grade]} » — elle grandit avec tes grades !`;
  return null;
}
function peutBenir() {
  const d = droitsOf(profile.id);
  if (quotaAujourdhui("benedictions") >= d.benedictionsJour) return `✨ ${d.benedictionsJour} bénédiction(s)/jour max à ton grade — reviens demain pour bénir encore.`;
  return null;
}
// affichage des droits (sans jamais révéler les points)
function renderDroits() {
  const el = document.getElementById("droitsHint");
  if (!el) return;
  const d = droitsOf(profile.id);
  el.textContent = `⚖️ Tes droits — grade « ${RANKS[d.grade]} » : ${QUOTAS.posts} publications/jour (${QUOTAS.photos} photos, ${QUOTAS.videos} vidéos — pareil pour tous) · 🌳 ${d.voeuxJour} vœu(x)/jour · ✨ ${d.benedictionsJour} bénédiction(s)/jour${d.peutFonderSecteur ? " · 🏰 fonder un secteur" : ""}${d.referent ? " · ⭐ référent (exils)" : ""}`;
}

// ================= L21 — Photo de profil (avatar) + album (10 photos, extensible serveur) =================
const ALBUM_MAX = 10;
let album = []; // [{ id, dataUrl?, mediaUrl?, title, ts }]
async function loadAlbum() { album = (await dbGet("album")) || []; }
async function saveAlbum() { await dbSet("album", album); }

// redimensionne une image côté client (canvas) pour alléger le stockage P2P
async function resizeImage(file, maxDim, quality) {
  const img = new Image();
  const url = URL.createObjectURL(file);
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  URL.revokeObjectURL(url);
  return c.toDataURL("image/jpeg", quality || 0.8);
}
// avatar
document.getElementById("avatarFile").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  profile.avatar = await resizeImage(f, 128, 0.75);
  await dbSet("profile", profile);
  renderAvatar();
  announce();
  logMsg("", "🖼️ Nouvelle photo de profil enregistrée.");
};
// ---------- Tampon de fiche (devotion) ----------
// Un tampon valide = photo tamponnée au grade RÉEL actuel -> +XP de dévotion.
// Tampon périmé/invalide (grade non à jour) -> pénalité de non-devotion, une fois.
function stampOf(p) { return (p && p.stamp) || null; }
function stampValid(id, p) { const st = stampOf(p); return !!(st && !st.stale && st.rank === rankOf(id)); }
function renderStampHint() {
  const el = document.getElementById("stampHint");
  if (!el) return;
  const st = stampOf(profile);
  if (!st) { el.textContent = "Fiche non tamponnée — le tampon au grade actuel rapporte des points de dévotion."; el.style.color = ""; return; }
  if (st.stale || st.rank !== rankOf(profile.id)) {
    el.textContent = `⚠️ Tampon invalide (indiquait « ${RANKS[st.rank] || st.rank} », grade actuel « ${RANKS[rankOf(profile.id)]} ») : pénalité de non-devotion appliquée. Retamponne ta fiche.`;
    el.style.color = "var(--danger)";
  } else {
    el.textContent = `🏷️ Fiche tamponnée et valide au grade « ${RANKS[st.rank]} » — +5 points de dévotion acquis.`;
    el.style.color = "var(--ok)";
  }
}
async function checkStamp() {
  const st = stampOf(profile);
  if (st && !st.stale && st.rank !== rankOf(profile.id)) {
    st.stale = true;
    await dbSet("profile", profile);
    await addXP(profile.id, -5, "tampon invalide / non-devotion (grade non à jour)");
    logMsg("", "⚠️ Ton tampon de fiche est invalide (grade non à jour) : -5 points de dévotion. Retamponne ta fiche pour redevenir exemplaire.");
    renderStampHint();
    renderRanks();
  }
}
function tampographeDuDomaine(dom) {
  for (const [id, r] of Object.entries(village.roles)) if (r.role === "tampographe" && r.domaine === (dom || profile.domaine)) return id;
  return null;
}
function renderStampReqs() {
  const ul = document.getElementById("stampReqList");
  if (!ul) return;
  const reqs = Object.entries(village.stampReqs || {}).filter(([, q]) => !q.done);
  ul.innerHTML = reqs.length ? "" : '<li class="empty">Aucune demande de tampon.</li>';
  const moiTampo = myRole() === "tampographe";
  for (const [from, q] of reqs) {
    const li = document.createElement("li");
    li.innerHTML = `🏷️ <strong>@${esc(from)}</strong> demande le tampon au grade « ${esc(RANKS[q.rank] || q.rank)} »${q.by ? ` — tamponné par @${esc(q.by)} ✅` : ""}`;
    if (moiTampo && !q.by) {
      const b = document.createElement("button");
      b.textContent = "Tamponner";
      b.style.cssText = "margin-left:8px;padding:3px 10px;font-size:0.75rem";
      b.onclick = async () => {
        q.by = profile.id; q.done = true;
        await saveVillage();
        broadcast({ t: "stampApply", target: from, rank: q.rank, by: profile.id, ts: Date.now() });
        logMsg("", `🏷️ Fiche de @${from} tamponnée officiellement au grade « ${RANKS[q.rank]} » par tes soins de Tampographe.`);
        renderStampReqs();
      };
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
}
document.getElementById("btnStamp").onclick = async () => {
  const r = rankOf(profile.id);
  const tampo = tampographeDuDomaine(profile.domaine);
  if (tampo && tampo !== profile.id) {
    // demande officielle au tampographe du village
    const q = village.stampReqs[profile.id] = { rank: r, ts: Date.now(), by: null, done: false };
    await saveVillage();
    broadcast({ t: "stampReq", from: profile.id, rank: r, ts: q.ts });
    logMsg("", `🏷️ Demande de tampon envoyée au Tampographe du village (grade « ${RANKS[r]} »). Dès validation : +5 points de dévotion.`);
    renderStampReqs();
    return;
  }
  // pas de tampographe élu : auto-tampon (sera revalidable plus tard)
  profile.stamp = { rank: r, ts: Date.now(), stale: false, by: profile.id };
  await dbSet("profile", profile);
  await addXP(profile.id, 5, "fiche tamponnée au grade actuel");
  logMsg("", `🏷️ Fiche tamponnée au grade « ${RANKS[r]} » (auto-tampon, en attendant un Tampographe élu) : +5 points de dévotion.`);
  renderStampHint();
  renderRanks();
  announce();
};

function renderAvatar() {
  const el = document.getElementById("avatarPreview");
  const src = profile.avatar || (peers.get(profile.id) && peers.get(profile.id).profile.avatar);
  if (profile.avatar) { el.src = profile.avatar; el.style.display = "block"; }
  else el.style.display = "none";
  const rk = document.getElementById("avatarRank");
  if (rk) { const r = rankOf(profile.id); rk.className = "rank r" + r; rk.textContent = RANKS[r]; rk.style.display = "inline-block"; rk.title = "Grade actuel : " + RANKS[r]; }
  // avatar aussi dans la barre du haut
  let top = document.getElementById("avatarTop");
  if (profile.avatar) {
    if (!top) { top = document.createElement("img"); top.id = "avatarTop"; top.style.cssText = "width:26px;height:26px;border-radius:50%;object-fit:cover"; document.querySelector(".moi").prepend(top); }
    top.src = profile.avatar;
  }
}
// album
document.getElementById("btnAddAlbum").onclick = () => document.getElementById("albumFile").click();
document.getElementById("albumFile").onchange = async (e) => {
  for (const f of e.target.files) {
    if (album.length >= ALBUM_MAX) { logMsg("", `🖼️ Album plein (${ALBUM_MAX} photos max pour l'instant — illimité avec le serveur).`); break; }
    const bloque = peutPublier("photo");
    if (bloque) { logMsg("", bloque); break; }
    let dataUrl = null, mediaUrl = null;
    const maxMB = maxMediaMBAuto();
    if (f.size > maxMB * 1024 * 1024 && profile.apiUrl) {
      try {
        const fd = new FormData();
        fd.append("file", f); fd.append("handle", profile.id); fd.append("kind", "photo"); fd.append("title", f.name);
        const r = await fetch(profile.apiUrl.replace(/\/$/, "") + "/api/media/", { method: "POST", body: fd });
        if (r.ok) { const j = await r.json(); mediaUrl = profile.apiUrl.replace(/\/$/, "") + j.url; }
      } catch (err) {}
    }
    if (!mediaUrl) dataUrl = await resizeImage(f, 1200, 0.82);
    album.push({ id: crypto.randomUUID(), dataUrl, mediaUrl, title: f.name, ts: Date.now() });
    await consommerQuota("photos"); await consommerQuota("posts");
  }
  await saveAlbum();
  renderAlbum();
  renderDroits();
  e.target.value = "";
};
async function supprimerPhoto(id) {
  album = album.filter((p) => p.id !== id);
  await saveAlbum();
  renderAlbum();
}
async function publierPhoto(id) {
  const p = album.find((x) => x.id === id);
  if (!p) return;
  const posts = (await dbGet("posts")) || [];
  const post = { id: crypto.randomUUID(), author: profile.id, authorPseudo: profile.pseudo, title: p.title, type: "photo", desc: "Depuis mon album 🖼️", dataUrl: p.dataUrl || null, mediaUrl: p.mediaUrl || null, ts: Date.now() };
  posts.push(post);
  await savePosts(posts);
  renderPosts(posts);
  broadcast({ t: "post", post });
  logMsg("", "📸 Photo publiée dans le fil !");
  notif("postsCard");
}
function renderAlbum() {
  const grid = document.getElementById("albumGrid");
  if (!grid) return;
  document.getElementById("albumCount").textContent = String(album.length);
  grid.innerHTML = "";
  for (const p of [...album].reverse()) {
    const cell = document.createElement("div");
    cell.className = "ph";
    const src = p.dataUrl || p.mediaUrl;
    cell.innerHTML = `<img src="${src}" alt="${esc(p.title)}"><div class="ph-actions"></div>`;
    const act = cell.querySelector(".ph-actions");
    const bPub = document.createElement("button"); bPub.textContent = "📣"; bPub.title = "Publier dans le fil";
    bPub.onclick = () => publierPhoto(p.id);
    const bDel = document.createElement("button"); bDel.textContent = "✖"; bDel.className = "danger"; bDel.title = "Supprimer";
    bDel.onclick = () => supprimerPhoto(p.id);
    act.appendChild(bPub); act.appendChild(bDel);
    grid.appendChild(cell);
  }
}
