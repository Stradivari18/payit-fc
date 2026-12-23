// Zet enkel de bestanden die bezoekers nodig hebben in de map dist/, die Cloudflare online zet.
// Al de rest (scripts, database-code, README, workflows) blijft privé in de repo.
// Gebruik: node scripts/publiceer.mjs   (Cloudflare draait dit zelf bij elke push, zie wrangler.jsonc)
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = ROOT + "dist/";
const MAPPEN = ["css", "js", "images"];
const LOS = ["robots.txt", "sitemap.xml"];

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST);
const bestanden = [...readdirSync(ROOT).filter((f) => f.endsWith(".html")), ...LOS];
for (const b of [...MAPPEN, ...bestanden]) cpSync(ROOT + b, DIST + b, { recursive: true });

// adressen blijven zoals ze zijn (/ploeg.html, …); enkel de hoofdpagina heeft een regel nodig
writeFileSync(DIST + "_redirects", "/ /index.html 200\n");
console.log(`dist/ klaar: ${bestanden.length} bestanden + ${MAPPEN.join(", ")}`);
