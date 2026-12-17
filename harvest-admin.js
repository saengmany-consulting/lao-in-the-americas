/* Lao in the Americas: Harvesting Center (editors only).
   Mounted by renderAdmin() into #hvRoot when the "Harvesting Center" admin tab is open.
   Reads private harvest_* tables through Supabase row-level security (editors only)
   and calls the "harvest" Edge Function for anything that touches a source or the
   public site. No API keys live in this file. */
(function () {
  "use strict";
  var sb = function () { return window.__sb; };
  var E = function (v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var safeUrl = function (u) { return /^https?:\/\//i.test(u || "") ? u : ""; };
  var when = function (t) { if (!t) return ""; var d = new Date(t); return isNaN(d) ? "" : d.toLocaleString(); };

  var STATUS = [
    ["newly_harvested", "Newly harvested"], ["needs_review", "Needs review"], ["approved", "Approved"],
    ["published", "Published"], ["excluded", "Excluded"], ["potential_duplicate", "Potential duplicate"],
    ["source_unavailable", "Source unavailable"], ["withdrawn", "Withdrawn"]
  ];
  var SLABEL = {}; STATUS.forEach(function (s) { SLABEL[s[0]] = s[1]; });
  var STCLS = { newly_harvested: "pending", needs_review: "pending", approved: "approved", published: "resolved", excluded: "rejected", potential_duplicate: "pending", source_unavailable: "rejected", withdrawn: "rejected" };
  var SITE_TYPES = ["", "Archive", "News", "Film", "Audio", "Book", "Research", "Art", "Event"];
  var SITE_CATS = ["", "Achievement", "History", "Journey", "Family", "Community", "Faith", "Food", "Arts", "Justice", "Scholarship", "Today"];
  var SITE_REG = ["", "United States", "Canada", "South America", "Laos & Asia"];
  var PAGE = 50;
  var COLNAME = { arrival: "Arrival, 1975–1980", states: "Lao across the 50 states", minnesota: "Lao Minnesota", pimai: "Pi Mai: early Lao New Year", achievements: "Achievements", justice: "Justice and hate crimes", deportation: "Deported to Laos, 2000–today", arts: "Arts & events", radio: "Radio & podcasts", films: "Documentaries", authors: "Books by Lao authors", books: "Books & scholarship", southamerica: "Lao South America", canada: "Lao Canada", family: "Family journeys", restaurants: "Lao restaurants today", markets: "Lao markets & groceries", archives: "From the archives" };

  var H = {
    tab: "overview", ov: null, busy: false, msg: "", err: "",
    f: { status: "newly_harvested", relevance: "", dry: "", q: "", page: 0 },
    rows: [], total: 0, sel: {}, open: null, detail: null,
    dups: [], rights: [], running: null, root: null
  };

  async function call(action, body) {
    var r = await sb().functions.invoke("harvest", { body: Object.assign({ action: action }, body || {}) });
    if (r.error) {
      var m = r.error.message || "Request failed";
      try { var j = await r.error.context.json(); if (j && j.error) m = j.error; } catch (_) {}
      throw new Error(m);
    }
    return r.data;
  }
  function say(m, isErr) { H.msg = isErr ? "" : m; H.err = isErr ? m : ""; }
  async function act(fn) {
    if (H.busy) return; H.busy = true; say(""); paint();
    try { await fn(); } catch (e) { say(e.message || String(e), true); }
    H.busy = false; paint();
  }

  /* ------------------------------------------------------------ data loads */
  async function loadOverview() { H.ov = await call("overview"); }
  async function loadRecords() {
    var f = H.f, q = sb().from("harvest_records")
      .select("id,status,relevance,relevance_reasons,proposed_collection,sensitivity_flags,is_dry_run,rights_status,source_state,normalized,first_harvested_at,published_path,canonical_id,change_count", { count: "exact" })
      .order("first_harvested_at", { ascending: false }).range(f.page * PAGE, f.page * PAGE + PAGE - 1);
    if (f.status) q = q.eq("status", f.status);
    if (f.relevance) q = q.eq("relevance", f.relevance);
    if (f.dry === "dry") q = q.eq("is_dry_run", true);
    if (f.dry === "prod") q = q.eq("is_dry_run", false);
    if (f.dry === "changed") q = q.in("source_state", ["updated", "withdrawn", "unreachable"]);
    if (f.q.trim()) q = q.ilike("title_norm", "%" + f.q.trim().toLowerCase().replace(/[%_]/g, "") + "%");
    var r = await q; if (r.error) throw r.error;
    H.rows = r.data || []; H.total = r.count || 0;
    H.sel = {};
  }
  async function loadDetail(id) {
    var c = sb();
    var res = await Promise.all([
      c.from("harvest_records").select("*").eq("id", id).single(),
      c.from("harvest_enrichments").select("*").eq("record_id", id).maybeSingle(),
      c.from("harvest_duplicates").select("*").eq("record_id", id).order("score", { ascending: false }),
      c.from("harvest_link_checks").select("*").eq("record_id", id).order("checked_at", { ascending: false }).limit(6),
      c.from("harvest_record_versions").select("id,raw_hash,harvested_at").eq("record_id", id).order("harvested_at", { ascending: false })
    ]);
    if (res[0].error) throw res[0].error;
    H.detail = { rec: res[0].data, enr: res[1].data || {}, dups: res[2].data || [], links: res[3].data || [], versions: res[4].data || [] };
    H.detail.others = await otherTitles(H.detail.dups);
  }
  async function otherTitles(dups) {
    var out = {}, hIds = [], sIds = [];
    dups.forEach(function (d) { (d.other_kind === "harvest" ? hIds : sIds).push(d.other_id); });
    if (hIds.length) {
      var a = await sb().from("harvest_records").select("id,normalized,status").in("id", hIds);
      (a.data || []).forEach(function (r) { out["harvest:" + r.id] = { title: r.normalized.title, inst: r.normalized.contributing_institution, url: r.normalized.record_url, status: r.status }; });
    }
    if (sIds.length) {
      var b = await sb().from("archive_docs").select("id,data").in("path", sIds.map(function (x) { return "stories/" + x; }));
      (b.data || []).forEach(function (r) { out["site:" + r.id] = { title: r.data.title, inst: r.data.archive || "On this site", url: "#i-" + r.id, status: "on the site" }; });
    }
    return out;
  }
  async function loadDups() {
    var r = await sb().from("harvest_duplicates").select("*").eq("status", "suggested").neq("relation", "related").order("score", { ascending: false }).limit(100);
    if (r.error) throw r.error;
    var ids = (r.data || []).map(function (d) { return d.record_id; });
    var recs = ids.length ? (await sb().from("harvest_records").select("id,normalized,status").in("id", ids)).data || [] : [];
    var by = {}; recs.forEach(function (x) { by[x.id] = x; });
    H.dups = (r.data || []).map(function (d) { return Object.assign({}, d, { rec: by[d.record_id] }); });
    H.dupOthers = await otherTitles(r.data || []);
  }
  async function loadRights() {
    var r = await sb().from("harvest_records").select("id,status,normalized,sensitivity_flags,rights_status")
      .eq("rights_status", "unreviewed").neq("status", "excluded")
      .order("first_harvested_at", { ascending: false }).limit(400);
    if (r.error) throw r.error;
    H.rights = (r.data || []).filter(function (x) { return (x.sensitivity_flags || []).length; }).slice(0, 100);
  }
  async function refresh() {
    if (H.tab === "overview" || H.tab === "sources" || H.tab === "history" || !H.ov) await loadOverview();
    if (H.tab === "queue") await loadRecords();
    if (H.tab === "dups") await loadDups();
    if (H.tab === "rights") await loadRights();
  }

  /* --------------------------------------------------------------- running */
  async function drive(run) {
    H.running = run;
    while (H.running && H.running.status === "running") {
      paint();
      var next = await call("continue_run", { run_id: H.running.id });
      H.running = next;
    }
    var r = H.running; H.running = null;
    await loadOverview();
    if (r) say(runSummary(r), r.status === "failed");
  }
  function runSummary(r) {
    var c = r.counts || {};
    return (r.mode === "dry_run" ? "Dry run " : "Harvest ") + (r.status || "") + ": " + (c.fetched || 0) + " records retrieved, " + (c.new || 0) + " new, " +
      (c.updated || 0) + " updated, " + (c.potential_duplicates || 0) + " possible duplicates, " + (c.flagged || 0) + " flagged for rights review" +
      (c.errors ? ", " + c.errors + " errors (see Errors)" : "") + ".";
  }

  /* ------------------------------------------------------------------ views */
  function tabs() {
    var o = H.ov || { counts: {} }, cnt = o.counts || {};
    var waiting = (cnt.newly_harvested || 0) + (cnt.needs_review || 0);
    return '<div class="bar" role="group" aria-label="Harvesting sections" style="margin-bottom:14px">' + [
      ["overview", "Overview & run"], ["queue", "Review queue" + (waiting ? " (" + waiting + ")" : "")],
      ["dups", "Duplicates" + (o.duplicate_suggestions ? " (" + o.duplicate_suggestions + ")" : "")],
      ["rights", "Rights review" + (o.rights_queue ? " (" + o.rights_queue + ")" : "")],
      ["sources", "Sources & queries"], ["history", "History & errors"], ["export", "Exports & links"]
    ].map(function (t) { return '<button class="chip" type="button" data-htab="' + t[0] + '" aria-pressed="' + (H.tab === t[0]) + '">' + E(t[1]) + "</button>"; }).join("") + "</div>";
  }

  function vOverview() {
    var o = H.ov; if (!o) return '<p class="note">Loading…</p>';
    var c = o.counts || {}, st = o.settings || {};
    var stats = '<div class="admstats">' + STATUS.map(function (s) { return "<div><b>" + (c[s[0]] || 0) + "</b>" + E(s[1]) + "</div>"; }).join("") +
      "<div><b>" + (o.changed_at_source || 0) + "</b>changed at source</div></div>";
    var key = o.dpla_key_configured ? "" :
      '<div class="callout prose" style="margin-bottom:14px"><b>The DPLA API key isn’t set yet.</b> Add it in Supabase as the Edge Function secret <code>DPLA_API_KEY</code> (Project → Edge Functions → Secrets). Request a free key at dp.la. Harvests can’t reach DPLA until it’s there.</div>';
    var srcOpts = (o.sources || []).map(function (s) {
      var ok = o.adapters[s.adapter] && o.adapters[s.adapter].implemented;
      return '<option value="' + E(s.id) + '"' + (ok ? "" : " disabled") + ">" + E(s.name) + (ok ? "" : " (adapter not built yet)") + "</option>";
    }).join("");
    var qs = (o.queries || []).filter(function (q) { return q.source_id === (H.runSource || "dpla"); });
    var run = H.running ? '<article class="qcard" aria-live="polite"><h3 style="margin:0">Harvest in progress</h3><p class="meta" style="margin:0">' +
      E(H.running.mode === "dry_run" ? "Dry run" : "Harvest") + " · " + E(progressText(H.running)) + '</p><progress max="' + E(H.running.max_records) + '" value="' + E(processed(H.running)) + '" style="width:100%"></progress>' +
      '<div class="acts"><button class="btn" type="button" data-h="cancel">Cancel</button></div></article>' : "";
    var prod = '<article class="qcard"><h3 style="margin:0">Production harvesting</h3><p class="note" style="margin:0">' +
      (st.production_enabled ? "On. Harvests save records for review, and approved records can be published. Scheduled harvests run when a source has a schedule."
        : "Off. Only dry runs are allowed, and nothing can be published. Turn this on after you have reviewed a dry run.") +
      '</p><p class="note" style="margin:0">Harvested records are never published automatically: every record needs an editor’s approval.</p><div class="acts"><button class="btn' + (st.production_enabled ? "" : " primary") + '" type="button" data-h="prod" data-v="' + (!st.production_enabled) + '">' + (st.production_enabled ? "Turn production off" : "Turn production on") + "</button></div></article>";
    var form = '<article class="qcard"><h3 style="margin:0">Run a harvest</h3>' +
      '<div class="edgrid"><label>Source<select id="h-src">' + srcOpts + '</select></label>' +
      '<label>Mode<select id="h-mode"><option value="dry_run">Dry run (preview)</option><option value="harvest"' + (st.production_enabled ? "" : " disabled") + '>Harvest (production)</option></select></label>' +
      '<label>Maximum records<input id="h-max" type="number" min="1" max="100000" value="100"></label></div>' +
      '<fieldset style="border:1px solid var(--line);border-radius:10px;padding:10px 12px"><legend class="meta">Queries (none ticked = all enabled queries)</legend>' +
      qs.map(function (q) { return '<label class="ck" style="display:flex;gap:8px;align-items:flex-start"><input type="checkbox" class="h-q" value="' + E(q.id) + '"> <span><b>' + E(q.label) + '</b> <span class="meta">' + E(q.q) + " · " + E(q.language) + (q.tier === "context" ? " · context" : "") + (q.enabled ? "" : " · off") + "</span></span></label>"; }).join("") +
      '</fieldset><p class="note" style="margin:0">A dry run retrieves real records from the source and puts them in the private review queue marked “dry run”. It never changes records you already have and never publishes anything.</p>' +
      '<div class="acts"><button class="btn primary" type="button" data-h="run"' + (H.running || H.busy ? " disabled" : "") + '>Start</button></div></article>';
    var recent = (o.runs || []).slice(0, 5).map(runRow).join("");
    return key + stats + run + '<div class="qlist">' + form + prod + '<article class="qcard"><h3 style="margin:0">Recent runs</h3>' + (recent || '<p class="note">No harvests yet.</p>') + "</article></div>";
  }
  function processed(r) { var c = r.counts || {}; return (c.new || 0) + (c.updated || 0) + (c.unchanged || 0) + (c.would_update || 0); }
  function progressText(r) {
    var c = r.counts || {}, cp = r.checkpoint || {};
    return processed(r) + " of up to " + r.max_records + " records · " + (c.pages || 0) + " pages · query " + ((cp.query_index || 0) + 1) +
      (cp.phase === "reconcile" ? " · checking " + (c.checked_missing || 0) + " records no longer returned" : "");
  }
  function runRow(r) {
    var c = r.counts || {};
    return '<div class="rrow" style="grid-template-columns:minmax(0,1fr) auto"><div><b>' + E(r.mode === "dry_run" ? "Dry run" : "Harvest") + "</b> · " + E(r.source_id) + " · " + E(r.trigger) +
      ' · <span class="st ' + (r.status === "completed" ? "approved" : r.status === "failed" ? "rejected" : "pending") + '">' + E(r.status) + "</span>" +
      '<span class="meta" style="display:block">' + E(when(r.started_at || r.created_at)) + " · " + (c.fetched || 0) + " retrieved · " + (c.new || 0) + " new · " + (c.updated || 0) + " updated · " +
      (c.unchanged || 0) + " unchanged · " + (c.likely || 0) + " likely / " + (c.uncertain || 0) + " uncertain / " + (c.unlikely || 0) + " unlikely · " + (c.potential_duplicates || 0) + " duplicates · " +
      (c.errors || 0) + " errors" + (c.total_available ? " · " + c.total_available + " available at source" : "") + (r.error ? " · " + E(r.error) : "") + "</span></div>" +
      '<div class="acts">' + (r.mode === "dry_run" ? '<button class="btn" type="button" data-h="viewdry">Review</button>' : "") +
      (r.status === "running" && !H.running ? '<button class="btn" type="button" data-h="resume" data-id="' + E(r.id) + '">Continue</button><button class="btn" type="button" data-h="cancelid" data-id="' + E(r.id) + '">Cancel</button>' : "") + "</div></div>";
  }

  function vQueue() {
    var f = H.f;
    var chips = '<div class="bar" style="margin-bottom:10px">' + STATUS.concat([["", "All"]]).map(function (s) { return '<button class="chip" type="button" data-hf="' + s[0] + '" aria-pressed="' + (f.status === s[0]) + '">' + E(s[1]) + "</button>"; }).join("") + "</div>";
    var filt = '<div class="bar" style="margin-bottom:12px"><input class="search" id="h-q" type="search" style="max-width:320px" placeholder="Search titles" aria-label="Search harvested titles" value="' + E(f.q) + '">' +
      '<select id="h-rel" aria-label="Relevance" style="max-width:240px"><option value="">Any relevance</option><option value="likely"' + (f.relevance === "likely" ? " selected" : "") + '>Likely Lao diaspora</option><option value="uncertain"' + (f.relevance === "uncertain" ? " selected" : "") + '>Uncertain</option><option value="unlikely"' + (f.relevance === "unlikely" ? " selected" : "") + ">Unlikely</option></select>" +
      '<select id="h-dry" aria-label="Harvest type" style="max-width:300px"><option value="">Dry runs and harvests</option><option value="dry"' + (f.dry === "dry" ? " selected" : "") + '>Dry-run records only</option><option value="prod"' + (f.dry === "prod" ? " selected" : "") + '>Production records only</option><option value="changed"' + (f.dry === "changed" ? " selected" : "") + ">Changed or removed at source</option></select></div>";
    var nSel = Object.keys(H.sel).length;
    var bulk = '<div class="bar" style="margin-bottom:8px"><label class="ck"><input type="checkbox" id="h-all"' + (nSel && nSel === H.rows.length ? " checked" : "") + "> Select page</label>" +
      '<span class="meta">' + nSel + " selected</span>" +
      ['approve:Approve', 'exclude:Exclude', 'needs_review:Needs review', 'publish:Publish', 'unpublish:Hide from site'].map(function (b) { var p = b.split(":"); return '<button class="btn" type="button" data-h="bulk" data-v="' + p[0] + '"' + (nSel ? "" : " disabled") + ">" + p[1] + "</button>"; }).join("") + "</div>";
    var list = H.rows.map(rowHTML).join("") || '<p class="note">Nothing here.</p>';
    var pages = Math.ceil(H.total / PAGE);
    var pager = pages > 1 ? '<div class="bar" style="margin-top:10px"><button class="btn" type="button" data-h="pg" data-v="-1"' + (f.page ? "" : " disabled") + '>Previous</button><span class="meta">Page ' + (f.page + 1) + " of " + pages + " · " + H.total + ' records</span><button class="btn" type="button" data-h="pg" data-v="1"' + (f.page + 1 < pages ? "" : " disabled") + ">Next</button></div>" : '<p class="meta">' + H.total + " records</p>";
    return chips + filt + bulk + "<div>" + list + "</div>" + pager;
  }
  function rowHTML(r) {
    var n = r.normalized || {}, open = H.open === r.id;
    var meta = [n.date && n.date.display && n.date.display[0], n.contributing_institution, (n.types || []).join(", ")].filter(Boolean).map(E).join(" · ");
    var flags = (r.sensitivity_flags || []).length ? ' · <span class="st pending">' + r.sensitivity_flags.length + " rights/sensitivity flag" + (r.sensitivity_flags.length > 1 ? "s" : "") + "</span>" : "";
    return '<div class="rrow" style="grid-template-columns:28px minmax(0,1fr) auto"><input type="checkbox" class="h-sel" data-id="' + E(r.id) + '"' + (H.sel[r.id] ? " checked" : "") + ' aria-label="Select record">' +
      "<div><b>" + E(n.title || "[no title supplied]") + "</b>" +
      '<span class="meta" style="display:block">' + meta + "</span>" +
      '<span class="meta" style="display:block"><span class="st ' + (STCLS[r.status] || "") + '">' + E(SLABEL[r.status] || r.status) + "</span> · relevance: " + E(r.relevance) + (r.proposed_collection ? " · proposed collection: " + E(COLNAME[r.proposed_collection] || r.proposed_collection) : "") +
      (r.is_dry_run ? " · dry run" : "") + (r.source_state !== "present" ? " · <b>" + E(r.source_state) + " at source</b>" : "") + flags + "</span></div>" +
      '<div class="acts"><button class="btn" type="button" data-h="open" data-id="' + E(r.id) + '" aria-expanded="' + open + '">' + (open ? "Close" : "Review") + "</button></div></div>" +
      (open ? '<div id="h-detail">' + detailHTML() + "</div>" : "");
  }

  function dl(pairs) {
    return '<dl class="qfacts">' + pairs.filter(function (p) { return p[1] && (!Array.isArray(p[1]) || p[1].length); }).map(function (p) {
      return "<dt>" + E(p[0]) + "</dt><dd>" + (p[2] ? p[1] : E(Array.isArray(p[1]) ? p[1].join("; ") : p[1])) + "</dd>";
    }).join("") + "</dl>";
  }
  function link(u, label) { var s = safeUrl(u); return s ? '<a href="' + E(s) + '" target="_blank" rel="noopener">' + E(label || s) + "</a>" : ""; }

  function detailHTML() {
    var d = H.detail; if (!d) return '<p class="note">Loading…</p>';
    var r = d.rec, n = r.normalized, e = d.enr || {};
    var orig = dl([
      ["Title", n.title], ["Other titles", n.alt_titles], ["Description", n.descriptions.join("\n\n")],
      ["Creator", n.creators], ["Contributors", n.contributors], ["Publisher", n.publishers],
      ["Date", n.date.display.join("; ") + (n.date.begin ? " (" + n.date.begin + (n.date.end && n.date.end !== n.date.begin ? " to " + n.date.end : "") + ")" : "")],
      ["Language", n.languages.map(function (l) { return l.name || l.code; })], ["Subjects", n.subjects],
      ["Places", n.spatial.map(function (s) { return [s.name, s.state, s.country].filter(Boolean).join(", ") + (s.coordinates ? " (" + s.coordinates + ")" : ""); })],
      ["Type", n.types], ["Format", n.formats], ["Identifier", n.identifiers],
      ["Holding institution", n.contributing_institution], ["Collection", n.holding_collections.map(function (c) { return c.title; })],
      ["Intermediate provider", n.intermediate_provider], ["Aggregated by", [n.aggregator.name, n.aggregating_service].filter(Boolean).join(" via ")],
      ["Record at the institution", link(n.record_url), true], ["Digital object", link(n.object_url), true],
      ["Thumbnail (link only)", link(n.thumbnail_url), true], ["Aggregator record", link(n.aggregator_url), true],
      ["Rights statement", n.rights.statement_uri ? link(n.rights.statement_uri) : "", true], ["Rights (institution’s words)", n.rights.statements],
      ["Metadata licence", n.metadata_license], ["Source record id", n.source_record_id], ["Source modified", n.source_modified],
      ["First harvested", when(r.first_harvested_at)], ["Last harvested", when(r.last_harvested_at)],
      ["Versions seen", String(d.versions.length) + (r.change_count ? " (changed " + r.change_count + " times at source)" : "")]
    ]);
    var why = '<p class="meta" style="margin:0"><b>Relevance: ' + E(r.relevance) + "</b> (score " + E(r.relevance_score) + ")</p><ul class=\"meta\" style=\"margin:4px 0 0\">" +
      (r.relevance_reasons || []).map(function (x) { return "<li>" + E(x) + "</li>"; }).join("") + "</ul>";
    why += '<p class="meta" style="margin:4px 0 0"><b>Proposed collection:</b> ' + E(COLNAME[r.proposed_collection] || r.proposed_collection || "none") + (r.proposed_collection_reason ? " (" + E(r.proposed_collection_reason) + ")" : "") + "</p>";
    var flags = (r.sensitivity_flags || []).length ? '<div class="callout" style="font-size:14px"><b>Needs extra care:</b><ul style="margin:6px 0 0">' + r.sensitivity_flags.map(function (f) { return "<li>" + E(f.label) + "</li>"; }).join("") +
      "</ul><p style=\"margin:6px 0 0\">Rights review: <b>" + E(r.rights_status) + "</b>. Decide under Rights review before publishing.</p></div>" : "";
    var dups = d.dups.length ? "<h4 style=\"margin:8px 0 4px\">Possible matches</h4>" + d.dups.map(function (x) {
      var o = d.others[x.other_kind + ":" + x.other_id] || {};
      return '<div class="meta" style="margin:4px 0"><span class="tag">' + E(x.relation) + "</span>" + (x.other_kind === "site" ? '<a href="' + E(o.url || "#") + '">' + E(o.title || x.other_id) + "</a> (already on the site)" : E(o.title || x.other_id) + " · " + E(o.inst || "")) +
        " · " + E((x.reasons || []).join(", ")) + " · " + E(x.status) +
        (x.status === "suggested" ? ' <button class="btn" type="button" data-h="dup" data-id="' + E(x.id) + '" data-v="confirmed">Confirm</button><button class="btn" type="button" data-h="dup" data-id="' + E(x.id) + '" data-v="dismissed">Not the same</button>' : "") + "</div>";
    }).join("") : "";
    var links = d.links.length ? '<p class="meta" style="margin:0">Last link check: ' + d.links.map(function (l) { return E(l.kind) + " " + (l.ok ? "OK" : "failed") + (l.http_status ? " (" + l.http_status + ")" : "") + " " + E(when(l.checked_at)); }).join(" · ") + "</p>" : "";
    var tx = function (id, label, v, rows) { return "<label>" + label + '<textarea id="' + id + '" style="min-height:' + (rows || 70) + 'px">' + E(v || "") + "</textarea></label>"; };
    var inp = function (id, label, v, t) { return "<label>" + label + '<input id="' + id + '" type="' + (t || "text") + '" value="' + E(v == null ? "" : v) + '"></label>'; };
    var sel = function (id, label, opts, v) { return "<label>" + label + '<select id="' + id + '">' + opts.map(function (o) { return "<option" + (o === (v || "") ? " selected" : "") + ">" + E(o) + "</option>"; }).join("") + "</select></label>"; };
    var enr = '<article class="qcard" style="background:var(--panel)"><h4 style="margin:0">LaoArchive editorial layer</h4><p class="note" style="margin:0">Saved separately. It never replaces the institution’s metadata, and later harvests never overwrite it.</p>' +
      '<div class="edgrid">' + inp("he-ten", "English title", e.title_en) + inp("he-tlo", "Lao title", e.title_lo) + inp("he-rom", "Other romanizations (comma separated)", (e.alt_romanizations || []).join(", ")) +
      inp("he-y", "Display year (if the source has none)", e.display_year, "number") + inp("he-ye", "Until", e.display_year_end, "number") +
      sel("he-type", "Show on site as", SITE_TYPES, e.site_type) + sel("he-cat", "Theme", SITE_CATS, e.site_category) + sel("he-reg", "Region", SITE_REG, e.site_region) +
      '<label>Collection<select id="he-col"><option value="">Use the proposal</option>' + Object.keys(COLNAME).map(function (k) { return '<option value="' + k + '"' + (e.site_collection === k ? " selected" : "") + ">" + E(COLNAME[k]) + "</option>"; }).join("") + "</select></label></div>" +
      tx("he-ctx", "Historical and cultural context", e.historical_context, 90) +
      tx("he-places", "Corrected or alternative place names (one per line: original = corrected)", (e.place_names || []).map(function (p) { return (p.original || "") + " = " + (p.corrected || ""); }).join("\n")) +
      inp("he-subj", "Additional subject terms (comma separated)", (e.added_subjects || []).join(", ")) +
      tx("he-comm", "Community perspectives", e.community_perspectives) +
      tx("he-rel", "Related people, organizations and events (one per line: kind: name)", (e.related || []).map(function (x) { return (x.kind || "") + ": " + (x.name || ""); }).join("\n")) +
      tx("he-cite", "Scholarly citations (one per line)", (e.citations || []).join("\n")) +
      tx("he-notes", "Editorial notes (private)", e.editorial_notes) +
      '<div class="acts"><button class="btn primary" type="button" data-h="saveenr" data-id="' + E(r.id) + '">Save editorial layer</button></div></article>';
    var actions = '<div class="acts">' +
      (r.status !== "published" ? '<button class="btn primary" type="button" data-h="one" data-v="approve" data-id="' + E(r.id) + '">Approve</button>' : "") +
      (r.status === "approved" ? '<button class="btn primary" type="button" data-h="one" data-v="publish" data-id="' + E(r.id) + '">Publish to site</button>' : "") +
      (r.status === "published" ? '<button class="btn primary" type="button" data-h="one" data-v="publish" data-id="' + E(r.id) + '">Update public record</button><a class="btn" href="#i-' + E((r.published_path || "").split("/")[1]) + '">View on site</a><button class="btn" type="button" data-h="one" data-v="unpublish" data-id="' + E(r.id) + '">Hide from site</button>' : "") +
      (r.status !== "published" && r.status !== "excluded" ? '<button class="btn" type="button" data-h="one" data-v="exclude" data-id="' + E(r.id) + '">Exclude</button>' : "") +
      (r.status === "excluded" ? '<button class="btn" type="button" data-h="one" data-v="restore" data-id="' + E(r.id) + '">Move back to review</button>' : "") +
      '<button class="btn" type="button" data-h="links" data-id="' + E(r.id) + '">Check links</button></div>';
    var raw = '<details><summary class="meta">Original metadata exactly as supplied (' + E(r.raw_format) + ")</summary><pre style=\"white-space:pre-wrap;font-size:12px;max-height:420px;overflow:auto;background:#f7f8fb;padding:10px;border-radius:8px\">" +
      E(r.raw_text || JSON.stringify(r.raw, null, 2)) + "</pre></details>";
    return '<article class="qcard" style="margin:8px 0 18px">' + why + flags + actions + "<h4 style=\"margin:6px 0 0\">From the institution (normalized)</h4>" + orig + dups + links + raw + enr + "</article>";
  }

  function vDups() {
    if (!H.dups.length) return '<p class="note">No possible duplicates waiting. Records that look the same as one already held, or already on the site, appear here.</p>';
    return '<p class="meta">Confirming a duplicate keeps both records and their institutions; the extra record is consolidated into the one you keep, and the public record lists every holding institution.</p><div class="qlist">' + H.dups.map(function (d) {
      var a = d.rec ? d.rec.normalized : {}, o = H.dupOthers[d.other_kind + ":" + d.other_id] || {};
      return '<article class="qcard"><div class="qhead"><span class="tag">' + E(d.relation) + '</span><span class="meta">score ' + E(d.score) + " · " + E((d.reasons || []).join(", ")) + "</span></div>" +
        '<div class="edgrid"><div><b>' + E(a.title || "") + '</b><span class="meta" style="display:block">' + E(a.contributing_institution || "") + " · " + E((a.date && a.date.display || []).join("; ")) + " " + link(a.record_url, "source") + "</span></div>" +
        "<div><b>" + E(o.title || d.other_id) + '</b><span class="meta" style="display:block">' + E(d.other_kind === "site" ? "Already on Lao in the Americas" : (o.inst || "")) + " " + (d.other_kind === "site" ? '<a href="' + E(o.url || "#") + '">open</a>' : link(o.url, "source")) + "</span></div></div>" +
        '<div class="acts"><button class="btn primary" type="button" data-h="dup" data-id="' + E(d.id) + '" data-v="confirmed">' + (d.relation === "duplicate" ? "Same item: consolidate" : "Same work: keep both, linked") + '</button><button class="btn" type="button" data-h="dup" data-id="' + E(d.id) + '" data-v="dismissed">Different items</button><button class="btn" type="button" data-h="goto" data-id="' + E(d.record_id) + '">Review record</button></div></article>';
    }).join("") + "</div>";
  }

  function vRights() {
    var intro = '<p class="meta">Records here mention refugees’ personal details, children, death, sacred practice or identifiable people, or have no rights statement. Metadata licensing (usually CC0 for DPLA) is separate from the copyright in the photos, films, documents and recordings themselves, which stay with their holders: the archive only links to them. Choose <b>Link only</b> to publish a description and a link, <b>Cleared</b> if you have checked rights and consent, or <b>Restricted</b> to keep it off the site.</p>';
    if (!H.rights.length) return intro + '<p class="note">Nothing waiting for a rights decision.</p>';
    return intro + '<div class="qlist">' + H.rights.map(function (r) {
      var n = r.normalized;
      return '<article class="qcard"><b>' + E(n.title || "") + '</b><span class="meta">' + E(n.contributing_institution || "") + " · " + E((n.types || []).join(", ")) + " · " + link(n.record_url, "view at source") + "</span>" +
        '<span class="meta">Rights: ' + (n.rights.statement_uri ? link(n.rights.statement_uri) : "none given") + (n.rights.statements.length ? " · " + E(n.rights.statements.join(" ")) : "") + "</span>" +
        '<ul class="meta" style="margin:0">' + r.sensitivity_flags.map(function (f) { return "<li>" + E(f.label) + "</li>"; }).join("") + "</ul>" +
        '<div class="acts"><button class="btn" type="button" data-h="rights" data-id="' + E(r.id) + '" data-v="link_only">Link only</button><button class="btn" type="button" data-h="rights" data-id="' + E(r.id) + '" data-v="cleared">Cleared</button><button class="btn" type="button" data-h="rights" data-id="' + E(r.id) + '" data-v="restricted">Restricted</button><button class="btn" type="button" data-h="goto" data-id="' + E(r.id) + '">Review record</button></div></article>';
    }).join("") + "</div>";
  }

  function vSources() {
    var o = H.ov; if (!o) return "";
    var src = (o.sources || []).map(function (s) {
      var ad = o.adapters[s.adapter] || { label: s.adapter, implemented: false };
      return '<article class="qcard"><h3 style="margin:0">' + E(s.name) + ' <span class="meta">(' + E(s.id) + ")</span></h3>" +
        dl([["Adapter", ad.label + (ad.implemented ? "" : " (not built yet)")], ["Metadata standard", s.metadata_standard], ["Metadata licence", s.metadata_license],
          ["Terms of use", link(s.terms_url), true], ["Last run", when(s.last_run_at)], ["Last success", when(s.last_success_at)], ["Next scheduled run", when(s.next_run_at)]]) +
        '<div class="edgrid"><label>Schedule<select data-hs="schedule" data-id="' + E(s.id) + '">' + ["off", "daily", "weekly", "monthly"].map(function (v) { return "<option" + (s.schedule === v ? " selected" : "") + ">" + v + "</option>"; }).join("") + "</select></label>" +
        '<label>Requests per minute<input type="number" min="1" max="600" data-hs="rate_limit_per_min" data-id="' + E(s.id) + '" value="' + E(s.rate_limit_per_min) + '"></label>' +
        '<label class="ck"><input type="checkbox" data-hs="enabled" data-id="' + E(s.id) + '"' + (s.enabled ? " checked" : "") + "> Enabled</label></div>" +
        '<p class="note" style="margin:0">Scheduled harvests only run while production harvesting is on. They respect this rate limit and the source’s terms.</p></article>';
    }).join("");
    var qs = (o.queries || []).map(function (q) {
      return '<div class="rrow" style="grid-template-columns:minmax(0,1fr) auto"><div class="edgrid">' +
        '<label>Label<input data-hq="label" data-id="' + E(q.id) + '" value="' + E(q.label) + '"></label>' +
        '<label>Search<input data-hq="q" data-id="' + E(q.id) + '" value="' + E(q.q) + '"></label>' +
        '<label>Term language<select data-hq="language" data-id="' + E(q.id) + '">' + ["en", "lo", "fr", "historical", "variant"].map(function (v) { return "<option" + (q.language === v ? " selected" : "") + ">" + v + "</option>"; }).join("") + "</select></label>" +
        '<label>Scope<select data-hq="tier" data-id="' + E(q.id) + '"><option value="core"' + (q.tier === "core" ? " selected" : "") + '>Core (diaspora)</option><option value="context"' + (q.tier === "context" ? " selected" : "") + ">Context (Laos generally)</option></select></label>" +
        '<label>Filters (JSON, e.g. {"date_after":"1975","country":"United States"})<input data-hq="filters" data-id="' + E(q.id) + '" value="' + E(JSON.stringify(q.filters || {})) + '"></label>' +
        '<label class="ck"><input type="checkbox" data-hq="enabled" data-id="' + E(q.id) + '"' + (q.enabled ? " checked" : "") + "> Enabled</label></div>" +
        '<div class="acts"><button class="btn" type="button" data-h="delq" data-id="' + E(q.id) + '">Delete</button></div></div>';
    }).join("");
    return '<div class="qlist">' + src + '<article class="qcard"><h3 style="margin:0">Search queries</h3><p class="note" style="margin:0">Changes save as you leave each field. Filters: date_after, date_before, country, state, place, provider, data_provider, collection, type, language, subject, or any DPLA field name.</p>' + qs +
      '<div class="acts"><button class="btn" type="button" data-h="addq">Add a query</button></div></article></div>';
  }

  function vHistory() {
    var o = H.ov; if (!o) return "";
    return '<div class="qlist"><article class="qcard"><h3 style="margin:0">Harvest history</h3>' + ((o.runs || []).map(runRow).join("") || '<p class="note">No harvests yet.</p>') + "</article>" +
      '<article class="qcard"><h3 style="margin:0">Error log</h3>' + ((o.errors || []).map(function (e) {
        return '<div class="rrow" style="grid-template-columns:minmax(0,1fr)"><div><span class="st ' + (e.level === "error" ? "rejected" : "pending") + '">' + E(e.level) + "</span> " + E(e.message) + '<span class="meta" style="display:block">' + E(when(e.created_at)) + (e.source_id ? " · " + E(e.source_id) : "") + "</span></div></div>";
      }).join("") || '<p class="note">No errors.</p>') + "</article></div>";
  }

  function vExport() {
    return '<div class="qlist"><article class="qcard"><h3 style="margin:0">Export records</h3><div class="edgrid"><label>Records<select id="hx-st"><option value="all">All</option>' + STATUS.map(function (s) { return '<option value="' + s[0] + '">' + E(s[1]) + "</option>"; }).join("") + "</select></label>" +
      '<label class="ck"><input type="checkbox" id="hx-raw"> Include original metadata (JSON only)</label></div>' +
      '<div class="acts"><button class="btn primary" type="button" data-h="export" data-v="csv">Download CSV</button><button class="btn" type="button" data-h="export" data-v="json">Download JSON</button></div>' +
      '<p class="note" style="margin:0">Up to 5,000 records per file. The editorial layer is exported in its own columns, next to the institution’s metadata.</p></article>' +
      '<article class="qcard"><h3 style="margin:0">Source link validation</h3><p class="note" style="margin:0">Checks the record, digital object and thumbnail links of the 25 most recently harvested records. A record whose source page is gone (404/410) moves to “Source unavailable”; it comes back on its own when the link works again. Nothing is deleted.</p>' +
      '<div class="acts"><button class="btn" type="button" data-h="links">Check links now</button></div></article></div>';
  }

  /* ------------------------------------------------------------------ paint */
  function paint() {
    var root = H.root; if (!root || !document.body.contains(root)) return;
    var scroll = window.scrollY;
    var msg = (H.msg ? '<p class="okmsg" role="status">' + E(H.msg) + "</p>" : "") + (H.err ? '<p class="err" role="alert">' + E(H.err) + "</p>" : "") + (H.busy ? '<p class="meta" role="status">Working…</p>' : "");
    var v = H.tab === "overview" ? vOverview() : H.tab === "queue" ? vQueue() : H.tab === "dups" ? vDups() : H.tab === "rights" ? vRights() : H.tab === "sources" ? vSources() : H.tab === "history" ? vHistory() : vExport();
    root.innerHTML = '<p class="meta" style="margin:0 0 10px">Harvested records stay private here until an editor approves and publishes them. The site shows their description and a link to the holding institution; photos, films, documents and recordings are never copied.</p>' + tabs() + msg + v;
    var src = root.querySelector("#h-src"); if (src && H.runSource) src.value = H.runSource;
    window.scrollTo(0, scroll);
  }

  /* ----------------------------------------------------------------- events */
  function bind(root) {
    root.addEventListener("click", function (ev) {
      var t = ev.target.closest("[data-htab]");
      if (t) { H.tab = t.dataset.htab; H.open = null; say(""); act(refresh); return; }
      var f = ev.target.closest("[data-hf]");
      if (f) { H.f.status = f.dataset.hf; H.f.page = 0; H.open = null; act(loadRecords); return; }
      var b = ev.target.closest("[data-h]"); if (!b) return;
      var a = b.dataset.h, id = b.dataset.id, v = b.dataset.v;
      if (a === "run") return act(async function () {
        var qids = [].slice.call(root.querySelectorAll(".h-q:checked")).map(function (x) { return x.value; });
        var run = await call("start_run", { source_id: root.querySelector("#h-src").value, mode: root.querySelector("#h-mode").value, max_records: +root.querySelector("#h-max").value, query_ids: qids });
        H.busy = false; await drive(run);
      });
      if (a === "resume") return act(async function () { H.busy = false; await drive({ id: id, status: "running", counts: {}, checkpoint: {}, max_records: 0 }); });
      if (a === "cancel" || a === "cancelid") return act(async function () { await call("cancel_run", { run_id: id || (H.running && H.running.id) }); H.running = null; await loadOverview(); say("Run cancelled. Records already harvested stay in the queue."); });
      if (a === "prod") return act(async function () {
        var on = v === "true";
        if (on && !confirm("Turn on production harvesting? Harvests will save records for review and approved records can be published.")) return;
        await call("set_settings", { production_enabled: on }); await loadOverview(); say(on ? "Production harvesting is on." : "Production harvesting is off.");
      });
      if (a === "viewdry") { H.tab = "queue"; H.f = { status: "", relevance: "", dry: "dry", q: "", page: 0 }; return act(loadRecords); }
      if (a === "pg") { H.f.page = Math.max(0, H.f.page + (+v)); H.open = null; return act(loadRecords); }
      if (a === "open") { if (H.open === id) { H.open = null; H.detail = null; paint(); return; } H.open = id; H.detail = null; return act(function () { return loadDetail(id); }); }
      if (a === "goto") { H.tab = "queue"; H.f = { status: "", relevance: "", dry: "", q: "", page: 0 }; H.open = id; return act(async function () { await loadDetail(id); H.rows = [H.detail.rec]; H.total = 1; }); }
      if (a === "bulk") return act(function () { return decide(v, Object.keys(H.sel)); });
      if (a === "one") return act(async function () { await decide(v, [id]); if (H.open === id) await loadDetail(id); });
      if (a === "dup") return act(async function () { await call("duplicate_decision", { id: id, status: v }); say(v === "confirmed" ? "Consolidated. Provenance from both records is kept." : "Marked as different items."); if (H.tab === "dups") await loadDups(); else if (H.open) await loadDetail(H.open); await loadOverview(); });
      if (a === "rights") return act(async function () { await call("set_rights", { ids: [id], rights_status: v }); await loadRights(); await loadOverview(); say("Rights decision saved."); });
      if (a === "saveenr") return act(function () { return saveEnrichment(id); });
      if (a === "links") return act(async function () { var r = await call("check_links", id ? { ids: [id] } : {}); var bad = (r.results || []).filter(function (x) { return !x.ok; }).length; say("Checked " + r.checked + " links; " + bad + " failed."); if (id && H.open === id) await loadDetail(id); });
      if (a === "export") return act(async function () {
        var r = await call("export", { format: v, status: root.querySelector("#hx-st").value, include_raw: v === "json" && root.querySelector("#hx-raw").checked });
        var blob = new Blob([r.content], { type: r.mime + ";charset=utf-8" }), url = URL.createObjectURL(blob), el = document.createElement("a");
        el.href = url; el.download = r.filename; document.body.appendChild(el); el.click(); el.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        say("Downloaded " + r.filename + ".");
      });
      if (a === "addq") return act(async function () {
        var r = await sb().from("harvest_queries").insert({ source_id: "dpla", label: "New query", q: "Lao", language: "en", tier: "core", enabled: false }); if (r.error) throw r.error; await loadOverview(); say("Query added (switched off until you finish it).");
      });
      if (a === "delq") return act(async function () { if (!confirm("Delete this query? Records it found stay in the archive.")) return; var r = await sb().from("harvest_queries").delete().eq("id", id); if (r.error) throw r.error; await loadOverview(); });
    });
    root.addEventListener("change", function (ev) {
      var el = ev.target;
      if (el.classList.contains("h-sel")) { if (el.checked) H.sel[el.dataset.id] = 1; else delete H.sel[el.dataset.id]; paint(); return; }
      if (el.id === "h-all") { H.sel = {}; if (el.checked) H.rows.forEach(function (r) { H.sel[r.id] = 1; }); paint(); return; }
      if (el.id === "h-rel") { H.f.relevance = el.value; H.f.page = 0; return act(loadRecords); }
      if (el.id === "h-dry") { H.f.dry = el.value; H.f.page = 0; return act(loadRecords); }
      if (el.id === "h-src") { H.runSource = el.value; paint(); return; }
      if (el.dataset.hq) return act(async function () {
        var k = el.dataset.hq, val = el.type === "checkbox" ? el.checked : el.value, patch = {};
        if (k === "filters") { try { val = JSON.parse(val || "{}"); if (typeof val !== "object" || Array.isArray(val)) throw 0; } catch (_) { throw new Error("Filters must be a JSON object, like {\"date_after\":\"1975\"}."); } }
        if ((k === "q" || k === "label") && !String(val).trim()) throw new Error("This can't be empty.");
        patch[k] = val; var r = await sb().from("harvest_queries").update(patch).eq("id", el.dataset.id); if (r.error) throw r.error; await loadOverview(); say("Query saved.");
      });
      if (el.dataset.hs) return act(async function () {
        var k = el.dataset.hs, val = el.type === "checkbox" ? el.checked : el.type === "number" ? +el.value : el.value, patch = {};
        patch[k] = val; if (k === "schedule") patch.next_run_at = null;
        var r = await sb().from("harvest_sources").update(patch).eq("id", el.dataset.id); if (r.error) throw r.error; await loadOverview(); say("Source saved.");
      });
    });
    root.addEventListener("keydown", function (ev) {
      if (ev.target.id === "h-q" && ev.key === "Enter") { H.f.q = ev.target.value; H.f.page = 0; act(loadRecords); }
    });
  }

  async function decide(v, ids) {
    if (!ids.length) throw new Error("Pick at least one record.");
    if (v === "publish") {
      var r = await call("publish", { ids: ids }), ok = r.results.filter(function (x) { return x.ok; }), bad = r.results.filter(function (x) { return !x.ok; });
      say("Published " + ok.length + (bad.length ? ". Not published: " + bad.map(function (x) { return x.message; }).filter(function (m, i, a) { return a.indexOf(m) === i; }).join(" ") : "."), !ok.length && bad.length);
    } else if (v === "unpublish") {
      var u = await call("unpublish", { ids: ids }); say(u.hidden + " hidden from the public site.");
    } else {
      var d = await call("review", { ids: ids, decision: v });
      say(d.changed + " updated" + (d.skipped_published ? "; " + d.skipped_published + " published records skipped (hide them first)" : "") + ".");
    }
    await loadRecords(); await loadOverview();
  }

  async function saveEnrichment(id) {
    var g = function (s) { var el = H.root.querySelector(s); return el ? el.value.trim() : ""; };
    var list = function (s) { return g(s).split(",").map(function (x) { return x.trim(); }).filter(Boolean); };
    var lines = function (s) { return g(s).split("\n").map(function (x) { return x.trim(); }).filter(Boolean); };
    var yr = function (s) { var x = g(s); if (!x) return null; var n = +x; if (!(n >= 1000 && n <= 2100)) throw new Error("Years must be between 1000 and 2100."); return Math.round(n); };
    var row = {
      record_id: id, title_en: g("#he-ten") || null, title_lo: g("#he-tlo") || null, alt_romanizations: list("#he-rom"),
      display_year: yr("#he-y"), display_year_end: yr("#he-ye"),
      site_type: g("#he-type") || null, site_category: g("#he-cat") || null, site_region: g("#he-reg") || null, site_collection: g("#he-col") || null,
      historical_context: g("#he-ctx") || null,
      place_names: lines("#he-places").map(function (l) { var p = l.split("="); return { original: (p[0] || "").trim(), corrected: (p.slice(1).join("=") || "").trim() }; }),
      added_subjects: list("#he-subj"), community_perspectives: g("#he-comm") || null,
      related: lines("#he-rel").map(function (l) { var i = l.indexOf(":"); return i > 0 ? { kind: l.slice(0, i).trim(), name: l.slice(i + 1).trim() } : { kind: "", name: l }; }),
      citations: lines("#he-cite"), editorial_notes: g("#he-notes") || null
    };
    var r = await sb().from("harvest_enrichments").upsert(row, { onConflict: "record_id" });
    if (r.error) throw r.error;
    await loadDetail(id);
    say("Editorial layer saved. The institution’s metadata is unchanged." + (H.detail.rec.status === "published" ? " Publish again to update the public record." : ""));
  }

  /* ------------------------------------------------------------------ mount */
  window.__harvestMount = function (root) {
    if (!root) return;
    var fresh = H.root !== root;
    H.root = root;
    if (fresh) bind(root);
    paint();
    if (fresh) act(refresh);
  };
})();
