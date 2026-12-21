"""Matchaffiche (1080x1920, 9:16): wist enkel de wisselende delen uit sjabloon-origineel.webp
en zet de gegevens van de match erin. Ons eigen logo en de rest van het sjabloon blijven onaangeroerd.
Gebruik: python make_affiche.py match.json affiche.jpg
match.json: {"speeldag", "datum" ("maandag 21 december 2026"), "uur", "locatie", "logo" (bestand in logos/), "spelers"}
Wordt aangeroepen door scripts/matchaffiche.mjs (GitHub Action "Matchaffiche")."""
import base64, json, sys, tempfile
from pathlib import Path
import cv2, numpy as np
from PIL import Image
from playwright.sync_api import sync_playwright

H = Path(__file__).resolve().parent
m = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
OUT = Path(sys.argv[2])
TMP = Path(tempfile.mkdtemp())
n = len(m["spelers"])
assert 1 <= n <= 8, "sjabloon heeft plaats voor 1 tot 8 spelers"
Y = [702, 749, 796, 843, 890, 937, 983, 1030]          # bovenkant hoofdletters per rij

src = Image.open(H / "sjabloon-origineel.webp").convert("RGB")
im = cv2.cvtColor(np.array(src), cv2.COLOR_RGB2BGR)
mask = np.zeros(im.shape[:2], np.uint8)
def wis(x0, y0, x1, y1, maxlum=255):
    reg = im[y0:y1, x0:x1].astype(int)
    bg = cv2.medianBlur(im[y0:y1, x0:x1], 51).astype(int)
    mask[y0:y1, x0:x1] |= (((np.abs(reg - bg).max(2) > 9) & (bg.max(2) < maxlum)) * 255).astype(np.uint8)
def leeg_rij(y):                                       # nummer + streepje: enkel cyaan pixels, het shirt ernaast blijft
    reg = im[y - 16:y + 34, 500:600].astype(int)
    cy = (reg[..., 1] - reg[..., 2] > 12) & (reg[..., 1] > 22)
    cy = cv2.dilate(cy.astype(np.uint8), np.ones((5, 5), np.uint8)) & ((reg[..., 2] < 90) | (np.arange(100) > 60))
    donker = (cy == 0) & (reg.max(2) < 60)
    vul = im[y - 16:y + 34, 500:600].copy(); vul[cy > 0] = np.median(reg[donker], 0)
    zacht = cv2.GaussianBlur(vul, (0, 0), 3); vul[cy > 0] = zacht[cy > 0]
    im[y - 16:y + 34, 500:600] = vul
    wis(596, y - 10, 941, y + 30)
wis(190, 180, 212, 208)                                # enkel het cijfer van de speeldag
for i, y in enumerate(Y):
    wis(596, y - 10, 941, y + 30) if i < n else leeg_rij(y)    # naam (en nummer + streepje als de rij leeg blijft)
wis(676, 1132, 941, 1163); wis(676, 1178, 800, 1208); wis(676, 1222, 760, 1254)
wis(440, 238, 622, 446)
mask = cv2.dilate(mask, np.ones((7, 7), np.uint8))
leeg = cv2.inpaint(im, mask, 5, cv2.INPAINT_TELEA)
leeg = Image.fromarray(cv2.cvtColor(leeg, cv2.COLOR_BGR2RGB)).resize((1080, 1920), Image.LANCZOS)
leeg.save(TMP / "leeg.png")

logo = Image.open(H / "logos" / (m["logo"] + ".png")).convert("RGBA")
logo = logo.crop(logo.getchannel("A").point(lambda a: 255 if a > 40 else 0).getbbox()); logo.save(TMP / "logo.png")
uri = lambda p: "data:image/png;base64," + base64.b64encode(p.read_bytes()).decode()

# tekst, x, bovenkant hoofdletters, hoofdletterhoogte, gewicht, (referentietekst, breedte) uit het sjabloon
T = [[s.upper(), 604.8, Y[i], 19.3, 300, ["J. DESCHEEMAECKER", 281], 886-605.5+42] for i, s in enumerate(m["spelers"])]
T += [[m["datum"].upper(), 684, 1142, 12.6, 400, ["WOENSDAG 14 OKTOBER 2026", 230], 239],
      [m["locatie"].upper(), 684, 1186.5, 13, 400, ["KACHTEM", 81], 239],
      [m["uur"], 684, 1230.5, 15, 350, ["21:00", 51], 239],
      [str(m["speeldag"]), 190.5, 185.5, 15, 300, ["SPEELDAG 5", 144.5], 200]]
JS = """async ([bg, lg, T]) => {
  const load = u => new Promise(r => { const i = new Image(); i.onload = () => r(i); i.src = u; });
  for (const w of [300, 350, 400]) await document.fonts.load(w + ' 30px Inter');
  if (!document.fonts.check('300 30px Inter')) throw 'Inter niet geladen';
  const c = document.querySelector('canvas'), x = c.getContext('2d');
  x.drawImage(await load(bg), 0, 0);
  x.scale(1080/941, 1920/1672);
  const L = await load(lg), s = Math.min(187/L.height, 170/L.width);
  x.drawImage(L, 531 - L.width*s/2, 342.5 - L.height*s/2, L.width*s, L.height*s);
  x.fillStyle = '#f7f9fb';
  for (const [t, px, top, cap, w, [ref, rw], max] of T) {
    x.font = `${w} ${cap/.727}px Inter`; x.letterSpacing = '0px';
    const ink = q => { const b = x.measureText(q); return b.actualBoundingBoxRight + b.actualBoundingBoxLeft; };
    let ls = Math.max((rw - ink(ref)) / (ref.length - 1), -cap*.028);
    x.letterSpacing = ls + 'px';
    const over = ink(t) - max;
    if (over > 0) { const f = max/ink(t); x.font = `${w} ${cap/.727*f}px Inter`; x.letterSpacing = ls*f + 'px'; }
    x.fillStyle = ref.startsWith('SPEEL') ? '#dfe6ee' : '#f7f9fb';
    x.fillText(t, px + x.measureText(t).actualBoundingBoxLeft, top + cap);
  }
}"""
out = TMP / "affiche.png"
with sync_playwright() as p:
    b = p.chromium.launch(); g = b.new_page(viewport={"width": 1080, "height": 1920})
    g.set_content('<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;350;400&display=block" rel="stylesheet"><body style="margin:0"><canvas width=1080 height=1920 style="display:block"></canvas>', wait_until="networkidle")
    g.evaluate(JS, [uri(TMP / "leeg.png"), uri(TMP / "logo.png"), T])
    g.screenshot(path=str(out)); b.close()
# controle: buiten de gewiste zones + nieuwe tekst mag niets veranderd zijn
a = np.array(src.resize((1080, 1920), Image.LANCZOS)).astype(int); d = np.abs(a - np.array(Image.open(out).convert("RGB")).astype(int)).max(2)
k = 1080 / 941
print("wijziging eigen logo:", d[int(225*k):int(470*k), int(640*k):].max(), "| titel/links:", d[int(230*k):, :int(438*k)].max())
Image.open(out).convert("RGB").save(OUT, "JPEG", quality=93)   # Instagram aanvaardt enkel JPEG
print(OUT)
