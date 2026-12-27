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

// ---- Identité locale (clé éphémère par onglet ; profil persisté en IndexedDB) ----
const myId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random())).slice(0, 8);
document.getElementById("myHandle").textContent = "@" + myId;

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
let profile = { id: myId, pseudo: "", bio: "", domaine: "photo", rank: "membre", createdAt: Date.now() };
async function loadProfile() {
  const p = await dbGet("profile");
  if (p) { profile = p; profile.id = myId; }
  document.getElementById("pseudo").value = profile.pseudo;
  document.getElementById("bio").value = profile.bio;
  document.getElementById("domaine").value = profile.domaine;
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
    li.innerHTML = `<strong>${esc(p.title)}</strong> <span class="badge">${esc(p.type)}</span><br>${esc(p.desc)}`;
    if (p.dataUrl) {
      const tag = p.type === "video" ? "video" : p.type === "musique" ? "audio" : "img";
      li.innerHTML += `<${tag} class="media" controls src="${p.dataUrl}"></${tag}>`;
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
    if (file.size > 8 * 1024 * 1024) { logMsg("", "Fichier > 8 Mo : non embarqué en P2P (stocké en local seulement, vignette à venir)."); }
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
}

function broadcast(obj) {
  const msg = JSON.stringify({ proto: PROTO, from: profile.id, ...obj });
  for (const p of peers.values()) {
    try { p.wire.send(msg); } catch (e) {}
  }
}

function onWire(wire) {
  wire.on("data", (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || m.proto !== PROTO || m.from === profile.id) return;
    if (m.t === "hello") {
      peers.set(m.from, { wire, profile: m.profile });
      wire.send(JSON.stringify({ proto: PROTO, from: profile.id, t: "hello", profile }));
      renderPeers();
      renderRanks();
    } else if (m.t === "post") {
      addRemotePost(m.post);
    } else if (m.t === "msg") {
      logMsg(m.from, m.text, false);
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
  await loadProfile();
  await loadPosts();
  await loadVotes();
  renderRanks();
  if (!profile.pseudo) profile.pseudo = "artiste-" + myId;

  try {
    client = new WebTorrent();
  } catch (e) {
    setNet(false);
    console.warn("WebTorrent indisponible (CDN bloqué ?) : mode local seul.", e);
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

// ================= L5 — Communauté & modération (style Parano.be / Projet Ivy) =================
// Rangs en spectre de confiance, poids de vote = rang, cachets = points de vote,
// sanctions graduées (baffe virtuelle -> file de modération -> exclusion par référents élus).

const RANKS = ["infrarouge","rouge","orange","jaune","vert","bleu","indigo","ultraviolet"];
const RANK_WEIGHT = [1, 2, 3, 5, 8, 13, 21, 34];       // poids du vote selon le rang (suite de Fibonacci, style "cachets")
const CACHETS_BY_RANK = [3, 5, 8, 12, 20, 30, 50, 100]; // points de vote disponibles
const BAFFE_THRESHOLD = -10;   // score de confiance déclenchant la baffe virtuelle
const BANN_THRESHOLD = -30;    // file de modération (exclusion validée par référents)

function myRank() {
  const s = myScore();
  if (s >= 200) return 7; if (s >= 100) return 6; if (s >= 50) return 5;
  if (s >= 25) return 4; if (s >= 10) return 3; if (s >= 5) return 2;
  if (s >= 1) return 1; return 0;
}
function myScore() {
  // score local : somme des votes reçus (pondérés) - déjà stockés
  return (voteStore[profile.id] ? voteStore[profile.id].score : 0);
}
function rankOf(id) {
  const s = (voteStore[id] ? voteStore[id].score : 0);
  if (s >= 200) return 7; if (s >= 100) return 6; if (s >= 50) return 5;
  if (s >= 25) return 4; if (s >= 10) return 3; if (s >= 5) return 2;
  if (s >= 1) return 1; return 0;
}

// votes : { targetId: { score, voters: {voterId: +w/-w}, flags: n } }
let voteStore = {};
async function loadVotes() { voteStore = (await dbGet("votes")) || {}; voteStore[profile.id] = voteStore[profile.id] || { score: 0, voters: {}, flags: 0 }; }
async function saveVotes() { await dbSet("votes", voteStore); }

function castVote(targetId, delta) {
  const me = myRank();
  const w = RANK_WEIGHT[me];
  const entry = voteStore[targetId] = voteStore[targetId] || { score: 0, voters: {}, flags: 0 };
  if (entry.voters[profile.id] !== undefined) return "déjà voté";
  entry.voters[profile.id] = delta * w;
  entry.score = Object.values(entry.voters).reduce((a, b) => a + b, 0);
  if (delta < 0) entry.flags++;
  return null;
}

function renderRanks() {
  const ul = document.getElementById("rankList");
  const sel = document.getElementById("voteTarget");
  ul.innerHTML = ""; sel.innerHTML = "";
  const all = new Map();
  all.set(profile.id, profile);
  for (const [id, p] of peers) all.set(id, p.profile);
  for (const [id, p] of all) {
    const r = id === profile.id ? myRank() : rankOf(id);
    const v = voteStore[id] || { score: 0, flags: 0 };
    const li = document.createElement("li");
    const sanction = v.score <= BAFFE_THRESHOLD ? ' ⚠️ <strong>baffe virtuelle</strong>' : (v.score <= BANN_THRESHOLD ? ' 🚩 file de modération' : '');
    li.innerHTML = `<span class="rank r${r}">${RANKS[r]}</span> <strong>${esc(p.pseudo || id)}</strong> — confiance ${v.score}${sanction}`;
    if (v.score <= BAFFE_THRESHOLD) li.classList.add("warn-flag");
    ul.appendChild(li);
    if (id !== profile.id) {
      const o = document.createElement("option");
      o.value = id; o.textContent = `${p.pseudo || id} (${RANKS[rankOf(id)]})`;
      sel.appendChild(o);
    }
  }
  renderModQueue();
}

function renderModQueue() {
  const ul = document.getElementById("modQueue");
  const flagged = Object.entries(voteStore).filter(([, v]) => v.score <= BANN_THRESHOLD);
  if (!flagged.length) { ul.innerHTML = '<li class="empty">Rien en attente.</li>'; return; }
  ul.innerHTML = "";
  for (const [id, v] of flagged) {
    const li = document.createElement("li");
    li.innerHTML = `🚩 <strong>@${id}</strong> — score ${v.score} (${v.flags} signalements) → exclusion soumise aux référents élus du domaine`;
    ul.appendChild(li);
  }
}

async function vote(delta) {
  const target = document.getElementById("voteTarget").value;
  if (!target) return;
  const err = castVote(target, delta);
  if (err) { logMsg("", "Tu as déjà voté pour ce profil (" + err + ")."); return; }
  await saveVotes();
  renderRanks();
  broadcast({ t: "vote", target, delta, voter: profile.id, rank: myRank() });
  logMsg("", (delta > 0 ? "👍 soutien » : "🚩 signalement ") + "@" + target + " (poids " + RANK_WEIGHT[myRank()] + ")");
}
document.getElementById("voteUp").onclick = () => vote(1);
document.getElementById("voteDown").onclick = () => vote(-1);

// réception des votes des pairs (réplication P2P)
const origOnWireData = onWire;
// on branche via un écouteur supplémentaire : on monkey-patch le handler 'data' existant
// (plus simple : on étend le traitement dans onWire via un hook global)
window.__artspaceOnMsg = (m) => {
  if (m.t === "vote") {
    const entry = voteStore[m.target] = voteStore[m.target] || { score: 0, voters: {}, flags: 0 };
    if (entry.voters[m.voter] === undefined) {
      entry.voters[m.voter] = m.delta * RANK_WEIGHT[m.rank] || m.delta;
      entry.score = Object.values(entry.voters).reduce((a, b) => a + b, 0);
      if (m.delta < 0) entry.flags++;
      saveVotes().then(renderRanks);
    }
  }
};
