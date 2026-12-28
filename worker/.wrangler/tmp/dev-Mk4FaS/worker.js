var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
__name(json, "json");
var esc = /* @__PURE__ */ __name((s) => String(s ?? "").replace(/[%_]/g, (c) => "\\" + c), "esc");
var worker_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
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
      if (path === "/api/lobbies/" && request.method === "GET") {
        const domaines = (await env.DB.prepare("SELECT DISTINCT domaine FROM profiles").all()).results.map((r) => r.domaine);
        const counts = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM profiles) p, (SELECT COUNT(*) FROM media) m").first();
        return json({ domaines, profiles: counts.p, media: counts.m });
      }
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
        return json({ id, url: `/api/media/${id}/file`, sha256, size: file.size, kind: String(form.get("kind") || "autre"), title: String(form.get("title") || file.name || "").slice(0, 120), uploader_handle: String(form.get("handle") || "").slice(0, 16), created: (/* @__PURE__ */ new Date()).toISOString() }, 201);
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
      if (path === "/api/support/" && request.method === "POST") {
        const d = await request.json();
        const r = await env.DB.prepare(
          "INSERT INTO support (handle, email_hash, subject, message) VALUES (?,?,?,?)"
        ).bind(String(d.handle || "").slice(0, 16), d.email_hash || null, String(d.subject || "").slice(0, 120), String(d.message || "").slice(0, 4e3)).run();
        return json({ ok: true, id: r.meta.last_row_id }, 201);
      }
      if (path === "/api/feed/" && request.method === "POST") {
        const d = await request.json();
        const id = String(d.id || crypto.randomUUID());
        await env.DB.prepare(
          "INSERT OR REPLACE INTO posts (id, handle, title, type, desc, media_url, ts) VALUES (?,?,?,?,?,?,?)"
        ).bind(id, String(d.handle || "").slice(0, 16), String(d.title || "").slice(0, 120), String(d.type || "texte").slice(0, 20), String(d.desc || "").slice(0, 2e3), d.mediaUrl || null, Number(d.ts || 0)).run();
        return json({ id, handle: String(d.handle || "").slice(0, 16), title: String(d.title || "").slice(0, 120), type: String(d.type || "texte").slice(0, 20), desc: String(d.desc || "").slice(0, 2e3), media_url: d.mediaUrl || null, ts: Number(d.ts || 0) }, 201);
      }
      if (path === "/api/feed/" && request.method === "GET") {
        const posts = (await env.DB.prepare("SELECT * FROM posts ORDER BY ts DESC LIMIT 100").all()).results.map(rowToPost);
        const comments = (await env.DB.prepare("SELECT * FROM comments ORDER BY ts ASC LIMIT 500").all()).results.map((c) => ({ id: c.id, post: c.post, handle: c.handle, text: c.text, ts: c.ts }));
        return json({ posts, comments });
      }
      const cm = path.match(/^\/api\/feed\/([0-9a-f-]{36})\/comments\/$/);
      if (cm && request.method === "POST") {
        const d = await request.json();
        const r = await env.DB.prepare("INSERT INTO comments (post, handle, text, ts) VALUES (?,?,?,?)").bind(cm[1], String(d.handle || "").slice(0, 16), String(d.text || "").slice(0, 500), Number(d.ts || 0)).run();
        return json({ id: r.meta.last_row_id, post: cm[1], handle: String(d.handle || "").slice(0, 16), text: String(d.text || "").slice(0, 500), ts: Number(d.ts || 0) }, 201);
      }
      return json({ error: "not found", path }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  }
};
function rowToProfile(r) {
  let villages = [], liens = [], pubkey = {};
  try {
    villages = JSON.parse(r.villages || "[]");
  } catch (e) {
  }
  try {
    liens = JSON.parse(r.liens || "[]");
  } catch (e) {
  }
  try {
    pubkey = JSON.parse(r.pubkey || "{}");
  } catch (e) {
  }
  return { handle: r.handle, email_hash: r.email_hash, pseudo: r.pseudo, domaine: r.domaine, villages, bio: r.bio, liens, statut_pro: r.statut_pro, pubkey, last_seen: r.last_seen };
}
__name(rowToProfile, "rowToProfile");
function rowToMedia(r) {
  return { id: r.id, url: `/api/media/${r.id}/file`, sha256: r.sha256, size: r.size, kind: r.kind, title: r.title, uploader_handle: r.uploader_handle, created: r.created };
}
__name(rowToMedia, "rowToMedia");
function rowToPost(p) {
  return { id: p.id, handle: p.handle, title: p.title, type: p.type, desc: p.desc, media_url: p.media_url, ts: p.ts };
}
__name(rowToPost, "rowToPost");

// ../../../AppData/Local/npm-cache/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../../AppData/Local/npm-cache/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-LJ0N1H/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = worker_default;

// ../../../AppData/Local/npm-cache/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-LJ0N1H/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=worker.js.map
