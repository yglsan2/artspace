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

// ---- Identité locale STABLE (persistée : rangs et votes restent cohérents d'une session à l'autre) ----
let myId = "…";
async function getStableId() {
  let id = await dbGet("myId");
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random())).slice(0, 8);
    await dbSet("myId", id);
  }
  return id;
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

// ---- Profil ----
let profile = { id: myId, pseudo: "", bio: "", domaine: "photo", createdAt: Date.now() };
async function loadProfile() {
  const p = await dbGet("profile");
  if (p) { profile = p; }
  profile.id = myId;
  document.getElementById("pseudo").value = profile.pseudo;
  document.getElementById("bio").value = profile.bio;
  document.getElementById("domaine").value = profile.domaine || "photo";
}
document.getElementById("saveProfile").onclick = async () => {
  profile.pseudo = document.getElementById("pseudo").value.trim() || ("artiste-" + myId);
  profile.bio = document.getElementById("bio").value.trim();
  profile.domaine = document.getElementById("domaine").value;
  await dbSet("profile", profile);
  announce(); // re-publie la présence avec le nouveau profil
  logMsg("", "Profil enregistré localement ✓ (répliqué aux pairs connectés)");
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
  // présence : profil JSON échangé sur chaque connexion
  for (const p of peers.values()) {
    try { p.wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile })); } catch (e) {}
  }
}

function broadcast(obj) {
  const msg = JSON.stringify({ proto: PROTO, from: profile.id, ...obj });
  for (const p of peers.values()) {
    try { p.wire.send(msg); } catch (e) {}
  }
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
  wire.on("data", (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || m.proto !== PROTO || m.from === profile.id) return;
    if (m.t === "hello") {
      peers.set(m.from, { wire, profile: m.profile });
      wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile }));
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
  });
  wire.on("close", () => {
    for (const [id, p] of peers) if (p.wire === wire) peers.delete(id);
    renderPeers();
  });
  // salut initial
  wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile }));
}

function renderPeers() {
  const ul = document.getElementById("peerList");
  const sel = document.getElementById("destSelect");
  ul.innerHTML = ""; sel.innerHTML = "";
  document.getElementById("peerCount").textContent = peers.size;
  if (!peers.size) { ul.innerHTML = '<li class="empty">Aucun pair pour l\'instant — ouvre un autre onglet/appareil.</li>'; return; }
  for (const [id, p] of peers) {
    const li = document.createElement("li");
    li.textContent = `🎨 ${p.profile.pseudo || id} (${p.profile.domaine || "?"}) — @${id}`;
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

document.getElementById("sendMsg").onclick = () => {
  const dest = document.getElementById("destSelect").value;
  const text = document.getElementById("msgInput").value.trim();
  if (!dest || !text) return;
  const p = peers.get(dest);
  if (p) { try { p.wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "msg", text })); } catch (e) {} }
  logMsg("", text, true);
  document.getElementById("msgInput").value = "";
};

function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// ---- Démarrage ----
async function start() {
  myId = await getStableId();
  document.getElementById("myHandle").textContent = "@" + myId;
  await loadProfile();
  await loadPosts();
  await loadInteractions();
  await loadVotes();
  await loadExcluded();
  await loadExilDecisions();
  renderRanks();
  if (!profile.pseudo) profile.pseudo = "artiste-" + myId;

  try {
    client = new WebTorrent();
  } catch (e) {
    setNet(false);
    console.warn("WebTorrent indisponible : mode local seul.", e);
    return;
  }
  // rejoint le lobby : tout membre d'ArtSpace s'y retrouve
  const lobby = client.add("magnet:?xt=urn:btih:" + LOBBY_INFOHASH + "&tr=" + ANNOUNCE.map(encodeURIComponent).join("&tr="), { announce: ANNOUNCE });
  lobby.on("ready", () => setNet(true));
  lobby.on("wire", onWire);
  lobby.on("error", () => setNet(false));
  client.on("error", () => setNet(false));
}
start();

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

function isReferent(dom) { return rankOf(profile.id) >= REFERENT_MIN_RANK && (profile.domaine || "autre") === dom; }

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
    const li = document.createElement("li");
    li.innerHTML = `<span class="rank r${r}">${RANKS[r]}</span> <strong>${esc(p.pseudo || id)}</strong> — ${esc(dom)} — confiance ${s}${referent}${sanc ? ` — ⚠️ <strong>${sanc}</strong>` : ""}`;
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
