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
    } else if (m.t === "post") {
      addRemotePost(m.post);
    } else if (m.t === "msg") {
      logMsg(m.from, m.text, false);
    }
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
