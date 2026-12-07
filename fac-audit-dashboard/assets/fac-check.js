/* ============================================================================
   FAC "Check for new audits" — client-side re-check against the Federal
   Audit Clearinghouse API.

   Design notes (see skill document-review-pipeline):
   - Auth: DEMO_KEY. It is a PUBLIC, per-IP key (10 requests/hour per visitor
     IP), so shipping it in the page exposes no secret. The Captain's real key
     (1000 req/hr) stays server-side in the nightly refresh job.
   - CORS: api.fac.gov returns `access-control-allow-origin: *`, and passing
     the key as a QUERY PARAM (not the X-Api-Key header) means the browser
     sends a simple request — no preflight, no extra round trip.
   - BUDGET: the demo key allows only ~10 calls/hour per address, so the
     button is deliberately frugal:
       click  1) discovery   (1 call)  -> which report_ids are new
       click  2) metadata    (1 call)  -> auditee, state, FY, amount
       click  3) State lines (1 call)  -> is this a State award line
       click  4) finding flags(1 call)  -> MW / QC / repeat
     The long finding TEXT and the corrective-action plan are NOT fetched on
     click — they are pulled lazily the first time a visitor expands a card.
     Every result is cached in localStorage, so a second click (or a second
     expand) costs ZERO API calls.
   - The State line is computed from the API's own award table
     (federal_agency_prefix = 19) — never from a model guess.
   ========================================================================== */
(function () {
  "use strict";

  var API = "https://api.fac.gov";
  var KEY = "DEMO_KEY";
  var MAX_DETAIL_IDS = 6;    // reports we pull details for in one click
  var CACHE_KEY = "fac-dos-new-audits-v2";   // v2: single RECORDS registry
  var CACHE_TTL = 6 * 3600 * 1000;   // 6 hours

  var btn = document.getElementById("fac-check");
  var out = document.getElementById("newaudits");
  var statusEl = document.getElementById("fac-check-status");
  if (!btn || !out) return;

  // The builder embeds the known report_ids + the lookback window so the
  // diff against the API is exact rather than approximate.
  var knownEl = document.getElementById("known-reports");
  var lookbackEl = document.getElementById("known-lookback");
  var KNOWN = new Set();
  var LOOKBACK = "";
  try {
    KNOWN = new Set(JSON.parse(knownEl ? knownEl.textContent : "[]"));
    LOOKBACK = lookbackEl ? lookbackEl.textContent.trim() : "";
  } catch (e) { KNOWN = new Set(); }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function Y(v) { return String(v == null ? "" : v).trim().toUpperCase() === "Y"; }

  // Encode a query value but keep PostgREST filter syntax intact:
  // commas, parentheses, dots, dashes and colons must survive unescaped.
  function enc(v) {
    return encodeURIComponent(String(v))
      .replace(/%2C/g, ",").replace(/%28/g, "(").replace(/%29/g, ")")
      .replace(/%2E/g, ".").replace(/%3A/g, ":").replace(/%2D/g, "-");
  }
  function qs(params) {
    return Object.keys(params)
      .map(function (k) { return k + "=" + enc(params[k]); })
      .join("&");
  }

  function api(path, params) {
    var p = Object.assign({}, params || {});
    p.api_key = KEY;
    p.limit = "1000";
    return fetch(API + "/" + path + "?" + qs(p), { method: "GET" })
      .then(function (r) {
        if (r.status === 429) { var e = new Error("RATE_LIMIT"); e.rate = true; throw e; }
        if (!r.ok) { var e2 = new Error("HTTP " + r.status); e2.status = r.status; throw e2; }
        return r.json();
      });
  }

  // PostgREST silently truncates if you trust len(rows) alone, so we keep
  // asking while a full page comes back. `truncated` reports whether we
  // stopped early (we tell the user).
  function apiAll(path, params) {
    var rows = [], offset = 0, pages = 0, truncated = false;
    function step() {
      var p = Object.assign({}, params || {});
      p.offset = String(offset);
      return api(path, p).then(function (batch) {
        rows = rows.concat(batch);
        offset += batch.length;
        pages++;
        if (batch.length === 1000) {
          if (pages >= 2) { truncated = true; return { rows: rows, truncated: true }; }
          return step();
        }
        return { rows: rows, truncated: truncated };
      });
    }
    return step();
  }

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.className = "fac-status" + (kind ? " " + kind : "");
  }

  // ---- local cache ------------------------------------------------------
  // RECORDS is the single source of truth for a report's fetched parts.
  // The cache and the live records MUST be the same objects, otherwise the
  // drill-down reads an empty shell and silently fetches nothing.
  function loadCache() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return {};
      var c = JSON.parse(raw);
      return (c && typeof c === "object" && c.records) ? c.records : {};
    } catch (e) { return {}; }
  }
  function saveCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), records: RECORDS }));
    } catch (e) {}
  }
  var RECORDS = loadCache();

  function recGet(rid) {
    if (!RECORDS[rid]) RECORDS[rid] = blank(rid, {});
    if (!RECORDS[rid].loaded) RECORDS[rid].loaded = {};
    var r = RECORDS[rid];
    // Re-apply cached raw parts to the derived state, so a record restored
    // from localStorage shows its text and flags without another fetch.
    if (r.findings_raw && r.findings_raw.length && (!r.findings || !r.findings.length)) {
      applyFindings(r, r.findings_raw);
      r.loaded.findings = true;
    }
    if (r.text_raw && r.text_raw.length && r.findings.length) {
      applyText(r, r.text_raw);
      r.loaded.text = true;
    }
    if (r.cap_raw && r.cap_raw.length && r.findings.length) {
      applyCap(r, r.cap_raw);
      r.loaded.cap = true;
    }
    return r;
  }
  function cacheSet(rid, part, data) {
    var r = recGet(rid);
    r[part] = data;
    saveCache();
  }

  // ---- data assembly ----------------------------------------------------
  function blank(rid, d) {
    return {
      rid: rid, fy: d.fy || "", accepted: d.accepted || "",
      name: "", st: "", expended: "", programs: [],
      findings: [], cap: "", mw: false, qc: false, repeat: false,
      stateAward: false, loaded: { general: false, awards: false, findings: false }
    };
  }

  function applyGeneral(r, g) {
    r.name = g.auditee_name || r.rid;
    r.st = g.auditee_state || "";
    r.fy = g.audit_year || r.fy;
    r.accepted = g.fac_accepted_date || r.accepted;
    r.expended = g.total_amount_expended
      ? Number(g.total_amount_expended).toLocaleString("en-US") : "";
    if (String(g.is_internal_control_material_weakness_disclosed || "").toUpperCase() === "YES") {
      r.mw = true;
    }
  }

  function applyAwards(r, rows) {
    var seen = {};
    rows.forEach(function (a) {
      r.stateAward = true;
      if (a.federal_program_name) seen[a.federal_program_name] = 1;
    });
    r.programs = Object.keys(seen).slice(0, 6);
  }

  // The API expands one finding into one row per award; collapse by
  // (report_id, finding reference) so counts are distinct findings, and OR
  // the sibling flags rather than trusting the first row.
  function applyFindings(r, rows) {
    var flagMap = {}, order = [];
    rows.forEach(function (f) {
      var ref = f.reference_number || "";
      var k = ref;
      if (!flagMap[k]) {
        flagMap[k] = { ref: ref, type: f.type_requirement || "", mw: false, qc: false, repeat: false };
        order.push(k);
      }
      var g = flagMap[k];
      if (Y(f.is_material_weakness)) g.mw = true;
      if (Y(f.is_questioned_costs)) g.qc = true;
      if (Y(f.is_repeat_finding)) g.repeat = true;
    });
    r.findings = order.map(function (k) { return flagMap[k]; });
    r.findings.forEach(function (g) {
      if (g.mw) r.mw = true;
      if (g.qc) r.qc = true;
      if (g.repeat) r.repeat = true;
    });
  }

  function applyText(r, rows) {
    var byRef = {};
    rows.forEach(function (t) { if (t.finding_text) byRef[t.finding_ref_number] = t.finding_text; });
    r.findings.forEach(function (g) { g.text = byRef[g.ref] || ""; });
  }
  function applyCap(r, rows) {
    var byRef = {};
    rows.forEach(function (c) { if (c.planned_action) byRef[c.finding_ref_number] = c.planned_action; });
    r.cap = byRef[r.findings.length ? r.findings[0].ref : ""] || "";
    r.capByRef = byRef;
  }

  // ---- rendering --------------------------------------------------------
  function flagsHtml(r) {
    var f = "";
    if (r.stateAward) f += '<span class="flag state">State Award</span>';
    if (r.mw) f += '<span class="flag mw">Material Weakness</span>';
    if (r.qc) f += '<span class="flag qc">Questioned Cost</span>';
    if (r.repeat) f += '<span class="flag qc">Repeat</span>';
    if (!f) f = '<span class="noflag">no flags</span>';
    return f;
  }

  function detailHtml(r) {
    if (!r.findings.length) return '<div class="nofind">No findings reported (clean)</div>';
    var first = r.findings[0];
    var out_ = '<div class="finding"><div class="fhead"><b>' + esc(r.findings.length) +
      " finding" + (r.findings.length === 1 ? "" : "s") +
      '</b>' + (first.ref ? "<span>" + esc(first.ref) + "</span>" : "") +
      (first.type ? '<span class="ftype">' + esc(first.type) + "</span>" : "") + "</div>" +
      '<div class="fsum">' + esc(first.text || "No finding text available.") + "</div></div>";
    if (r.cap) {
      out_ += '<div class="dlabel">Organization response / corrective action plan</div>' +
        '<div class="verbat">' + esc(r.cap) + "</div>";
    }
    return out_;
  }

  function cardHtml(r) {
    var progs = r.programs && r.programs.length
      ? '<div class="sabox">State programs: <b>' + esc(r.programs.join(" · ")) + "</b></div>" : "";
    var hasDetail = r.findings.length || r.cap;
    var toggle = hasDetail
      ? '<button class="fac-expand" data-rid="' + esc(r.rid) + '">Show finding detail</button>' +
        '<div class="fac-detail" id="detail-' + esc(r.rid) + '">' + detailHtml(r) + "</div>"
      : '<div class="nofind">No findings reported (clean)</div>';

    return '<article class="card sev-low fac-new-card" data-rid="' + esc(r.rid) + '">' +
      '<div class="chead"><span class="sev" style="background:#205493">New</span>' +
      '<div class="cinfo"><h2 class="cname">' + esc(r.name || r.rid) + "</h2>" +
      '<div class="csub">' + esc(r.rid) + " &middot; FY" + esc(r.fy) +
      (r.st ? " &middot; " + esc(r.st) : "") +
      (r.accepted ? " &middot; accepted " + esc(r.accepted) : "") +
      (r.expended ? " &middot; $" + esc(r.expended) + " expended" : "") + "</div></div>" +
      '<a class="pdflink" href="https://app.fac.gov/dissemination/report/pdf/' + esc(r.rid) +
      '" target="_blank" rel="noopener">PDF &#8599;</a></div>' +
      '<div class="cflags">' + flagsHtml(r) + "</div>" +
      progs + '<div class="findings-wrap">' + toggle + "</div>" +
      '<div class="cfoot"><span>new &mdash; pending local review</span></div>' +
      "</article>";
  }

  function render(records, notes) {
    if (!records.length) {
      out.innerHTML = '<div class="fac-new-empty">No new Department of State audits have been filed since this page was last rebuilt.</div>';
      return;
    }
    var html = '<h2 class="fac-new-h">New since this page was built (' + records.length + ")</h2>";
    html += '<p class="fac-new-note">These audits were filed with the Federal Audit Clearinghouse after this page was last rebuilt. Details are pulled live from the FAC API and shown with no language-model review yet &mdash; open the PDF for the full report. The nightly refresh folds them into the reviewed set.</p>';
    if (notes && notes.length) {
      html += '<p class="fac-new-warn">' + notes.map(esc).join(" &middot; ") + "</p>";
    }
    records.forEach(function (r) { html += cardHtml(r); });
    out.innerHTML = html;
  }

  function renderError(msg) {
    out.innerHTML = '<div class="fac-new-empty fac-new-err">' + esc(msg) + "</div>";
  }

  // A sub-query that fails must not sink the whole check.
  function settle(p) {
    return p.then(
      function (v) { return { ok: true, v: v }; },
      function (e) { return { ok: false, e: e }; }
    );
  }

  // ---- lazy drill-down --------------------------------------------------
  function expandCard(rid, btnEl) {
    var r = recGet(rid);
    var holder = document.getElementById("detail-" + rid);
    if (!holder) return;

    var need = [];
    if (!r.loaded.findings) need.push("findings");
    if (!r.loaded.text) need.push("text");
    if (!r.loaded.cap) need.push("cap");

    if (!need.length) {                       // fully cached: just toggle
      holder.innerHTML = detailHtml(r);
      holder.style.display = "";
      btnEl.textContent = "Hide finding detail";
      return;
    }

    btnEl.disabled = true;
    btnEl.textContent = "Loading detail…";
    var IN = "in.(" + rid + ")";
    var calls = {
      findings: apiAll("findings", { report_id: IN, select: "report_id,reference_number,is_material_weakness,is_questioned_costs,is_repeat_finding,type_requirement" }),
      text: apiAll("findings_text", { report_id: IN, select: "report_id,finding_ref_number,finding_text" }),
      cap: apiAll("corrective_action_plans", { report_id: IN, select: "report_id,finding_ref_number,planned_action" })
    };
    var wanted = need.map(function (k) { return settle(calls[k]); });
    Promise.all(wanted).then(function (parts) {
      need.forEach(function (k, i) {
        if (!parts[i].ok) return;
        var rows = parts[i].v.rows;
        if (k === "findings") applyFindings(r, rows);
        if (k === "text") applyText(r, rows);
        if (k === "cap") applyCap(r, rows);
        r.loaded[k] = true;
        // Raw rows go under a dedicated key — `r.findings` holds the
        // DERIVED (deduped) array, and overwriting it would corrupt the
        // record on the next cache read.
        cacheSet(rid, k + "_raw", rows);
      });
      saveCache();
      holder.innerHTML = detailHtml(r);
      holder.style.display = "";
      btnEl.textContent = "Hide finding detail";
      btnEl.disabled = false;
    }).catch(function (err) {
      btnEl.disabled = false;
      btnEl.textContent = "Retry detail";
      holder.innerHTML = '<div class="fac-new-empty fac-new-err">' +
        esc(err && err.message === "RATE_LIMIT"
          ? "Rate limit reached (10 requests/hour per address). Try again shortly."
          : "Could not load the finding detail: " + (err && err.message ? err.message : "network error")) +
        "</div>";
    });
  }

  document.addEventListener("click", function (ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest(".fac-expand") : null;
    if (!b) return;
    var rid = b.getAttribute("data-rid");
    var holder = document.getElementById("detail-" + rid);
    if (!holder) return;
    if (holder.style.display === "none") {
      holder.style.display = "";
      b.textContent = "Hide finding detail";
    } else {
      holder.style.display = "none";
      b.textContent = "Show finding detail";
    }
    if (!holder.dataset.loaded) {
      holder.dataset.loaded = "1";
      expandCard(rid, b);
    }
  });

  // ---- the main check ---------------------------------------------------
  btn.addEventListener("click", function () {
    btn.disabled = true;
    btn.classList.add("busy");
    setStatus("Checking the Federal Audit Clearinghouse for new audits…");
    out.innerHTML = "";

    // 1. discovery — which report_ids are new?
    apiAll("federal_awards", {
      federal_agency_prefix: "eq.19",
      fac_accepted_date: "gte." + LOOKBACK,
      select: "report_id,audit_year,fac_accepted_date"
    })
      .then(function (disc) {
        var seen = {}, discovered = [];
        disc.rows.forEach(function (x) {
          if (!x.report_id || seen[x.report_id]) return;
          seen[x.report_id] = 1;
          if (!KNOWN.has(x.report_id)) {
            discovered.push({
              rid: x.report_id,
              fy: x.audit_year || "",
              accepted: x.fac_accepted_date || ""
            });
          }
        });
        if (!discovered.length) {
          setStatus("Checked " + disc.rows.length + " award rows — nothing new.", "ok");
          render([], disc.truncated ? ["The lookup window was truncated; a very large backlog may hide older new filings."] : []);
          btn.disabled = false; btn.classList.remove("busy");
          return null;
        }
        setStatus("Found " + discovered.length + " new audit(s). Pulling details…");

        var ids = discovered.slice(0, MAX_DETAIL_IDS);
        var IN = "in.(" + ids.map(function (d) { return d.rid; }).join(",") + ")";
        var notes = [];
        if (discovered.length > MAX_DETAIL_IDS) {
          notes.push("Showing the first " + MAX_DETAIL_IDS + " of " + discovered.length + " new audits.");
        }
        if (disc.truncated) {
          notes.push("The lookup window was truncated; a very large backlog may hide older new filings.");
        }

        // Build the record shells (reusing cached parts where we have them).
        var recs = {};
        ids.forEach(function (d) {
          var rid = d.rid;
          var r = recGet(rid);
          r.rid = rid;
          r.fy = d.fy || r.fy;
          r.accepted = d.accepted || r.accepted;
          var cg = r.general;
          var ca = r.awards;
          var cf = r.findings_raw;
          if (cg) { applyGeneral(r, cg); r.loaded.general = true; }
          if (ca) { applyAwards(r, ca); r.loaded.awards = true; }
          if (cf) { applyFindings(r, cf); r.loaded.findings = true; }
          recs[rid] = r;
        });

        // 2-4. metadata + State lines + finding flags. Each sub-query is
        // allowed to fail on its own without sinking the check.
        return Promise.all([
          settle(apiAll("general", { report_id: IN, select: "report_id,auditee_name,audit_year,auditee_state,fac_accepted_date,is_internal_control_material_weakness_disclosed,total_amount_expended" })),
          settle(apiAll("federal_awards", { report_id: IN, federal_agency_prefix: "eq.19", select: "report_id,federal_program_name" })),
          settle(apiAll("findings", { report_id: IN, select: "report_id,reference_number,is_material_weakness,is_questioned_costs,is_repeat_finding,type_requirement" }))
        ]).then(function (parts) {
          var names = ["metadata", "State award lines", "finding flags"];
          parts.forEach(function (p, i) {
            if (!p.ok) notes.push("Could not load " + names[i] + " (" + (p.e && p.e.message ? p.e.message : "error") + ").");
            else if (p.v.truncated) notes.push(names[i] + " were truncated for very large audits.");
          });

          var gen = parts[0].ok ? parts[0].v.rows : [];
          var aw = parts[1].ok ? parts[1].v.rows : [];
          var fnd = parts[2].ok ? parts[2].v.rows : [];

          gen.forEach(function (g) {
            var r = recs[g.report_id];
            if (!r) return;
            applyGeneral(r, g);
            r.loaded.general = true;
            cacheSet(g.report_id, "general", g);
          });
          var byAw = {};
          aw.forEach(function (a) {
            byAw[a.report_id] = byAw[a.report_id] || [];
            byAw[a.report_id].push(a);
          });
          Object.keys(byAw).forEach(function (rid) {
            var r = recs[rid];
            if (!r) return;
            applyAwards(r, byAw[rid]);
            r.loaded.awards = true;
            cacheSet(rid, "awards", byAw[rid]);
          });
          var byF = {};
          fnd.forEach(function (f) {
            byF[f.report_id] = byF[f.report_id] || [];
            byF[f.report_id].push(f);
          });
          Object.keys(byF).forEach(function (rid) {
            var r = recs[rid];
            if (!r) return;
            applyFindings(r, byF[rid]);
            r.loaded.findings = true;
            // Raw rows under a dedicated key: `r.findings` is the DERIVED
            // (deduped) array and must not be overwritten by raw rows.
            cacheSet(rid, "findings_raw", byF[rid]);
          });

          var records = ids.map(function (d) { return recs[d.rid]; });
          setStatus("Checked the Clearinghouse — " + records.length + " new audit(s) found.", "ok");
          render(records, notes);
          btn.disabled = false; btn.classList.remove("busy");
        });
      })
      .catch(function (err) {
        btn.disabled = false; btn.classList.remove("busy");
        if (err && err.message === "RATE_LIMIT") {
          setStatus("The public demo key allows 10 requests per hour per address — try again shortly.", "err");
          renderError("Rate limit reached on the public FAC demo key (10 requests/hour per IP address). Try again in a little while.");
        } else {
          setStatus("Could not reach the Federal Audit Clearinghouse.", "err");
          renderError("Could not reach api.fac.gov: " + (err && err.message ? err.message : "network error"));
        }
      });
  });
})();
