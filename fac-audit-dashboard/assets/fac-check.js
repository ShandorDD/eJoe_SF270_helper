/* ============================================================================
   FAC "Check for new audits" — client-side re-check against the Federal
   Audit Clearinghouse API.

   Design notes (see skill document-review-pipeline):
   - Auth: DEMO_KEY. It is a PUBLIC, per-IP key (10 requests/hour per visitor
     IP), so shipping it in the page exposes no secret. The Captain's real key
     (1000 req/hr) stays server-side as a nightly GitHub Action secret.
   - CORS: api.fac.gov returns `access-control-allow-origin: *`, and passing
     the key as a QUERY PARAM (not the X-Api-Key header) means the browser
     sends a simple request — no preflight, no extra round trip.
   - Budget: the demo key allows ~10 calls/hour per address, so this makes a
     handful of calls: ONE discovery query, then at most 5 batched detail
     queries. Each is page-limited and the UI degrades gracefully (a single
     failed sub-query never loses the other results).
   - The State line is computed from the API's own award table
     (federal_agency_prefix = 19) — never from a model guess.
   ========================================================================== */
(function () {
  "use strict";

  var API = "https://api.fac.gov";
  var KEY = "DEMO_KEY";
  var MAX_DETAIL_IDS = 8;    // reports we pull details for in one click
  var DISCOVER_PAGES = 3;    // 1000 rows/page
  var DETAIL_PAGES = 2;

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

  // Page an endpoint until exhausted. PostgREST silently truncates if you
  // trust len(rows) alone, so we keep asking while a full page comes back.
  // `truncated` reports whether we stopped early (we tell the user).
  function apiAll(path, params, maxPages) {
    var rows = [], offset = 0, pages = 0, truncated = false;
    function step() {
      var p = Object.assign({}, params || {});
      p.offset = String(offset);
      return api(path, p).then(function (batch) {
        rows = rows.concat(batch);
        offset += batch.length;
        pages++;
        if (batch.length === 1000 && pages < maxPages) return step();
        if (batch.length === 1000 && pages >= maxPages) truncated = true;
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
    records.forEach(function (r) {
      var flags = "";
      if (r.stateAward) flags += '<span class="flag state">State Award</span>';
      if (r.mw) flags += '<span class="flag mw">Material Weakness</span>';
      if (r.qc) flags += '<span class="flag qc">Questioned Cost</span>';
      if (r.repeat) flags += '<span class="flag qc">Repeat</span>';
      if (!flags) flags = '<span class="noflag">no flags</span>';

      var findings = "";
      if (r.findings.length) {
        var first = r.findings[0];
        findings = '<div class="finding"><div class="fhead"><b>' +
          esc(r.findings.length) + " finding" + (r.findings.length === 1 ? "" : "s") +
          '</b>' + (first.ref ? "<span>" + esc(first.ref) + "</span>" : "") +
          (first.type ? '<span class="ftype">' + esc(first.type) + "</span>" : "") + "</div>" +
          '<div class="fsum">' + esc(first.text || "No finding text available.") + "</div></div>";
      } else {
        findings = '<div class="nofind">No findings reported (clean)</div>';
      }
      var cap = r.cap
        ? '<div class="dlabel">Organization response / corrective action plan</div>' +
          '<div class="verbat">' + esc(r.cap) + "</div>"
        : "";
      var progs = r.programs && r.programs.length
        ? '<div class="sabox">State programs: <b>' + esc(r.programs.join(" · ")) + "</b></div>"
        : "";

      html += '<article class="card sev-low fac-new-card" data-rid="' + esc(r.rid) + '">' +
        '<div class="chead"><span class="sev" style="background:#205493">New</span>' +
        '<div class="cinfo"><h2 class="cname">' + esc(r.name || r.rid) + "</h2>" +
        '<div class="csub">' + esc(r.rid) + " &middot; FY" + esc(r.fy) +
        (r.st ? " &middot; " + esc(r.st) : "") +
        (r.accepted ? " &middot; accepted " + esc(r.accepted) : "") +
        (r.expended ? " &middot; $" + esc(r.expended) + " expended" : "") + "</div></div>" +
        '<a class="pdflink" href="https://app.fac.gov/dissemination/report/pdf/' + esc(r.rid) +
        '" target="_blank" rel="noopener">PDF &#8599;</a></div>' +
        '<div class="cflags">' + flags + "</div>" +
        progs + '<div class="findings-wrap">' + findings + "</div>" + cap +
        '<div class="cfoot"><span>new &mdash; pending local review</span></div>' +
        "</article>";
    });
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

  btn.addEventListener("click", function () {
    btn.disabled = true;
    btn.classList.add("busy");
    setStatus("Checking the Federal Audit Clearinghouse for new audits…");
    out.innerHTML = "";

    apiAll("federal_awards", {
      federal_agency_prefix: "eq.19",
      fac_accepted_date: "gte." + LOOKBACK,
      select: "report_id,audit_year,fac_accepted_date"
    }, DISCOVER_PAGES)
      .then(function (disc) {
        var seen = {}, discovered = [];
        disc.rows.forEach(function (r) {
          if (!r.report_id || seen[r.report_id]) return;
          seen[r.report_id] = 1;
          if (!KNOWN.has(r.report_id)) {
            discovered.push({
              rid: r.report_id,
              fy: r.audit_year || "",
              accepted: r.fac_accepted_date || ""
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

        return Promise.all([
          settle(apiAll("general", { report_id: IN, select: "report_id,auditee_name,audit_year,auditee_state,fac_accepted_date,gaap_results,is_internal_control_material_weakness_disclosed,total_amount_expended" }, DETAIL_PAGES)),
          settle(apiAll("federal_awards", { report_id: IN, federal_agency_prefix: "eq.19", select: "report_id,federal_program_name" }, DETAIL_PAGES)),
          settle(apiAll("findings", { report_id: IN, select: "report_id,reference_number,is_material_weakness,is_questioned_costs,is_repeat_finding,type_requirement" }, DETAIL_PAGES)),
          settle(apiAll("findings_text", { report_id: IN, select: "report_id,finding_ref_number,finding_text" }, DETAIL_PAGES)),
          settle(apiAll("corrective_action_plans", { report_id: IN, select: "report_id,finding_ref_number,planned_action" }, DETAIL_PAGES))
        ]).then(function (parts) {
          var names = ["metadata", "State award lines", "finding flags", "finding text", "corrective action plans"];
          parts.forEach(function (p, i) {
            if (!p.ok) notes.push("Could not load " + names[i] + " (" + (p.e && p.e.message ? p.e.message : "error") + ").");
            else if (p.v.truncated) notes.push(names[i] + " were truncated for very large audits.");
          });
          var gen = parts[0].ok ? parts[0].v.rows : [];
          var aw = parts[1].ok ? parts[1].v.rows : [];
          var fnd = parts[2].ok ? parts[2].v.rows : [];
          var txt = parts[3].ok ? parts[3].v.rows : [];
          var cap = parts[4].ok ? parts[4].v.rows : [];

          var byId = {};
          ids.forEach(function (d) {
            byId[d.rid] = {
              rid: d.rid, fy: d.fy, accepted: d.accepted, name: "", st: "",
              expended: "", programs: [], findings: [], cap: "",
              mw: false, qc: false, repeat: false, stateAward: false
            };
          });

          gen.forEach(function (g) {
            var r = byId[g.report_id];
            if (!r) return;
            r.name = g.auditee_name || r.rid;
            r.st = g.auditee_state || "";
            r.fy = g.audit_year || r.fy;
            r.accepted = g.fac_accepted_date || r.accepted;
            r.expended = g.total_amount_expended
              ? Number(g.total_amount_expended).toLocaleString("en-US") : "";
            r.mw = String(g.is_internal_control_material_weakness_disclosed || "").toUpperCase() === "YES";
          });

          var progs = {};
          aw.forEach(function (a) {
            var r = byId[a.report_id];
            if (!r) return;
            r.stateAward = true;
            if (a.federal_program_name) {
              progs[a.report_id] = progs[a.report_id] || {};
              progs[a.report_id][a.federal_program_name] = 1;
            }
          });
          Object.keys(progs).forEach(function (rid) {
            if (byId[rid]) byId[rid].programs = Object.keys(progs[rid]).slice(0, 6);
          });

          // The API expands one finding into one row per award; collapse by
          // (report_id, finding reference) so counts are distinct findings.
          var flagMap = {}, order = [];
          fnd.forEach(function (f) {
            var r = byId[f.report_id];
            if (!r) return;
            var ref = f.reference_number || "";
            var k = f.report_id + "|" + ref;
            if (!flagMap[k]) {
              flagMap[k] = {
                report_id: f.report_id, ref: ref, type: f.type_requirement || "",
                mw: false, qc: false, repeat: false, text: "", cap: ""
              };
              order.push(k);
            }
            var g = flagMap[k];
            if (Y(f.is_material_weakness)) g.mw = true;
            if (Y(f.is_questioned_costs)) g.qc = true;
            if (Y(f.is_repeat_finding)) g.repeat = true;
          });
          txt.forEach(function (t) {
            var k = t.report_id + "|" + t.finding_ref_number;
            if (flagMap[k] && t.finding_text) flagMap[k].text = t.finding_text;
          });
          cap.forEach(function (c) {
            var k = c.report_id + "|" + c.finding_ref_number;
            if (flagMap[k] && c.planned_action && !flagMap[k].cap) flagMap[k].cap = c.planned_action;
          });
          order.forEach(function (k) {
            var g = flagMap[k], r = byId[g.report_id];
            if (!r) return;
            r.findings.push(g);
            if (g.mw) r.mw = true;
            if (g.qc) r.qc = true;
            if (g.repeat) r.repeat = true;
          });

          var records = ids.map(function (d) { return byId[d.rid]; });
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
