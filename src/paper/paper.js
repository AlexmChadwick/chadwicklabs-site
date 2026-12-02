// Renders /paper from a JSON feed. No libraries. All data goes in through
// textContent or SVG attributes, never innerHTML.
(function () {
  "use strict";

  // Set this to the deployed Worker, e.g. "https://paper-proxy.example.workers.dev/paper.json".
  // Left empty, the page reads only the committed snapshot below.
  var PAPER_API = "https://paper-proxy.chadwicklabs.workers.dev/paper.json";
  var SNAPSHOT = "/data/paper.json";
  var TZ = "America/New_York";
  var NS = "http://www.w3.org/2000/svg";
  var STALE_MS = 3 * 3600 * 1000;
  var VERY_OLD_MS = 3 * 24 * 3600 * 1000;
  var ROWS = 20;
  var SKIP = {
    incomplete_fills: "Win rate omitted: the fill history is incomplete",
    unknown_side: "Win rate omitted: an order had an unknown side",
    expired_option: "Win rate omitted: an option position outlived its expiry",
    unmatched: "Win rate omitted: a sale had no matching buy",
    break_even_only: "No winning or losing closes, only break-evens"
  };

  var $ = function (id) { return document.getElementById(id); };
  var usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  var usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" });
  var dayYearFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });
  var timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  var asOfFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

  function pct(n, signed) {
    var s = Math.abs(n).toFixed(2) + "%";
    if (n < 0) return "-" + s;
    return (signed && n > 0 ? "+" : "") + s;
  }
  function num(n) {
    return Number.isInteger(n) ? String(n) : String(+n.toFixed(4));
  }
  function ago(ms) {
    var m = Math.round(ms / 60000);
    if (m < 2) return "just now";
    if (m < 90) return m + " minutes ago";
    var h = Math.round(m / 60);
    if (h < 36) return h + " hours ago";
    return Math.round(h / 24) + " days ago";
  }
  // Option symbols look like TSM261113C00420000.
  function label(sym) {
    var m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(sym);
    if (!m) return sym;
    var d = new Date(Date.UTC(2000 + +m[2], +m[3] - 1, +m[4], 12));
    var when = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(d);
    return m[1] + " " + when + " $" + +(+m[6] / 1000).toFixed(2) + (m[5] === "C" ? " call" : " put");
  }

  function valid(d) {
    if (!d || d.version !== 1 || !Array.isArray(d.curve) || d.curve.length < 2 || !Array.isArray(d.trades) || !d.stats) return false;
    if (!isFinite(d.equity) || d.equity === null || !isFinite(Date.parse(d.asOf))) return false;
    return d.curve.every(function (p) { return Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]); });
  }

  function getJSON(url, ms) {
    var ctl = "AbortController" in window ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, ms) : null;
    return fetch(url, { signal: ctl ? ctl.signal : undefined, headers: { Accept: "application/json" } })
      .then(function (r) { if (!r.ok) throw new Error("status " + r.status); return r.json(); })
      .then(function (d) { if (!valid(d)) throw new Error("bad data"); return d; })
      .finally(function () { if (timer) clearTimeout(timer); });
  }

  function load() {
    var snap = function () { return getJSON(SNAPSHOT, 8000).then(function (d) { return { data: d, live: false }; }); };
    if (!PAPER_API) return snap();
    return getJSON(PAPER_API, 8000).then(function (d) { return { data: d, live: true }; }, snap);
  }

  function setStat(id, text, cls) {
    var el = $(id);
    el.textContent = text;
    el.classList.remove("is-gain", "is-loss");
    if (cls) el.classList.add(cls);
  }

  function renderStats(d) {
    var s = d.stats;
    $("stats").setAttribute("aria-busy", "false");
    setStat("s-equity", usd0.format(d.equity));
    $("s-equity-sub").textContent = "Started at " + usd0.format(d.startEquity);
    setStat("s-return", pct(s.totalReturnPct, true), s.totalReturnPct > 0 ? "is-gain" : s.totalReturnPct < 0 ? "is-loss" : "");
    $("s-return-sub").textContent = "Since " + dayYearFmt.format(new Date(d.startDate + "T12:00:00Z"));
    setStat("s-dd", s.maxDrawdownPct > 0 ? "-" + s.maxDrawdownPct.toFixed(2) + "%" : "0.00%", s.maxDrawdownPct > 0 ? "is-loss" : "");
    if (s.winRatePct == null) {
      setStat("s-win", "n/a");
      $("s-win-sub").textContent = SKIP[s.winRateSkip] || "Not enough closed trades";
    } else {
      setStat("s-win", s.winRatePct.toFixed(1) + "%");
      var sub = s.wins + " wins, " + s.losses + " losses";
      if (s.evens) sub += ", " + s.evens + " break-even";
      $("s-win-sub").textContent = sub + ", FIFO";
    }
  }

  function renderStatus(d) {
    var asOf = new Date(d.asOf);
    var age = Date.now() - asOf.getTime();
    var el = $("status");
    var t = "As of " + asOfFmt.format(asOf) + " ET (" + ago(age) + ").";
    if (age > VERY_OLD_MS) t += " This data is out of date.";
    else if (age > STALE_MS) t += " This snapshot is older than the usual refresh cadence.";
    el.textContent = t;
    el.classList.toggle("is-warn", age > STALE_MS);
  }

  function renderTrades(d) {
    var body = $("trades-body");
    var btn = $("trades-more");
    var all = d.trades;
    var shown = 0;
    function add(n) {
      var frag = document.createDocumentFragment();
      for (var i = shown; i < Math.min(shown + n, all.length); i++) {
        var t = all[i];
        var tr = document.createElement("tr");
        var c1 = document.createElement("td");
        var tm = document.createElement("time");
        tm.setAttribute("datetime", t.t);
        tm.textContent = timeFmt.format(new Date(t.t));
        c1.appendChild(tm);
        var c2 = document.createElement("td");
        c2.className = "sym";
        c2.textContent = label(t.s);
        var c3 = document.createElement("td");
        var tag = document.createElement("span");
        var side = t.d === "sell" ? "sell" : t.d === "buy" ? "buy" : "unknown";
        tag.className = "side" + (side === "unknown" ? "" : " side--" + side);
        tag.textContent = side === "sell" ? "Sell" : side === "buy" ? "Buy" : "Unknown";
        c3.appendChild(tag);
        var c4 = document.createElement("td");
        c4.className = "num";
        c4.textContent = num(t.q);
        var c5 = document.createElement("td");
        c5.className = "num";
        c5.textContent = usd2.format(t.p);
        tr.append(c1, c2, c3, c4, c5);
        frag.appendChild(tr);
      }
      shown = Math.min(shown + n, all.length);
      body.appendChild(frag);
      btn.hidden = shown >= all.length;
      btn.textContent = "Show all " + all.length + " trades";
    }
    body.textContent = "";
    add(ROWS);
    btn.onclick = function () { add(all.length); btn.hidden = true; markOverflow(); };
    $("trades-note").textContent = all.length + " trades from " + d.stats.fillCount + " fills, newest first";
  }


  function markOverflow() {
    document.querySelectorAll(".table-scroll").forEach(function (el) {
      el.classList.toggle("is-overflow", el.scrollWidth > el.clientWidth + 1);
    });
  }

  function el(name, attrs) {
    var e = document.createElementNS(NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  function pointLabel(d, i) {
    var p = d.curve[i];
    var when;
    if (i === 0) when = "Start";
    else if (i === d.curve.length - 1) when = asOfFmt.format(new Date(d.asOf));
    else when = dayFmt.format(new Date(p[0] * 1000)) + " close";
    var diff = (p[1] / d.startEquity - 1) * 100;
    return when + ": " + usd2.format(p[1]) + " (" + pct(diff, true) + " vs start)";
  }

  var chartState = null;

  function renderChart(d) {
    var box = $("chart");
    var w = Math.max(280, Math.floor(box.clientWidth));
    var h = Math.round(Math.min(380, Math.max(230, w * 0.42)));
    var m = { t: 14, r: 14, b: 26, l: w < 480 ? 44 : 54 };
    var pts = d.curve;
    var xs = pts.map(function (p) { return p[0]; });
    var ys = pts.map(function (p) { return p[1]; });
    var x0 = xs[0], x1 = xs[xs.length - 1];
    var lo = Math.min.apply(null, ys.concat(d.startEquity));
    var hi = Math.max.apply(null, ys.concat(d.startEquity));
    var step = (hi - lo) > 20000 ? 5000 : 2500;
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    var X = function (t) { return m.l + ((t - x0) / (x1 - x0 || 1)) * (w - m.l - m.r); };
    var Y = function (v) { return m.t + (1 - (v - lo) / (hi - lo || 1)) * (h - m.t - m.b); };

    var svg = el("svg", { viewBox: "0 0 " + w + " " + h, width: w, height: h, tabindex: "0", role: "group" });
    var lowest = Math.min.apply(null, ys), highest = Math.max.apply(null, ys);
    svg.setAttribute("aria-label", "Equity curve from " + usd0.format(ys[0]) + " to " + usd0.format(ys[ys.length - 1]) +
      ". Low " + usd0.format(lowest) + ", high " + usd0.format(highest) + ". Use the left and right arrow keys to read each day.");

    for (var v = lo; v <= hi; v += step) {
      svg.appendChild(el("line", { class: "chart__grid", x1: m.l, x2: w - m.r, y1: Y(v), y2: Y(v) }));
      var tl = el("text", { class: "chart__tick", x: m.l - 6, y: Y(v) + 4, "text-anchor": "end" });
      tl.textContent = "$" + v / 1000 + "k";
      svg.appendChild(tl);
    }
    svg.appendChild(el("line", { class: "chart__base", x1: m.l, x2: w - m.r, y1: Y(d.startEquity), y2: Y(d.startEquity) }));

    // X ticks. The first label is always startDate so a 20:00 ET daily stamp
    // cannot show the calendar day before the account start.
    var mfmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" });
    var startDate = new Date(d.startDate + "T12:00:00Z");
    var startLabel = mfmt.format(startDate);
    var wanted = w < 480 ? 3 : 5;
    var seen = {};
    seen[startLabel] = 1;
    var first = el("text", { class: "chart__tick", x: X(x0), y: h - 6, "text-anchor": "start" });
    first.textContent = startLabel;
    svg.appendChild(first);
    for (var k = 1; k < wanted; k++) {
      var t = x0 + ((x1 - x0) * k) / (wanted - 1);
      var lab = k === wanted - 1 ? mfmt.format(new Date(x1 * 1000)) : mfmt.format(new Date(t * 1000));
      if (k !== wanted - 1) {
        var labDay = new Date(t * 1000);
        // Skip any interpolated tick that would read as a day before startDate.
        var startMs = Date.parse(d.startDate + "T00:00:00-05:00");
        if (labDay.getTime() < startMs) continue;
        if (mfmt.format(labDay) === startLabel) continue;
      }
      if (seen[lab]) continue;
      seen[lab] = 1;
      var anchor = k === wanted - 1 ? "end" : "middle";
      var xt = el("text", { class: "chart__tick", x: X(t), y: h - 6, "text-anchor": anchor });
      xt.textContent = lab;
      svg.appendChild(xt);
    }

    var line = "M" + pts.map(function (p) { return X(p[0]).toFixed(1) + " " + Y(p[1]).toFixed(1); }).join(" L");
    svg.appendChild(el("path", { class: "chart__area", d: line + " L" + X(x1).toFixed(1) + " " + (h - m.b) + " L" + X(x0).toFixed(1) + " " + (h - m.b) + " Z" }));
    svg.appendChild(el("path", { class: "chart__line", d: line, pathLength: "1" }));
    svg.appendChild(el("circle", { class: "chart__end", cx: X(x1), cy: Y(ys[ys.length - 1]), r: 4 }));

    var cursor = el("line", { class: "chart__cursor", y1: m.t, y2: h - m.b, visibility: "hidden" });
    var dot = el("circle", { class: "chart__dot", r: 5, visibility: "hidden" });
    svg.appendChild(cursor);
    svg.appendChild(dot);

    var read = $("chart-read");
    function show(i) {
      i = Math.max(0, Math.min(pts.length - 1, i));
      chartState.idx = i;
      var cx = X(pts[i][0]);
      cursor.setAttribute("x1", cx); cursor.setAttribute("x2", cx);
      dot.setAttribute("cx", cx); dot.setAttribute("cy", Y(pts[i][1]));
      cursor.setAttribute("visibility", "visible"); dot.setAttribute("visibility", "visible");
      read.textContent = pointLabel(d, i);
    }
    function nearest(clientX) {
      var r = svg.getBoundingClientRect();
      var t = x0 + ((clientX - r.left) / r.width * w - m.l) / (w - m.l - m.r) * (x1 - x0);
      var best = 0, bd = Infinity;
      for (var i = 0; i < pts.length; i++) {
        var dd = Math.abs(pts[i][0] - t);
        if (dd < bd) { bd = dd; best = i; }
      }
      return best;
    }
    chartState = { idx: pts.length - 1 };
    svg.addEventListener("pointermove", function (e) { show(nearest(e.clientX)); });
    svg.addEventListener("pointerdown", function (e) { show(nearest(e.clientX)); });
    svg.addEventListener("keydown", function (e) {
      var i = chartState.idx;
      if (e.key === "ArrowLeft") i -= 1;
      else if (e.key === "ArrowRight") i += 1;
      else if (e.key === "Home") i = 0;
      else if (e.key === "End") i = pts.length - 1;
      else return;
      e.preventDefault();
      read.setAttribute("aria-live", "polite");
      show(i);
    });

    box.textContent = "";
    box.appendChild(svg);
    read.textContent = pointLabel(d, pts.length - 1);
    $("chart-note").textContent = "Daily closes, then the as-of time";
    var capText = $("chart-cap-text");
    if (capText) capText.textContent = "Dashed line is the " + usd0.format(d.startEquity) + " starting balance.";
    var alt = $("chart-alt-body");
    if (alt) {
      alt.textContent = "";
      for (var r = 0; r < pts.length; r++) {
        var tr = document.createElement("tr");
        var td1 = document.createElement("td");
        var when = r === 0 ? "Start" : r === pts.length - 1 ? asOfFmt.format(new Date(d.asOf)) : dayFmt.format(new Date(pts[r][0] * 1000)) + " close";
        td1.textContent = when;
        var td2 = document.createElement("td");
        td2.className = "num";
        td2.textContent = usd2.format(pts[r][1]);
        tr.append(td1, td2);
        alt.appendChild(tr);
      }
    }
  }

  function showError() {
    $("stats").setAttribute("aria-busy", "false");
    $("status").textContent = "The numbers could not be loaded. Try again in a few minutes.";
    $("status").classList.add("is-warn");
    ["s-equity", "s-return", "s-dd", "s-win"].forEach(function (id) { $(id).textContent = "n/a"; });
    $("chart").textContent = "";
    var p = document.createElement("p");
    p.className = "chart__empty mono";
    p.textContent = "No data to draw.";
    $("chart").appendChild(p);
    $("trades-note").textContent = "No data";
  }

  function start() {
    load().then(function (r) {
      var d = r.data;
      renderStatus(d);
      renderStats(d);
      renderTrades(d);
      renderChart(d);
      markOverflow();
      var raf = 0, lastW = $("chart").clientWidth;
      window.addEventListener("resize", function () {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(function () {
          var w = $("chart").clientWidth;
          if (w !== lastW) { lastW = w; renderChart(d); markOverflow(); }
        });
      });
    }, showError);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
