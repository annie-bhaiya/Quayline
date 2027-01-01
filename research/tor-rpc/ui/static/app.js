// presentation ui: every button calls the local server, which runs the real scripts
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const PATH_COLOR = { "Direct": "var(--s1)", "Through Tor": "var(--s2)", "Helios over Tor": "var(--s3)" };
let RES = null;

async function api(path) {
  const r = await fetch(path);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

async function busy(btn, out, fn, msg = "running…") {
  btn.disabled = true;
  out.innerHTML = `<div class="loading">${msg}</div>`;
  try { await fn(); } catch (e) { out.innerHTML = `<div class="res badc">${esc(e.message)}</div>`; }
  btn.disabled = false;
}

// ---------- tabs ----------
function showTab(name) {
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("on", t.id === name));
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
  history.replaceState(null, "", "#" + name);
}
document.querySelectorAll("#tabs button").forEach(b => b.onclick = () => showTab(b.dataset.tab));
const fromHash = () => { const h = location.hash.slice(1); if (h && $(h) && $(h).classList.contains("tab")) { showTab(h); requestAnimationFrame(() => scrollTo(0, 0)); } };
fromHash(); addEventListener("hashchange", fromHash);

// ---------- live status ----------
async function refreshStatus() {
  try {
    const s = await api("/api/status");
    const tor = s.isTor ? `<b class="on">Tor running</b>, exit ${esc(s.exitIp)}` : s.torPort ? `<b class="off">port 9050 open, not Tor</b>` : `<b class="off">Tor not running</b>`;
    const gw = s.gateway ? `<b class="on">gateway up</b> (${s.gateway.ok} ok, ${s.gateway.fail} failed)` : `<b class="off">gateway stopped</b>`;
    $("live").innerHTML = `${tor}<br>${gw}${s.helios ? ', <b class="on">Helios up</b>' : ""}`;
  } catch { $("live").textContent = "status unavailable"; }
}
refreshStatus(); setInterval(refreshStatus, 30000);

// ---------- 1: who am i ----------
$("whoBtn").onclick = () => busy($("whoBtn"), $("whoOut"), async () => {
  const w = await api("/api/whoami");
  const card = (title, x, torSide) => x.error
    ? `<div class="res"><h3>${title}</h3><p class="muted">${esc(x.error)}</p></div>`
    : `<div class="res ${x.isTor ? "okc" : "badc"}"><h3>${title}</h3><div class="big">${esc(x.ip)}</div>
       <p>${x.isTor ? "A Tor exit. The server cannot tell who we are." : "Our real address (last part hidden on screen). The server knows where we are."}</p>
       <p class="muted">IsTor: ${x.isTor} &nbsp; ${x.ms} ms</p></div>`;
  $("whoOut").innerHTML = card("Direct", w.direct) + card("Through Tor", w.tor, true);
}, "asking check.torproject.org…");

// ---------- 3A: dns leak ----------
$("dnsBtn").onclick = () => busy($("dnsBtn"), $("dnsOut"), async () => {
  const d = await api("/api/dnsleak");
  $("dnsOut").innerHTML = d.runs.map(r => {
    const saw = r.proxySaw[0] || {};
    const leak = saw.addr === "ip";
    const trace = r.connects ? `<details><summary>connections curl opened (strace)</summary><pre class="log">${esc(r.connects.lines.join("\n"))}</pre></details>` : "";
    return `<div class="res ${leak ? "badc" : "okc"}"><h3><code>${r.scheme}://</code></h3>
      <p>Proxy received: <code>${esc(saw.target || "nothing")}</code></p>
      <p class="${leak ? "bad" : "good"}">${leak ? "An IP: curl looked the name up itself, so the ISP's resolver saw which RPC we use." : "The name: the lookup happens at the proxy (at the Tor exit in real use). Nothing leaks locally."}</p>
      <p class="muted">answer: ${esc(r.answer)}</p>${trace}</div>`;
  }).join("");
}, "sending the request twice through the logging proxy…");

// ---------- 3B: fail closed ----------
$("fcBtn").onclick = () => busy($("fcBtn"), $("fcOut"), async () => {
  const d = await api("/api/failclosed");
  const passed = d.tests.filter(t => t.pass).length;
  $("fcOut").innerHTML = `<p class="${passed === d.tests.length ? "good" : "bad"}">${passed} of ${d.tests.length} passed</p>` +
    d.tests.map(t => `<div class="test"><div class="id">${t.id}</div>
      <div><b>${esc(t.title)}</b><br><span class="muted">expected: ${esc(t.expect)}</span>
      <details><summary>output</summary><pre class="log">${esc(t.output)}</pre></details></div>
      <div class="verdict ${t.pass ? "good" : "bad"}">${t.pass ? "PASS" : "FAIL"}</div></div>`).join("");
}, "starting the gateway in four bad situations (about 20 s)…");

// ---------- 3C: compare ----------
$("cmpBtn").onclick = () => busy($("cmpBtn"), $("cmpOut"), async () => {
  const d = await api("/api/compare?method=" + $("cmpMethod").value);
  let note = "";
  if (!d.gateway) note = `<p class="muted">The gateway is not running, so only the direct path is shown. Start it with <code>./lab.sh tor</code> then <code>./lab.sh gateway</code>.</p>`;
  $("cmpOut").innerHTML = note + `<table class="tbl"><thead><tr><th>Path</th><th>HTTP</th><th class="num">Time</th><th>Answer</th></tr></thead><tbody>` +
    d.rows.map(r => `<tr><td><b>${esc(r.path)}</b></td><td>${r.http}</td><td class="num">${r.ms ?? "-"} ms</td><td class="mono">${esc(r.answer)}</td></tr>`).join("") +
    `</tbody></table>`;
}, "sending…");

// ---------- 4: results ----------
function chart(rows) {
  const W = 1000, L = 230, R = 250, rowH = 40, top = 26;
  const H = top + rows.length * rowH + 10;
  const fast = rows.filter(r => r.endpoint === "PublicNode").map(r => r.p95 || r.median);
  const cap = Math.max(1500, ...fast) * 1.15;
  const x = v => L + Math.min(v, cap) / cap * (W - L - R);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Median and 95th percentile time per RPC call">`;
  const step = cap > 4000 ? 2000 : cap > 2000 ? 1000 : 500;
  for (let v = 0; v <= cap; v += step) s += `<line class="grid" x1="${x(v)}" x2="${x(v)}" y1="${top - 6}" y2="${H - 6}"/><text class="axis" x="${x(v)}" y="${top - 10}" text-anchor="middle">${v === 0 ? "0" : v / 1000 + " s"}</text>`;
  rows.forEach((r, i) => {
    const y = top + i * rowH, c = PATH_COLOR[r.path] || "var(--ink-3)";
    const conn = r.mode === "warm" ? "reused connection" : "new connection";
    const tip = `${r.path}, ${r.endpoint}, ${conn}<br>median ${r.median} ms, p95 ${r.p95} ms<br>${r.n} calls, ${r.failPct}% failed${r.errors ? "<br>" + esc(r.errors.slice(0, 90)) : ""}`;
    s += `<text class="rowlab" x="0" y="${y + 17}">${esc(r.path)}</text><text class="rowsub" x="0" y="${y + 33}">${esc(r.endpoint)}, ${conn}</text>`;
    if (r.median != null) {
      s += `<line x1="${x(r.median)}" x2="${x(r.p95)}" y1="${y + 14}" y2="${y + 14}" stroke="${c}" stroke-width="2"/>`;
      s += `<line x1="${x(r.p95)}" x2="${x(r.p95)}" y1="${y + 8}" y2="${y + 20}" stroke="${c}" stroke-width="2"/>`;
      s += `<rect class="bar" x="${L}" y="${y + 6}" width="${Math.max(4, x(r.median) - L)}" height="16" rx="4" fill="${c}"/>`;
      const over = r.p95 > cap ? `, p95 ${(r.p95 / 1000).toFixed(1)} s ›` : "";
      s += `<text class="val" x="${Math.min(x(r.p95), W - R) + 8}" y="${y + 18}">${r.median} ms${r.failPct ? `, ${r.failPct}% failed` : ""}${over}</text>`;
    }
    s += `<rect class="hit" x="0" y="${y}" width="${W}" height="${rowH}" data-tip="${esc(tip)}"/>`;
  });
  return s + "</svg>";
}

function renderResults(d) {
  const order = ["PublicNode|warm", "PublicNode|cold", "1RPC|warm", "1RPC|cold"];
  const paths = ["Direct", "Through Tor", "Helios over Tor"];
  const rows = [];
  order.forEach(k => paths.forEach(p => {
    const [ep, mode] = k.split("|");
    const r = d.bench.find(b => b.endpoint === ep && b.mode === mode && b.path === p);
    if (r) rows.push(r);
  }));
  const present = paths.filter(p => rows.some(r => r.path === p));
  $("legend").innerHTML = present.map(p => `<span><i style="background:${PATH_COLOR[p]}"></i>${p}</span>`).join("") +
    (present.length === 1 ? `<span class="muted">Tor and Helios bars appear here after ./lab.sh bench and ./lab.sh helios</span>` : "");
  $("chart").innerHTML = chart(rows);
  $("benchTable").innerHTML = `<table class="tbl"><thead><tr><th>Path</th><th>Server</th><th>Connection</th><th class="num">Calls</th><th class="num">Failed</th><th class="num">Median</th><th class="num">p95</th><th>Errors</th></tr></thead><tbody>` +
    rows.map(r => `<tr><td>${r.path}</td><td>${r.endpoint}</td><td>${r.mode === "warm" ? "reused" : "new"}</td><td class="num">${r.n}</td><td class="num">${r.failPct}%</td><td class="num">${r.median ?? "-"} ms</td><td class="num">${r.p95 ?? "-"} ms</td><td class="muted">${esc(r.errors.slice(0, 80))}</td></tr>`).join("") + `</tbody></table>`;

  // survey (stored)
  const torKeys = Object.keys(d.probe).filter(k => k.startsWith("torProbe"));
  let sv = `<p class="hint">Saved run of the two servers that work without an account (direct, 14 Nov). The other six we tried need a key, are paid-only or are gone: press Check now to see all eight.</p>` + surveyTable(d.probe.direct.map(r => ({
    endpoint: r.endpoint.replace("https://", ""), ok: +r.ok > 0, ms: r.medianMs, getProof: r.getProof === "yes", cloudflare: r.cloudflare === "yes", note: r.lastError })));
  if (torKeys.length) sv += `<h3>Through Tor (${torKeys.length} circuits)</h3>` + torKeys.map(k => `<p class="muted">${k}</p>` + surveyTable(d.probe[k].map(r => ({
    endpoint: r.endpoint.replace("https://", ""), ok: +r.ok > 0, ms: r.medianMs, getProof: r.getProof === "yes", cloudflare: r.cloudflare === "yes", note: r.lastError })))).join("");
  $("surveyOut").innerHTML = sv;

  // helios / anvil
  const t = [];
  if (d["heliosSync.txt"]) t.push(`<h3>Helios through Tor</h3><p><b>Synced:</b> ${esc(d["heliosSync.txt"].split(":")[0])}, checkpoint fetched and beacon chain followed over Tor, no connection outside the gateway.</p>
    <p><b>Verified reads failed:</b> Helios checks a block or two behind the newest one, and the free servers refuse proofs for any block but the newest (PublicNode error 4444 "exceeds maximum proof window"; 1RPC is also rate-limited per Tor exit). This happens without Tor too. Helios needs a keyed provider (e.g. Alchemy) or our own node.</p>`);
  if (d.heliosUpstream) t.push(`<p class="muted">Helios upstream calls: ${Object.entries(d.heliosUpstream.methods).map(([m, n]) => `${esc(m)} ×${n}`).join(", ")}</p>`);
  if (d.anvilRun) t.push(`<h3>Anvil through Tor</h3><pre class="log">${esc(d.anvilRun)}</pre>`);
  if (d.anvilUpstream) t.push(`<p><b>Anvil:</b> a local test payment made ${d.anvilUpstream.calls} upstream calls: ${Object.entries(d.anvilUpstream.methods).map(([m, n]) => `${esc(m)} ×${n}`).join(", ")}.</p>
    <p>Addresses the RPC learned from a payment that was never sent:</p><pre class="log">${esc(d.anvilUpstream.addresses.join("\n"))}</pre>`);
  if (d["infuraTorNoKey.txt"]) t.push(`<h3>Infura through Tor</h3><p>Answer: <code>${esc(d["infuraTorNoKey.txt"].trim())}</code>, the same as without Tor. Infura does not block Tor exits; it only needs a project key (which then identifies us).</p>`);
  if (d["gatewayRealTor.log"]) t.push(`<h3>Gateway through real Tor</h3><pre class="log">${esc(d["gatewayRealTor.log"].trim())}</pre>`);
  $("toolsOut").innerHTML = t.length ? t.join("") : `<p class="muted">Not run yet. These need Tor: <code>./lab.sh helios</code>, <code>./lab.sh anvil</code>, <code>./lab.sh probe</code>. Results appear here automatically.</p>`;
  renderStatus(d);
}

function surveyTable(rows) {
  return `<table class="tbl"><thead><tr><th>Server</th><th>Works without an account</th><th class="num">Time</th><th>Proofs (Helios)</th><th>Cloudflare</th><th>Note</th></tr></thead><tbody>` +
    rows.map(r => `<tr><td class="mono">${esc(r.endpoint)}</td><td class="${r.ok ? "good" : "bad"}">${r.ok ? "yes" : "no"}</td><td class="num">${r.ok && r.ms ? r.ms + " ms" : "-"}</td><td>${r.ok ? (r.getProof ? "yes" : "no") : "-"}</td><td>${r.cloudflare ? "yes" : "no"}</td><td class="muted">${esc((r.note || "").slice(0, 70))}</td></tr>`).join("") + `</tbody></table>`;
}

function renderStatus(d) {
  const has = f => d.files.includes(f);
  const anyTorProbe = d.files.some(f => f.startsWith("torProbe"));
  const items = [
    ["Research Tor and onion routing", true],
    ["Tor set up (user level, no root)", anyTorProbe, "./lab.sh tor"],
    ["RPC routed through Tor, DNS included (gateway)", true],
    ["Fail-closed behaviour, tested", true],
    ["Benchmark direct", has("benchDirect_publicnode_summary.csv")],
    ["Benchmark through Tor", has("benchTor_summary.csv"), "./lab.sh bench"],
    ["Helios compared over Tor", has("helios_publicnode"), "./lab.sh helios"],
    ["Anvil fork traffic through Tor", has("anvil.upstream.log"), "./lab.sh anvil"],
    ["Median, p95, failure rate", true],
    ["Infura from Tor exits", has("infuraTorNoKey.txt"), "./lab.sh probe"],
  ];
  $("p1").innerHTML = `<tbody>` + items.map(([t, ok, cmd]) => `<tr><td>${t}</td><td class="${ok ? "good" : "muted"}">${ok ? "Done" : "Next: <code>" + cmd + "</code>"}</td></tr>`).join("") + `</tbody>`;
}

async function loadResults() {
  try { RES = await api("/api/results"); renderResults(RES); } catch (e) { $("chart").textContent = "could not load results: " + e.message; }
}
loadResults();

// tooltip
const tip = $("tip");
document.addEventListener("mousemove", e => {
  const t = e.target.closest && e.target.closest("[data-tip]");
  if (!t) { tip.style.display = "none"; return; }
  tip.innerHTML = t.dataset.tip;
  tip.style.display = "block";
  tip.style.left = Math.min(e.clientX + 14, innerWidth - 330) + "px";
  tip.style.top = (e.clientY + 14) + "px";
});

// live survey
for (const [id, tor] of [["svDirect", 0], ["svTor", 1]]) {
  $(id).onclick = () => busy($(id), $("surveyOut"), async () => {
    const d = await api("/api/survey?tor=" + tor);
    if (d.error) throw new Error(d.error);
    $("surveyOut").innerHTML = `<p class="hint">Live, ${tor ? "through Tor" : "direct"}, just now.</p>` + surveyTable(d.rows);
  }, `checking 8 servers ${tor ? "through Tor" : "directly"}…`);
}
