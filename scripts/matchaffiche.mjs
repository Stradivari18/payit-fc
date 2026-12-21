// Matchaffiche op Instagram: zet op de dag van een match de affiche met de selectie als story.
// Draait elk uur in de voormiddag via GitHub Actions (.github/workflows/matchaffiche.yml).
//
// Op de matchdag:
//   vanaf 09:00  maakt de affiche (scripts/affiche/make_affiche.py) en mailt ze ter controle;
//   vanaf 12:00  maakt ze opnieuw (een late wijziging in de selectie komt er dus nog in) en post ze als story.
// Niet posten? Actions → "Matchaffiche" → Run workflow → stap "niet posten" (vóór 12:00).
//
// Gebruik:
//   node scripts/matchaffiche.mjs                 normale werking (zie hierboven)
//   node scripts/matchaffiche.mjs --plan          zegt alleen of er vandaag iets te doen is (voor de workflow)
//   node scripts/matchaffiche.mjs --stap=stop     vandaag niet posten
//   node scripts/matchaffiche.mjs --stap=voorbeeld  affiche nu maken en mailen, zonder te posten
//   node scripts/matchaffiche.mjs --stap=koppeling  controleert alleen de Instagram-koppeling
//   node scripts/matchaffiche.mjs --stap=test --datum=2026-12-21 --key="PAYIT FC|FC de Ondank" --spelers="A. Denijs,R. Verhamme"
//                                                 lokaal: affiche maken zonder database, mail of Instagram
// Secrets: SYNC_SECRET (database), RESEND_API_KEY + MAIL_TO (mail), IG_TOKEN (eerste Instagram-sleutel;
// daarna bewaart en vernieuwt de database ze zelf).
process.env.TZ = "Europe/Brussels";

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AFFICHE = ROOT + "scripts/affiche/";
const REPO = "jeanlouisvandewalle/payit-fc";
const IG = "https://graph.instagram.com/v27.0";
const UUR_VOORBEELD = 9, UUR_POSTEN = 12;
const { SYNC_SECRET, RESEND_API_KEY, MAIL_TO, IG_TOKEN, GITHUB_OUTPUT } = process.env;

const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}`)); return a ? (a.split("=")[1] ?? true) : null; };
const STAP = arg("stap") || "auto", PLAN = !!arg("plan");
const laad = (src, naam) => { const ctx = vm.createContext({ window: {} }); vm.runInContext(src, ctx); return ctx.window[naam]; };
const sleutel = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const waarschuw = (msg) => console.log(`::warning::${msg}`);
const wacht = (ms) => new Promise((r) => setTimeout(r, ms));
const zet = (k, v) => { if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `${k}=${v}\n`); };

const D = laad(readFileSync(ROOT + "js/data.js", "utf8"), "PAYIT");
const CFG = laad(readFileSync(ROOT + "js/selectie-config.js", "utf8"), "PAYIT_SELECTIE");
const CLUB = D.club.naam;
const wijZijn = (naam) => sleutel(naam) === sleutel(CLUB);

/* ---------- database ---------- */
async function rpc(fn, args) {
  if (!SYNC_SECRET) throw new Error("SYNC_SECRET ontbreekt");
  const r = await fetch(CFG.url.replace(/\/$/, "") + "/rest/v1/rpc/" + fn, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: CFG.key, Authorization: "Bearer " + CFG.key },
    body: JSON.stringify({ p_secret: SYNC_SECRET, ...args })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${fn}: ${(j && j.message) || `HTTP ${r.status}`}`);
  return j;
}
const bewaar = (notice) => rpc("sel_cron", { p_notice: notice });

/* ---------- mail ---------- */
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
async function mail(onderwerp, regels, bijlage) {
  if (!RESEND_API_KEY || !MAIL_TO) { waarschuw(`Geen mail verstuurd (RESEND_API_KEY of MAIL_TO ontbreekt): ${onderwerp}`); return false; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({
      from: "PAYIT FC <onboarding@resend.dev>", to: [MAIL_TO], subject: onderwerp,
      text: regels.join("\n\n"),
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#061522">${regels.map((l) => `<p>${esc(l)}</p>`).join("")}</div>`,
      attachments: bijlage ? [{ filename: bijlage.split("/").pop(), content: readFileSync(bijlage).toString("base64") }] : undefined
    })
  });
  if (!r.ok) { waarschuw(`Mail mislukt (${r.status}): ${await r.text()}`); return false; }
  console.log(`Mail verstuurd: ${onderwerp}`);
  return true;
}
const NIET_POSTEN = `Niet posten? Ga vóór ${UUR_POSTEN}:00 naar https://github.com/${REPO}/actions/workflows/matchaffiche.yml → Run workflow → kies "niet posten". ` +
  "Iets aanpassen in de selectie kan gewoon op het dashboard: om 12:00 wordt de affiche opnieuw gemaakt.";

/* ---------- Instagram ---------- */
async function ig(pad, params = {}, methode = "GET", token) {
  const q = new URLSearchParams({ ...params, access_token: token });
  const r = await fetch(`${IG}${pad}${methode === "GET" ? "?" + q : ""}`, methode === "GET" ? {} : { method: methode, body: q });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Instagram ${pad}: ${(j.error && j.error.message) || `HTTP ${r.status}`}`);
  return j;
}
// sleutel uit de database (of de eerste keer uit het secret IG_TOKEN); wekelijks vernieuwd, want ze vervalt na 60 dagen
async function igToken() {
  const db = await rpc("sel_ig_token", {});
  let token = db.token || IG_TOKEN, at = db.token ? Date.parse(db.at) : 0;
  if (!token) throw new Error("Geen Instagram-sleutel: zet het secret IG_TOKEN (zie README).");
  if (Date.now() - at > 7 * 864e5) {
    try {
      const r = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`);
      const j = await r.json();
      if (!r.ok || !j.access_token) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
      token = j.access_token;
      await rpc("sel_ig_token", { p_token: token });
      console.log(`Instagram-sleutel vernieuwd (geldig tot ${new Date(Date.now() + j.expires_in * 1000).toLocaleDateString("nl-BE")}).`);
    } catch (e) {
      // een gloednieuwe sleutel (< 24 uur) kan nog niet vernieuwd worden: dan bewaren we ze zoals ze is
      if (!db.token) await rpc("sel_ig_token", { p_token: token });
      waarschuw(`Instagram-sleutel niet vernieuwd: ${e.message}`);
    }
  }
  return token;
}
async function postStory(url) {
  const token = await igToken();
  const me = await ig("/me", { fields: "user_id,username" }, "GET", token);
  const c = await ig(`/${me.user_id}/media`, { image_url: url, media_type: "STORIES" }, "POST", token);
  for (let i = 0; ; i++) {
    const s = await ig(`/${c.id}`, { fields: "status_code" }, "GET", token);
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED" || i >= 20) throw new Error(`Instagram verwerkte de affiche niet (status ${s.status_code}).`);
    await wacht(15000);
  }
  const p = await ig(`/${me.user_id}/media_publish`, { creation_id: c.id }, "POST", token);
  return { id: p.id, user: me.username };
}

/* ---------- affiche ---------- */
// speeldag = plaats van de match in de kalender op datum (een verplaatste match schuift dus mee op)
function speeldag(key) {
  const lijst = D.wedstrijden.filter((w) => (wijZijn(w.thuis) || wijZijn(w.uit)) && !w.uitgesteld && w.datum)
    .sort((a, b) => (a.datum + (a.uur || "")).localeCompare(b.datum + (b.uur || "")));
  const i = lijst.findIndex((w) => sleutel(`${w.thuis}|${w.uit}`) === sleutel(key));
  if (i < 0) throw new Error(`Match ${key} niet gevonden in js/data.js`);
  return i + 1;
}
function maak(m, spelers) {
  const k = new Date(m.kickoff);
  const tegen = wijZijn(m.home) ? m.away : m.home;
  const logo = slug(tegen);
  if (!existsSync(`${AFFICHE}logos/${logo}.png`)) throw new Error(`Geen logo voor ${tegen}: leg scripts/affiche/logos/${logo}.png klaar.`);
  if (!spelers.length || spelers.length > 8) throw new Error(`Selectie heeft ${spelers.length} spelers; de affiche heeft plaats voor 1 tot 8.`);
  const json = {
    speeldag: speeldag(m.key),
    datum: new Intl.DateTimeFormat("nl-BE", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(k),
    uur: k.toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit" }),
    locatie: m.place || "",
    logo, spelers
  };
  mkdirSync(ROOT + "affiches", { recursive: true });
  const uit = `affiches/${k.toLocaleDateString("sv-SE")}-${logo}.jpg`;
  const tmp = `${tmpdir()}/match-${Date.now()}.json`;
  writeFileSync(tmp, JSON.stringify(json));
  execFileSync(process.platform === "win32" ? "python" : "python3", [AFFICHE + "make_affiche.py", tmp, ROOT + uit], { stdio: "inherit" });
  return { pad: ROOT + uit, rel: uit, json };
}
const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
function publiceer(rel) {
  git("config", "user.name", "github-actions[bot]");
  git("config", "user.email", "41898702+github-actions[bot]@users.noreply.github.com");
  git("add", "--", rel);
  if (git("status", "--porcelain", "--", rel)) git("commit", "-m", `Matchaffiche ${rel.split("/").pop()}`);
  git("pull", "--rebase", "--autostash");
  git("push");
  return `https://raw.githubusercontent.com/${REPO}/${git("rev-parse", "HEAD")}/${rel}`;
}

/* ---------- hoofdprogramma ---------- */
async function main() {
  if (STAP === "test") {
    const datum = arg("datum"), key = arg("key"), [home, away] = key.split("|");
    const w = D.wedstrijden.find((x) => sleutel(`${x.thuis}|${x.uit}`) === sleutel(key));
    const m = { key, home, away, place: w ? w.locatie : "", kickoff: new Date(`${datum}T${w ? w.uur : "20:00"}`).toISOString() };
    return console.log(maak(m, String(arg("spelers")).split(",")).json);
  }
  if (STAP === "koppeling") {
    const token = await igToken();
    const me = await ig("/me", { fields: "user_id,username,account_type" }, "GET", token);
    return console.log(`Instagram-koppeling werkt: @${me.username} (${me.account_type}).`);
  }

  const nu = new Date(), vandaag = nu.toLocaleDateString("sv-SE"), uur = nu.getHours();
  const db = await rpc("sel_cron", {});
  const m = (db.matches || []).find((x) => x.kickoff && new Date(x.kickoff).toLocaleDateString("sv-SE") === vandaag);
  if (!m) { zet("nodig", "false"); if (STAP === "voorbeeld") throw new Error("Vandaag is er geen match."); return console.log("Vandaag geen match."); }
  const id = `affiche|${m.key}|${m.kickoff}`, gedaan = (s) => (db.notices || []).includes(`${id}|${s}`);
  const titel = `${m.home} – ${m.away}`;

  if (STAP === "stop") {
    await bewaar(`${id}|stop`);
    await mail(`PAYIT FC: affiche ${titel} wordt niet gepost`, ["Begrepen: de matchaffiche van vandaag komt niet op Instagram."]);
    return console.log("Vandaag wordt niets gepost.");
  }
  const voorbeeldNodig = STAP === "voorbeeld" || (uur >= UUR_VOORBEELD && new Date(m.kickoff) > nu && !gedaan("voorbeeld"));
  const postNodig = STAP === "auto" && uur >= UUR_POSTEN && new Date(m.kickoff) > nu && gedaan("voorbeeld") && !gedaan("gepost") && !gedaan("stop");
  const iets = !gedaan("stop") && !gedaan("gepost") && (voorbeeldNodig || postNodig);
  if (PLAN) { zet("nodig", String(iets)); return console.log(iets ? `Vandaag ${titel}: affiche te doen.` : "Nu niets te doen."); }
  if (!iets) return console.log("Nu niets te doen.");

  if (!m.final) throw new Error(`De selectie voor ${titel} is nog niet afgesloten.`);
  if (!m.opstelling) throw new Error("De database geeft de selectie niet in dashboardvolgorde: voer supabase/selectie.sql opnieuw uit in Supabase.");
  const spelers = m.opstelling.map((p) => `${p.first[0]}. ${p.last}`);
  const a = maak(m, spelers);
  const samenvatting = `Speeldag ${a.json.speeldag} · ${a.json.datum} · ${a.json.uur} · ${a.json.locatie} · ${spelers.length} spelers: ${spelers.join(", ")}`;

  if (postNodig) {
    const url = publiceer(a.rel);
    const r = await postStory(url);
    await bewaar(`${id}|gepost`);
    await mail(`PAYIT FC: affiche ${titel} staat op Instagram`, [`De story staat online op @${r.user}.`, samenvatting], a.pad);
  } else {
    await mail(`PAYIT FC: affiche ${titel} ter controle (post om ${UUR_POSTEN}:00)`, [
      `In bijlage de matchaffiche van vandaag. Om ${UUR_POSTEN}:00 komt ze als story op Instagram.`, samenvatting, NIET_POSTEN
    ], a.pad);
    if (STAP === "auto") await bewaar(`${id}|voorbeeld`);
  }
}

main().catch(async (e) => {
  console.error(e.message);
  if (STAP !== "test" && !PLAN) await mail("PAYIT FC: matchaffiche niet gelukt", [e.message, `Details: https://github.com/${REPO}/actions/workflows/matchaffiche.yml`]);
  process.exit(1);
});
