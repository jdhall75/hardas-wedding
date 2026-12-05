# Run with wrangler dev on :8799 and axe-core installed (npm i axe-core) next to this script.
"""Accessibility audit of the event camera: axe-core (WCAG 2.2 AA), font sizes,
tap targets, and contrast of every visible text over a pure-white and pure-black
camera image (worst cases, since the viewfinder can show anything)."""
import json, sys, urllib.request
from playwright.sync_api import sync_playwright
B = "http://127.0.0.1:8799"; EV = "cam-test-6"
AXE = open("node_modules/axe-core/axe.min.js").read()
link = json.loads(urllib.request.urlopen(urllib.request.Request(B + f"/api/admin/stats?e={EV}",
        headers={"authorization": "Bearer s3cret"})).read())["guest_url"]
cam = link.replace("/?", "/camera?")

def run_axe(pg, label):
    pg.add_script_tag(content=AXE)
    r = pg.evaluate("""async () => (await axe.run(document, {runOnly: ['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice']}))""")
    bad = [(v["id"], v["impact"], len(v["nodes"]), v["nodes"][0]["target"], v["nodes"][0]["failureSummary"][:160]) for v in r["violations"]]
    print(f"\n[axe] {label}: {len(bad)} violation(s)")
    for b in bad: print("   ", b)
    return len(bad)

# Paint the camera image a solid colour, then measure each visible text element's
# contrast against the actual rendered pixels behind it (text hidden for the sample).
MEASURE = r"""async (bg) => {
  const lum = (r,g,b) => { const f = c => (c/=255) <= .03928 ? c/12.92 : ((c+.055)/1.055)**2.4; return .2126*f(r)+.7152*f(g)+.0722*f(b); };
  const parse = s => s.match(/[\d.]+/g).map(Number);
  const out = [];
  const els = [...document.querySelectorAll('button, p, label, input, span, .chip')].filter(e =>
     e.checkVisibility({visibilityProperty: true}) && [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()));
  for (const e of els) {
    const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
    out.push({ el: (e.id ? '#'+e.id : e.className || e.tagName).toString().slice(0,24), text: e.textContent.trim().slice(0,22),
               size: parseFloat(cs.fontSize), weight: cs.fontWeight, color: parse(cs.color),
               box: [r.x, r.y, r.width, r.height] });
  }
  return out;
}"""

def contrast(c1, c2):
    def lum(c):
        f = lambda v: v/12.92 if (v:=v/255) <= .03928 else ((v+.055)/1.055)**2.4
        return .2126*f(c[0])+.7152*f(c[1])+.0722*f(c[2])
    a, b = sorted([lum(c1), lum(c2)], reverse=True)
    return (a+.05)/(b+.05)

def text_contrast(pg, label):
    from PIL import Image; import io
    fails = 0
    for bg in ["#ffffff", "#000000"]:
        pg.evaluate(f"""() => {{ const v=document.getElementById('viewfinder'); v.style.visibility='hidden';
            document.getElementById('frame').style.background='{bg}'; }}""")
        items = pg.evaluate(MEASURE, bg)
        pg.add_style_tag(content="* { color: transparent !important; text-shadow: none !important; } input::placeholder{color:transparent!important}")
        shot = Image.open(io.BytesIO(pg.screenshot())).convert("RGB")
        pg.evaluate("() => document.querySelectorAll('style').forEach(s => s.textContent.includes('transparent !important') && s.remove())")
        for it in items:
            x,y,w,h = it["box"]
            if w < 2 or h < 2: continue
            # background = median-ish of pixels inside the element box (text hidden)
            px = [shot.getpixel((int(x+w*i/6), int(y+h*j/4))) for i in range(1,6) for j in range(1,4)
                  if 0 <= int(x+w*i/6) < shot.width and 0 <= int(y+h*j/4) < shot.height]
            if not px: continue
            worst = min(contrast(it["color"][:3], p) for p in px)
            large = it["size"] >= 24 or (it["size"] >= 18.66 and int(it["weight"]) >= 700)
            need = 3 if large else 4.5
            ok = worst >= need
            fails += not ok
            print(f"   {'OK ' if ok else 'FAIL'} {label:9} bg={bg} {it['el']:<22} {it['text']!r:<26} {it['size']:>4.0f}px  {worst:5.2f}:1 (need {need})")
        pg.evaluate("() => { document.getElementById('viewfinder').style.visibility=''; document.getElementById('frame').style.background=''; }")
    return fails

def sizes(pg, label):
    r = pg.evaluate("""() => [...document.querySelectorAll('button, input, .chip, [role=radio]')].filter(e=>e.checkVisibility({visibilityProperty: true}))
        .map(e => { const b=e.getBoundingClientRect(); return [(e.id?'#'+e.id:e.className||e.tagName)+'', e.getAttribute('aria-label')||e.textContent.trim().slice(0,20), Math.round(b.width), Math.round(b.height)] })""")
    print(f"\n[tap targets] {label} (min 44x44 recommended, 24x24 required)")
    bad = 0
    for el, name, w, h in r:
        ok = w >= 44 and h >= 44; bad += not ok
        print(f"   {'OK ' if ok else 'SMALL'} {el:<14} {name!r:<22} {w}x{h}")
    small = pg.evaluate("""() => [...document.querySelectorAll('body *')].filter(e=>e.checkVisibility({visibilityProperty: true}) && [...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))
        .map(e=>[e.textContent.trim().slice(0,24), parseFloat(getComputedStyle(e).fontSize)]).filter(([,s])=>s<16)""")
    print(f"[font size] text under 16px: {small or 'none'}")
    return bad + len(small)

with sync_playwright() as p:
    br = p.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
    ctx = br.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=1, permissions=["camera"])
    pg = ctx.new_page()
    pg.goto(cam); pg.wait_for_timeout(800)
    problems = run_axe(pg, "start sheet") + sizes(pg, "start sheet")
    pg.add_style_tag(content="#frame{background:#fff}")   # placeholder; sheet sits on a dimmed page
    print("\n[contrast] start sheet"); problems += text_contrast(pg, "sheet")
    pg.evaluate("document.querySelectorAll('style').forEach(s => s.textContent.includes('#frame{background') && s.remove())")
    # zoom allowed?
    vp = pg.evaluate("document.querySelector('meta[name=viewport]').content")
    print("\n[zoom] viewport meta:", vp, "->", "BLOCKED" if "user-scalable=no" in vp or "maximum-scale=1" in vp else "allowed")
    problems += "user-scalable=no" in vp
    pg.click("#start"); pg.wait_for_function("document.getElementById('viewfinder').videoWidth > 0")
    pg.wait_for_timeout(600)
    for mode in ["front", "back"]:
        if mode == "back":
            pg.evaluate("facing='environment'; applyModeUi()"); pg.wait_for_timeout(500)
        pg.evaluate("toast('3 waiting to upload', 60000)")
        problems += run_axe(pg, f"camera {mode}") + sizes(pg, f"camera {mode}")
        print(f"\n[contrast] UI text, camera {mode}")
        problems += text_contrast(pg, mode)
    # Filter lettering baked into photos: worst case is a pure-white photo
    print("\n[contrast] filter text inside the saved photo")
    pg.wait_for_function("document.fonts.status === 'loaded'")
    for (W, H) in [(1080, 1920), (1080, 1440), (1440, 1080)]:
        for bg in ["#ffffff", "#000000"]:
            r = pg.evaluate("""([W,H,bg]) => {
              const c = document.createElement('canvas'); c.width=W; c.height=H;
              const x = c.getContext('2d'); x.fillStyle=bg; x.fillRect(0,0,W,H);
              const o = document.createElement('canvas'); o.width=W; o.height=H;
              drawOverlay(o.getContext('2d'), 'congrats', W, H); x.drawImage(o,0,0);
              const d = x.getImageData(0,0,W,H).data;
              const lum = (r,g,b) => { const f=v=>(v/=255)<=.03928?v/12.92:((v+.055)/1.055)**2.4; return .2126*f(r)+.7152*f(g)+.0722*f(b); };
              const cr = (a,b) => (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
              const cream = lum(246,241,231);
              let script=99, caps=99;
              for (let y=Math.floor(H*.5); y<H; y++) {
                let hasText=false;
                const b=(y*W+2)*4;
                for (let xx=0; xx<W; xx+=2) { const i=(y*W+xx)*4; if (Math.abs(d[i]-246)<12 && Math.abs(d[i+1]-241)<12 && Math.abs(d[i+2]-231)<12
                    && Math.abs(d[i]-d[b])+Math.abs(d[i+1]-d[b+1])+Math.abs(d[i+2]-d[b+2]) > 60) { hasText=true; break; } }
                if (!hasText) continue;
                const i=(y*W+2)*4; const c = cr(cream, lum(d[i],d[i+1],d[i+2]));
                if (y > H*0.88) caps=Math.min(caps,c); else script=Math.min(script,c);
              }
              return [script, caps];
            }""", [W, H, bg])
            ok = r[0] >= 3 and r[1] >= 4.5
            problems += not ok
            print(f"   {'OK ' if ok else 'FAIL'} {W}x{H} on {bg}: 'Congratulations' {r[0]:.2f}:1 (need 3, large)   'DEANNA & ROHAN' {r[1]:.2f}:1 (need 4.5)")
    print("\nTOTAL problems:", problems)
    br.close()
