/* Lao in the Americas: connects the page to Supabase.
   It offers the same small interface the page used inside Claude
   (window.claude.use("db" | "user" | "assets")), backed by the
   archive_docs table, Supabase Auth (email sign-in links) and the
   archive-media storage bucket. */
(function () {
  var SB_URL = "https://trkzwlltoygmrxdstijx.supabase.co";
  var SB_KEY = "sb_publishable_XGh0KGSuiPDvLN10kOan4w_lXQZ5qBh";
  var TABLE = "archive_docs";
  var BUCKET = "archive-media";

  var sb = window.supabase.createClient(SB_URL, SB_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" }
  });
  window.__sb = sb;

  /* ---------- session ---------- */
  var startUid = null;
  var sessionReady = sb.auth.getSession().then(function (r) {
    var s = r && r.data && r.data.session;
    startUid = s ? s.user.id : null;
    cleanUrl();
    return s || null;
  }).catch(function () { return null; });

  function cleanUrl() {
    try {
      var u = new URL(location.href);
      if (u.searchParams.has("code") || u.searchParams.has("error_description")) {
        u.searchParams.delete("code"); u.searchParams.delete("error"); u.searchParams.delete("error_code"); u.searchParams.delete("error_description");
        var back = ""; try { back = localStorage.getItem("lia-return") || ""; localStorage.removeItem("lia-return"); } catch (_) {}
        history.replaceState(null, "", u.pathname + (u.search || "") + (back || u.hash));
      }
    } catch (_) {}
  }

  var current = null;
  sb.auth.onAuthStateChange(function (ev, s) {
    current = s || null;
    sessionReady.then(function () {
      var uid = s ? s.user.id : null;
      if (uid === startUid) return;
      if (ev === "SIGNED_OUT") { location.reload(); return; }
      if (ev === "SIGNED_IN") {
        startUid = uid; paintAuth();
        if (dlg && dlg.open) dlg.close();
        if (typeof window.__reauth === "function") window.__reauth(); else location.reload();
      }
    });
  });
  function liveSession() { return sb.auth.getSession().then(function (r) { return (r && r.data && r.data.session) || null; }).catch(function () { return null; }); }

  /* ---------- helpers ---------- */
  function parentOf(p) { return p.split("/").slice(0, -1).join("/"); }
  function idOf(p) { return p.split("/").pop(); }
  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
  function rid(n) { var a = new Uint8Array(n || 10), s = ""; crypto.getRandomValues(a); for (var i = 0; i < a.length; i++) s += ("0" + a[i].toString(16)).slice(-2); return s; }
  function norm(e) {
    if (!e) return { code: "unknown", message: "Something went wrong." };
    var m = e.message || String(e), c = e.code || "";
    if (c === "42501" || /row-level security|permission denied/i.test(m)) return { code: "permission_denied", message: m };
    if (/not_found/.test(m)) return { code: "not-found", message: "That record no longer exists." };
    return { code: c || "error", message: m };
  }
  function docSnap(path, row) {
    return { id: idOf(path), exists: !!row, data: function () { return row ? clone(row.data) : undefined; } };
  }
  function querySnap(rows) {
    return {
      docs: rows.map(function (r) { return { id: r.id, data: function () { return clone(r.data); } }; }),
      size: rows.length, empty: !rows.length, metadata: { fromCache: false }
    };
  }

  /* one realtime channel for the whole page; listeners filter by path */
  var listeners = new Set(), chan = null;
  function watch(fn) {
    listeners.add(fn);
    if (!chan) {
      chan = sb.channel("archive-docs")
        .on("postgres_changes", { event: "*", schema: "public", table: TABLE }, function (p) {
          var path = (p["new"] && p["new"].path) || (p.old && p.old.path) || "";
          listeners.forEach(function (l) { try { l(path); } catch (_) {} });
        })
        .subscribe();
    }
    return function () { listeners["delete"](fn); };
  }
  function debounce(fn, ms) { var t; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }

  async function fetchCollection(path) {
    var rows = [], from = 0;
    for (;;) {
      var r = await sb.from(TABLE).select("id,data").eq("parent", path).order("path").range(from, from + 999);
      if (r.error) throw norm(r.error);
      rows = rows.concat(r.data || []);
      if (!r.data || r.data.length < 1000) break;
      from += 1000;
    }
    return rows;
  }
  async function fetchDoc(path) {
    var r = await sb.from(TABLE).select("id,data").eq("path", path).maybeSingle();
    if (r.error) throw norm(r.error);
    return r.data || null;
  }

  function query(path, orderField) {
    function sorted(rows) {
      if (!orderField) return rows;
      return rows.slice().sort(function (a, b) {
        var x = a.data && a.data[orderField], y = b.data && b.data[orderField];
        return x === y ? 0 : (x == null ? -1 : y == null ? 1 : (x < y ? -1 : 1));
      });
    }
    return {
      orderBy: function (f) { return query(path, f); },
      get: async function () { return querySnap(sorted(await fetchCollection(path))); },
      onSnapshot: function (cb, err) {
        var alive = true;
        var run = function () {
          fetchCollection(path).then(function (rows) { if (alive) cb(querySnap(sorted(rows))); })
            .catch(function (e) { if (alive && err) err(norm(e)); });
        };
        var later = debounce(run, 300);
        run();
        var off = watch(function (p) { if (parentOf(p) === path) later(); });
        return function () { alive = false; off(); };
      },
      add: async function (data) {
        var id = rid(10);
        await docRef(path + "/" + id).set(data);
        return { id: id };
      }
    };
  }

  function docRef(path) {
    return {
      id: idOf(path),
      get: async function () { return docSnap(path, await fetchDoc(path)); },
      set: async function (data) {
        var r = await sb.from(TABLE).upsert({ path: path, parent: parentOf(path), id: idOf(path), data: clone(data) || {} }, { onConflict: "path" });
        if (r.error) throw norm(r.error);
      },
      update: async function (patch) {
        var r = await sb.rpc("archive_doc_merge", { p: path, patch: clone(patch) || {} });
        if (r.error) throw norm(r.error);
      },
      "delete": async function () {
        var r = await sb.from(TABLE)["delete"]().eq("path", path);
        if (r.error) throw norm(r.error);
      },
      onSnapshot: function (cb, err) {
        var alive = true;
        var run = function () {
          fetchDoc(path).then(function (row) { if (alive) cb(docSnap(path, row)); })
            .catch(function (e) { if (alive && err) err(norm(e)); });
        };
        var later = debounce(run, 300);
        run();
        var off = watch(function (p) { if (p === path) later(); });
        return function () { alive = false; off(); };
      }
    };
  }

  var db = { collection: function (p) { return query(p); }, doc: function (p) { return docRef(p); } };

  /* ---------- files ---------- */
  var assets = {
    upload: async function (file) {
      var s = await liveSession();
      if (!s) { openSignIn(); throw { code: "permission_denied", message: "Sign in to upload a photo or recording." }; }
      var id = rid(16);
      var r = await sb.storage.from(BUCKET).upload("blob/" + id, file, { contentType: file.type || "application/octet-stream", upsert: false });
      if (r.error) {
        var m = r.error.message || "";
        throw { code: /mime|type/i.test(m) ? "unsupported_type" : "error", message: m || "The file couldn't be uploaded." };
      }
      return { id: id };
    }
  };

  /* ---------- user ---------- */
  function userP() {
    return sessionReady.then(liveSession).then(function (s) {
      if (!s) return null;
      return {
        id: async function () { return s.user.id; },
        email: s.user.email,
        canEdit: async function () {
          var r = await sb.rpc("archive_is_editor");
          return !r.error && r.data === true;
        }
      };
    });
  }

  window.claude = {
    use: function (name) {
      if (name === "db") return Promise.resolve(db);
      if (name === "assets") return Promise.resolve(assets);
      if (name === "user") return userP();
      return Promise.resolve(null);
    }
  };

  /* ---------- sign-in box ---------- */
  var dlg = null;
  function buildDialog() {
    if (dlg) return dlg;
    dlg = document.createElement("dialog");
    dlg.id = "signinDlg";
    dlg.setAttribute("aria-labelledby", "siH");
    dlg.innerHTML =
      '<form method="dialog" id="siForm" style="display:grid;gap:12px;min-width:min(420px,80vw)">' +
      '<h2 id="siH" style="margin:0;color:var(--indigo)">Sign in</h2>' +
      '<p style="margin:0;color:var(--mute)">Enter your email and we\'ll send you a sign-in link. No password needed. Only the archive\'s editors can see your email.</p>' +
      '<label>Email<input type="email" id="siEmail" required autocomplete="email" placeholder="you@example.com"></label>' +
      '<p class="err" id="siErr" role="alert"></p>' +
      '<div class="bar"><button class="btn primary" type="submit" id="siGo">Send me a link</button><button class="btn" type="button" id="siClose">Cancel</button></div>' +
      '</form>';
    dlg.style.cssText = "border:0;border-radius:16px;padding:24px;box-shadow:0 20px 60px rgba(14,58,113,.25);max-width:92vw";
    document.body.appendChild(dlg);
    dlg.querySelector("#siClose").onclick = function () { dlg.close(); };
    dlg.querySelector("#siForm").onsubmit = async function (e) {
      e.preventDefault();
      var email = dlg.querySelector("#siEmail").value.trim(), err = dlg.querySelector("#siErr"), go = dlg.querySelector("#siGo");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { err.textContent = "Enter a valid email address."; return; }
      go.disabled = true; go.textContent = "Sending…"; err.textContent = "";
      try { localStorage.setItem("lia-return", location.hash || ""); } catch (_) {}
      var r = await sb.auth.signInWithOtp({ email: email, options: { emailRedirectTo: location.origin + "/" } });
      go.disabled = false; go.textContent = "Send me a link";
      if (r.error) { err.textContent = r.error.message || "Couldn't send the link. Try again in a minute."; return; }
      dlg.querySelector("#siForm").innerHTML =
        '<h2 style="margin:0;color:var(--indigo)">Check your email</h2>' +
        '<p style="margin:0">We sent a sign-in link to <b></b>. Open it on this device to finish signing in. It may take a minute, and it can land in your spam folder.</p>' +
        '<div class="bar"><button class="btn primary" type="button" id="siDone">OK</button></div>';
      dlg.querySelector("b").textContent = email;
      dlg.querySelector("#siDone").onclick = function () { dlg.close(); };
    };
    return dlg;
  }
  function openSignIn() {
    var d = buildDialog();
    if (!d.open) { try { d.showModal(); } catch (_) { d.setAttribute("open", ""); } }
    var i = d.querySelector("#siEmail"); if (i) i.focus();
  }
  window.__signin = openSignIn;

  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-signin]");
    if (!b) return;
    e.preventDefault();
    liveSession().then(function (s) {
      if (s && b.id === "authBtn") { sb.auth.signOut(); }
      else if (!s) openSignIn();
    });
  });

  function paintAuth() {
    sessionReady.then(liveSession).then(function (s) {
      var b = document.getElementById("authBtn");
      if (!b) return;
      b.textContent = s ? "Sign out" : "Sign in";
      b.title = s ? "Signed in as " + s.user.email : "Sign in to share stories and follow your submissions";
      b.hidden = false;
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", paintAuth); else paintAuth();
})();
