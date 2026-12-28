// ArtSpace API — Cloudflare Worker (D1 + R2)
// Persistant, gratuit, jamais endormi, egress nul. Même contrat que l'API Django.
// Déploiement : npx wrangler d1 create artspace-db  →  copier l'id dans wrangler.toml
//               npx wrangler d1 execute artspace-db --file=schema.sql
//               npx wrangler deploy

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const esc = (s) => String(s ?? "").replace(/[%_]/g, (c) => "\\" + c);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      // ---------- PROFILS ----------
      if (path === "/api/profiles/" && request.method === "POST") {
        const d = await request.json();
        const handle = String(d.handle || "").slice(0, 16);
        if (!handle) return json({ error: "handle requis" }, 400);
        await env.DB.prepare(
          `INSERT INTO profiles (handle, email_hash, pseudo, domaine, villages, bio, liens, statut_pro, pubkey, last_seen)
           VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))
           ON CONFLICT(handle) DO UPDATE SET email_hash=excluded.email_hash, pseudo=excluded.pseudo,
             domaine=excluded.domaine, villages=excluded.villages, bio=excluded.bio, liens=excluded.liens,
             statut_pro=excluded.statut_pro, pubkey=excluded.pubkey, last_seen=datetime('now')`
        ).bind(
          handle,
          d.email_hash || null,
          String(d.pseudo || "").slice(0, 40),
          String(d.domaine || "autre").slice(0, 20),
          JSON.stringify(d.villages || []),
          String(d.bio || "").slice(0, 200),
          JSON.stringify(d.liens || []),
          String(d.statut_pro || "").slice(0, 30),
          JSON.stringify(d.pubkey || {})
        ).run();
        const row = await env.DB.prepare("SELECT * FROM profiles WHERE handle=?").bind(handle).first();
        return json(rowToProfile(row), 201);
      }

      // ---------- RECHERCHE ----------
      if (path === "/api/search/" && request.method === "GET") {
        const q = esc(url.searchParams.get("q") || "").trim();
        if (!q) return json({ profiles: [], media: [] });
        const like = `%${q}%`;
        const profiles = (await env.DB.prepare(
          "SELECT * FROM profiles WHERE pseudo LIKE ? ESCAPE '\\' OR bio LIKE ? ESCAPE '\\' OR domaine LIKE ? ESCAPE '\\' LIMIT 20"
        ).bind(like, like, like).all()).results.map(rowToProfile);
        const media = (await env.DB.prepare(
          "SELECT * FROM media WHERE title LIKE ? ESCAPE '\\' ORDER BY created DESC LIMIT 20"
        ).bind(like).all()).results.map(rowToMedia);
        return json({ profiles, media });
      }

      // ---------- LOBBIES ----------
      if (path === "/api/lobbies/" && request.method === "GET") {
        const domaines = (await env.DB.prepare("SELECT DISTINCT domaine FROM profiles").all()).results.map((r) => r.domaine);
        const counts = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM profiles) p, (SELECT COUNT(*) FROM media) m").first();
        return json({ domaines, profiles: counts.p, media: counts.m });
      }

      // ---------- MÉDIAS (R2) ----------
      if (path === "/api/media/" && request.method === "POST") {
        const form = await request.formData();
        const file = form.get("file");
        if (!file) return json({ error: "fichier manquant" }, 400);
        const buf = await file.arrayBuffer();
        const hashBuf = await crypto.subtle.digest("SHA-256", buf);
        const sha256 = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
        const id = crypto.randomUUID();
        await env.MEDIA.put(id, buf, { httpMetadata: { contentType: file.type || "application/octet-stream" } });
        await env.DB.prepare(
          "INSERT INTO media (id, sha256, size, kind, title, uploader_handle) VALUES (?,?,?,?,?,?)"
        ).bind(id, sha256, file.size, String(form.get("kind") || "autre").slice(0, 20), String(form.get("title") || file.name || "").slice(0, 120), String(form.get("handle") || "").slice(0, 16)).run();
        return json({ id, url: `/api/media/${id}/file`, sha256, size: file.size, kind: String(form.get("kind") || "autre"), title: String(form.get("title") || file.name || "").slice(0, 120), uploader_handle: String(form.get("handle") || "").slice(0, 16), created: new Date().toISOString() }, 201);
      }
      if (path === "/api/media/list/" && request.method === "GET") {
        const rows = (await env.DB.prepare("SELECT * FROM media ORDER BY created DESC LIMIT 50").all()).results.map(rowToMedia);
        return json(rows);
      }
      const mediaFile = path.match(/^\/api\/media\/([0-9a-f-]{36})\/file$/);
      if (mediaFile && request.method === "GET") {
        const obj = await env.MEDIA.get(mediaFile[1]);
        if (!obj) return json({ error: "introuvable" }, 404);
        const headers = { ...CORS, "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" };
        return new Response(obj.body, { headers });
      }

      // ---------- SUPPORT ----------
      if (path === "/api/support/" && request.method === "POST") {
        const d = await request.json();
        const r = await env.DB.prepare(
          "INSERT INTO support (handle, email_hash, subject, message) VALUES (?,?,?,?)"
        ).bind(String(d.handle || "").slice(0, 16), d.email_hash || null, String(d.subject || "").slice(0, 120), String(d.message || "").slice(0, 4000)).run();
        return json({ ok: true, id: r.meta.last_row_id }, 201);
      }

      // ---------- FIL PERSISTANT ----------
      if (path === "/api/feed/" && request.method === "POST") {
        const d = await request.json();
        const id = String(d.id || crypto.randomUUID());
        await env.DB.prepare(
          "INSERT OR REPLACE INTO posts (id, handle, title, type, desc, media_url, ts) VALUES (?,?,?,?,?,?,?)"
        ).bind(id, String(d.handle || "").slice(0, 16), String(d.title || "").slice(0, 120), String(d.type || "texte").slice(0, 20), String(d.desc || "").slice(0, 2000), d.mediaUrl || null, Number(d.ts || 0)).run();
        return json({ id, handle: String(d.handle || "").slice(0, 16), title: String(d.title || "").slice(0, 120), type: String(d.type || "texte").slice(0, 20), desc: String(d.desc || "").slice(0, 2000), media_url: d.mediaUrl || null, ts: Number(d.ts || 0) }, 201);
      }
      if (path === "/api/feed/" && request.method === "GET") {
        const posts = (await env.DB.prepare("SELECT * FROM posts ORDER BY ts DESC LIMIT 100").all()).results.map(rowToPost);
        const comments = (await env.DB.prepare("SELECT * FROM comments ORDER BY ts ASC LIMIT 500").all()).results.map((c) => ({ id: c.id, post: c.post, handle: c.handle, text: c.text, ts: c.ts }));
        return json({ posts, comments });
      }
      const cm = path.match(/^\/api\/feed\/([0-9a-f-]{36})\/comments\/$/);
      if (cm && request.method === "POST") {
        const d = await request.json();
        const r = await env.DB.prepare("INSERT INTO comments (post, handle, text, ts) VALUES (?,?,?,?)")
          .bind(cm[1], String(d.handle || "").slice(0, 16), String(d.text || "").slice(0, 500), Number(d.ts || 0)).run();
        return json({ id: r.meta.last_row_id, post: cm[1], handle: String(d.handle || "").slice(0, 16), text: String(d.text || "").slice(0, 500), ts: Number(d.ts || 0) }, 201);
      }

      return json({ error: "not found", path }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};

function rowToProfile(r) {
  let villages = [], liens = [], pubkey = {};
  try { villages = JSON.parse(r.villages || "[]"); } catch (e) {}
  try { liens = JSON.parse(r.liens || "[]"); } catch (e) {}
  try { pubkey = JSON.parse(r.pubkey || "{}"); } catch (e) {}
  return { handle: r.handle, email_hash: r.email_hash, pseudo: r.pseudo, domaine: r.domaine, villages, bio: r.bio, liens, statut_pro: r.statut_pro, pubkey, last_seen: r.last_seen };
}
function rowToMedia(r) {
  return { id: r.id, url: `/api/media/${r.id}/file`, sha256: r.sha256, size: r.size, kind: r.kind, title: r.title, uploader_handle: r.uploader_handle, created: r.created };
}
function rowToPost(p) {
  return { id: p.id, handle: p.handle, title: p.title, type: p.type, desc: p.desc, media_url: p.media_url, ts: p.ts };
}
