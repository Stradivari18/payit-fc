// Matchaffiche per mail: de avond voor een match (vanaf 19:00) gaat de affiche met de selectie naar
// iedereen in AFFICHE_TO, zodat iemand ze zelf als story kan posten (met muziek uit Instagram).
// Verandert daarna nog iets (selectie, uur, plaats) vóór de aftrap, dan volgt automatisch een aangepaste versie.
// Draait elk uur via GitHub Actions (.github/workflows/matchaffiche.yml).
//
// Gebruik:
//   node scripts/matchaffiche.mjs               normale werking (zie hierboven)
//   node scripts/matchaffiche.mjs --plan        zegt alleen of er nu iets te versturen is (voor de workflow)
//   node scripts/matchaffiche.mjs --stap=nu     affiche van de eerstvolgende match nu meteen versturen
//   node scripts/matchaffiche.mjs --stap=test --datum=2026-12-21 --key="PAYIT FC|FC de Ondank" --spelers="A. Denijs,R. Verhamme"
//                                               lokaal: affiche maken zonder database of mail
// Secrets: SYNC_SECRET (database), RESEND_API_KEY (mail), AFFICHE_TO (ontvangers, gescheiden door komma's;
// zonder: MAIL_TO), MAIL_FROM (optioneel afzender, bv. "PAYIT FC <affiche@payitfc.be>" eens het domein bij Resend geverifieerd is).
process.env.TZ = "Europe/Brussels";

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AFFICHE = ROOT + "scripts/affiche/";
const REPO = "jeanlouisvandewalle/payit-fc";
const UUR_VERSTUREN = 19;            // de dag voor de match, vanaf dit uur
// Muziek voor de story (komt in de mail). Bv. "Naam nummer – Artiest, vanaf 1:12". Leeg = niets vermelden.
const MUZIEK = "";
const { SYNC_SECRET, RESEND_API_KEY, MAIL_TO, AFFICHE_TO, MAIL_FROM, GITHUB_OUTPUT } = process.env;
const ONTVANGERS = String(AFFICHE_TO || MAIL_TO || "").split(/[,;\s]+/).filter(Boolean);

const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}`)); return a ? (a.split("=")[1] ?? true) : null; };
const STAP = arg("stap") || "auto", PLAN = !!arg("plan");
const laad = (src, naam) => { const ctx = vm.createContext({ window: {} }); vm.runInContext(src, ctx); return ctx.window[naam]; };
const sleutel = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const waarschuw = (msg) => console.log(`::warning::${msg}`);
const zet = (k, v) => { if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `${k}=${v}\n`); };

const D = laad(readFileSync(ROOT + "js/data.js", "utf8"), "PAYIT");
const CFG = laad(readFileSync(ROOT + "js/selectie-config.js", "utf8"), "PAYIT_SELECTIE");
const CLUB = D.club.naam;
const wijZijn = (naam) => sleutel(naam) === sleutel(CLUB);

/* ---------- database ---------- */
async function cron(args) {
  if (!SYNC_SECRET) throw new Error("SYNC_SECRET ontbreekt");
  const r = await fetch(CFG.url.replace(/\/$/, "") + "/rest/v1/rpc/sel_cron", {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: CFG.key, Authorization: "Bearer " + CFG.key },
    body: JSON.stringify({ p_secret: SYNC_SECRET, ...args })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`sel_cron: ${(j && j.message) || `HTTP ${r.status}`}`);
  return j;
}

/* ---------- mail ---------- */
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
async function mail(aan, onderwerp, regels, bijlage) {
  if (!RESEND_API_KEY || !aan.length) { waarschuw(`Geen mail verstuurd (RESEND_API_KEY of ontvangers ontbreken): ${onderwerp}`); return false; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({
      from: MAIL_FROM || "PAYIT FC <onboarding@resend.dev>", to: aan, subject: onderwerp,
      text: regels.join("\n\n"),
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#061522">${regels.map((l) => `<p>${esc(l)}</p>`).join("")}</div>`,
      attachments: bijlage ? [{ filename: bijlage.split(/[\\/]/).pop(), content: readFileSync(bijlage).toString("base64") }] : undefined
    })
  });
  if (!r.ok) throw new Error(`Mail mislukt (${r.status}): ${await r.text()}`);
  console.log(`Mail verstuurd naar ${aan.length} ontvanger(s): ${onderwerp}`);
  return true;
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
function gegevens(m, spelers) {
  const k = new Date(m.kickoff);
  const tegen = wijZijn(m.home) ? m.away : m.home;
  return {
    speeldag: speeldag(m.key),
    datum: new Intl.DateTimeFormat("nl-BE", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(k),
    uur: k.toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit" }),
    locatie: m.place || "",
    logo: slug(tegen), tegen, spelers
  };
}
function maak(json, naam) {
  if (!existsSync(`${AFFICHE}logos/${json.logo}.png`)) throw new Error(`Geen logo voor ${json.tegen}: leg scripts/affiche/logos/${json.logo}.png klaar.`);
  if (!json.spelers.length || json.spelers.length > 8) throw new Error(`De selectie heeft ${json.spelers.length} spelers; de affiche heeft plaats voor 1 tot 8.`);
  const dir = STAP === "test" ? ROOT + "affiches/" : tmpdir() + "/";
  mkdirSync(dir, { recursive: true });
  const tmp = `${tmpdir()}/match-${Date.now()}.json`, uit = `${dir}${naam}.jpg`;
  writeFileSync(tmp, JSON.stringify(json));
  execFileSync(process.platform === "win32" ? "python" : "python3", [AFFICHE + "make_affiche.py", tmp, uit], { stdio: "inherit" });
  return uit;
}

/* ---------- hoofdprogramma ---------- */
async function main() {
  if (STAP === "test") {
    const datum = arg("datum"), key = arg("key"), [home, away] = key.split("|");
    const w = D.wedstrijden.find((x) => sleutel(`${x.thuis}|${x.uit}`) === sleutel(key));
    const m = { key, home, away, place: w ? w.locatie : "", kickoff: new Date(`${datum}T${w ? w.uur : "20:00"}`).toISOString() };
    const json = gegevens(m, String(arg("spelers")).split(","));
    console.log(json, maak(json, `${datum}-${json.logo}`));
    return;
  }

  const nu = new Date();
  const db = await cron({});
  // eerstvolgende match die nog niet begonnen is
  const m = (db.matches || []).filter((x) => x.kickoff && new Date(x.kickoff) > nu).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff))[0];
  const vanaf = m && new Date(new Date(m.kickoff).setHours(0, 0, 0, 0) - 864e5 + UUR_VERSTUREN * 36e5);
  if (!m || (STAP !== "nu" && nu < vanaf)) { zet("nodig", "false"); return console.log(m ? `Volgende affiche vanaf ${vanaf.toLocaleString("nl-BE")}.` : "Geen match binnen 3 dagen."); }
  const titel = `${m.home} – ${m.away}`;
  if (!m.final) throw new Error(`De selectie voor ${titel} is nog niet afgesloten.`);
  if (!m.opstelling) throw new Error("De database geeft de selectie niet in dashboardvolgorde: voer supabase/selectie.sql opnieuw uit in Supabase.");

  const json = gegevens(m, m.opstelling.map((p) => `${p.first[0]}. ${p.last}`));
  // vingerafdruk van alles wat op de affiche staat: verandert die, dan sturen we een nieuwe versie
  const vinger = createHash("sha256").update(JSON.stringify(json)).digest("hex").slice(0, 12);
  const id = `affiche|${m.key}|${m.kickoff}`;
  // bewaard als "<id>|<volgnummer>|<vingerafdruk>": vergelijk met de laatst verstuurde versie
  const eerder = (db.notices || []).filter((n) => n.startsWith(id + "|")).map((n) => n.slice(id.length + 1).split("|"))
    .map(([nr, v]) => ({ nr: +nr, v })).sort((a, b) => a.nr - b.nr);
  const laatste = eerder[eerder.length - 1];
  const nodig = STAP === "nu" || !laatste || laatste.v !== vinger;
  if (PLAN) { zet("nodig", String(nodig)); return console.log(nodig ? `${titel}: affiche te versturen.` : "Affiche al verstuurd, niets gewijzigd."); }
  if (!nodig) return console.log("Affiche al verstuurd, niets gewijzigd.");

  const pad = maak(json, `affiche-speeldag-${json.speeldag}-${json.logo}`);
  const nieuw = eerder.length > 0;
  const k = new Date(m.kickoff), dag = k.toLocaleDateString("sv-SE") === nu.toLocaleDateString("sv-SE") ? "vandaag" : "morgen";
  await mail(ONTVANGERS, `${nieuw ? "AANGEPAST: " : ""}Matchaffiche ${dag}: ${titel}`, [
    nieuw ? "Er is iets veranderd sinds de vorige mail. Gebruik deze affiche, niet de vorige." : `In bijlage de matchaffiche voor ${dag}, klaar om als story te posten.`,
    `Speeldag ${json.speeldag} · ${json.datum} · ${json.uur} · ${json.locatie}`,
    `Selectie (${json.spelers.length}): ${json.spelers.join(", ")}`,
    MUZIEK ? `Muziek: ${MUZIEK}` : "",
    `Posten: bewaar de afbeelding → Instagram → nieuwe story → kies de foto${MUZIEK ? " → muziek-sticker → zoek het nummer en zet het op het juiste moment" : ""} → delen.`,
    "Verandert de selectie nog op het dashboard, dan komt er automatisch een aangepaste versie."
  ].filter(Boolean), pad);
  await cron({ p_notice: `${id}|${(laatste ? laatste.nr : 0) + 1}|${vinger}` });
}

main().catch(async (e) => {
  console.error(e.message);
  // bij --plan: de volgende stap laten lopen, die mailt de fout (één keer)
  if (PLAN) { zet("nodig", "true"); process.exit(0); }
  if (STAP !== "test" && !PLAN) {
    // dezelfde fout maar één keer mailen (de workflow draait elk uur)
    const fout = `affiche-fout|${new Date().toLocaleDateString("sv-SE")}|${createHash("sha256").update(e.message).digest("hex").slice(0, 12)}`;
    try {
      const db = await cron({}).catch(() => null);
      if (!db || !(db.notices || []).includes(fout)) {
        await mail([MAIL_TO].filter(Boolean), "PAYIT FC: matchaffiche niet verstuurd", [e.message, `Details: https://github.com/${REPO}/actions/workflows/matchaffiche.yml`]);
        if (db) await cron({ p_notice: fout });
      }
    } catch (f) { console.error(f.message); }
  }
  process.exit(1);
});
