import React, { useMemo, useEffect, useState } from 'react';

/*
 * CitizenIdCard — shared "Polycarbonate citizen card" (Option A).
 *
 * Replaces the previous parchment-background card used in both the
 * Dashboard IdCardModal and the Onboarding Step 6 preview. The whole
 * card is drawn in code: layered CSS gradients, an inline SVG back-
 * plate (fine wave work + rosette), gold contact chip, hologram ring
 * and a two-line machine-readable zone generated from the player's
 * own fields. No image files, no fetched assets.
 *
 * Sizing uses container query units (cqw) so the card scales to its
 * container — the 700 px dashboard modal and the onboarding step both
 * host it directly.
 *
 * Props:
 *   name        — citizen_name
 *   placeOfBirth — place_of_birth
 *   citizenship — citizenship
 *   rank        — rp_rank.title
 *   regDate     — YYYY-MM-DD, already formatted by the caller
 *   docNo       — computeDocNo(user) output, must be identical to the
 *                 value the dashboard has always shown
 *   portraitUrl — full avatar URL or null
 */

const CARD_FONT = "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif";

// Deterministic pseudo-random MRZ padder — mirrors the reference's pad().
function padMrz(s, n) {
  let up = String(s || '').toUpperCase().replace(/[^A-Z0-9<]/g, '<');
  while (up.length < n) up += '<';
  return up.slice(0, n);
}

// Build two 44-char MRZ lines from the real fields — same shape as the
// reference's inline <script>, so an existing player's card reads the
// same style of zone.
function buildMrz({ name, citizenship, docNo, regDate, rank }) {
  const parts = String(name || 'UNKNOWN').trim().split(/\s+/);
  const surname = parts[parts.length - 1] || 'UNKNOWN';
  const given   = parts.slice(0, -1).join('<') || '';
  const l1 = padMrz('P<UEE' + surname + '<<' + given, 44);
  const docFlat = String(docNo || '').replace(/-/g, '');
  const dateFlat = String(regDate || '').replace(/-/g, '').slice(2); // YYMMDD
  const cit = String(citizenship || '').toUpperCase();
  const rk  = String(rank || '').toUpperCase();
  const l2 = padMrz(docFlat + '<' + cit + '<' + dateFlat + '<' + rk, 44);
  return l1 + '\n' + l2;
}

// Inline SVG "polycarbonate" backplate — rosette + fine waves, drawn
// deterministically. Memoised per prop set so re-renders don't rebuild.
function buildBgSvg() {
  // waves
  const w = 640, h = 404;
  let paths = '';
  const count = 46, amp = 5, per = 38;
  for (let j = 0; j < count; j++) {
    const y0 = j * (h / count);
    let d = '';
    for (let x = 0; x <= w; x += 8) {
      const y = y0 + amp * Math.sin(x / per + j * 0.35);
      d += (x ? 'L' : 'M') + x + ' ' + y.toFixed(1);
    }
    paths += `<path d="${d}" fill="none" stroke="#4aa3e8" stroke-opacity="0.16" stroke-width=".6"/>`;
  }
  // rosette rings
  const cx = 520, cy = 120;
  const rs = [26, 32, 38, 44, 50, 56, 62];
  rs.forEach((r, i) => {
    const n = 9 + (i % 3) * 2, k = 2, rot = i, steps = 720;
    let d = '';
    for (let s = 0; s <= steps; s++) {
      const t = s / steps * Math.PI * 2 * k;
      const rr = r * (1 + 0.09 * Math.sin(n * t + rot));
      d += (s ? 'L' : 'M') + (cx + rr * Math.cos(t)).toFixed(1) + ' ' + (cy + rr * Math.sin(t)).toFixed(1);
    }
    paths += `<path d="${d}" fill="none" stroke="#6bc2ff" stroke-opacity="0.22" stroke-width=".55"/>`;
  });
  return paths;
}

// One-time stylesheet for the Option-A card. Injected on first mount so
// callers don't need to import a CSS file. Scoped by the `.cic-card`
// class so it can't leak into other components.
const CSS = `
.cic-card{container-type:inline-size;width:100%;max-width:640px;aspect-ratio:1.586;position:relative;overflow:hidden;--u:calc(100cqw / 640);
  border-radius:calc(22*var(--u));
  background:linear-gradient(135deg,#0f2a44 0%,#0a1b2e 45%,#07131f 100%);
  box-shadow:0 18px 40px rgba(0,0,0,.55),inset 0 0 0 1px rgba(120,180,230,.28),inset 0 1px 0 rgba(255,255,255,.12);
  font-family:${CARD_FONT};
  color:#b9c9d9;
}
.cic-card *{box-sizing:border-box}
.cic-card svg.cic-bg{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none}
.cic-card .cic-sheen{position:absolute;inset:0;background:linear-gradient(115deg,transparent 30%,rgba(160,210,255,.10) 42%,transparent 54%);pointer-events:none}
.cic-card .cic-hd{position:absolute;left:calc(26*var(--u));right:calc(26*var(--u));top:calc(20*var(--u));display:flex;justify-content:space-between;align-items:center;gap:calc(10*var(--u))}
.cic-card .cic-ttl{font-size:calc(15*var(--u));font-weight:700;letter-spacing:.12em;color:#e6f3ff}
.cic-card .cic-sub{font-size:calc(8.5*var(--u));letter-spacing:.14em;color:#6fa8d6;margin-top:calc(3*var(--u));text-transform:uppercase}
.cic-card .cic-gov{display:flex;align-items:center;gap:calc(9*var(--u));font-size:calc(10*var(--u));letter-spacing:.14em;font-weight:700;color:#ffbb33;white-space:nowrap}
.cic-card .cic-ph{position:absolute;left:calc(26*var(--u));top:calc(68*var(--u));width:calc(150*var(--u));height:calc(200*var(--u));border-radius:calc(6*var(--u));overflow:hidden;background:#07131f;
  box-shadow:0 0 0 1px rgba(255,187,51,.55),0 0 0 calc(4*var(--u)) rgba(7,19,31,.9),0 0 0 calc(5*var(--u)) rgba(120,180,230,.35)}
.cic-card .cic-ph img,.cic-card .cic-ghost img{width:100%;height:100%;object-fit:cover;display:block}
.cic-card .cic-ghost{position:absolute;right:calc(30*var(--u));top:calc(150*var(--u));width:calc(78*var(--u));height:calc(104*var(--u));border-radius:calc(4*var(--u));overflow:hidden;opacity:.34;filter:grayscale(1) contrast(1.2);mix-blend-mode:screen;pointer-events:none}
.cic-card .cic-chip{position:absolute;left:calc(26*var(--u));top:calc(284*var(--u));width:calc(40*var(--u));height:calc(30*var(--u));border-radius:calc(5*var(--u));
  background:linear-gradient(135deg,#f3d27a,#b8872c 55%,#e9c562);box-shadow:inset 0 0 0 1px rgba(0,0,0,.35)}
.cic-card .cic-chip i{position:absolute;background:rgba(80,50,0,.45)}
.cic-card .cic-chip i:nth-child(1){left:33%;top:0;bottom:0;width:1px}
.cic-card .cic-chip i:nth-child(2){left:66%;top:0;bottom:0;width:1px}
.cic-card .cic-chip i:nth-child(3){top:33%;left:0;right:0;height:1px}
.cic-card .cic-chip i:nth-child(4){top:66%;left:0;right:0;height:1px}
.cic-card .cic-doc{position:absolute;left:calc(76*var(--u));top:calc(284*var(--u));font-size:calc(9*var(--u));letter-spacing:.14em;color:#8fbbe0;text-transform:uppercase}
.cic-card .cic-doc b{display:block;color:#e6f3ff;font-size:calc(11*var(--u));letter-spacing:.12em;margin-top:2px;font-family:ui-monospace,"SF Mono","Cascadia Mono",Consolas,monospace}
.cic-card .cic-fl{position:absolute;left:calc(212*var(--u));right:calc(112*var(--u));top:calc(70*var(--u));display:grid;grid-template-columns:1fr 1fr;gap:calc(14*var(--u)) calc(14*var(--u))}
.cic-card .cic-lab{font-size:calc(8.5*var(--u));letter-spacing:.16em;text-transform:uppercase;font-weight:600;color:#6fa8d6}
.cic-card .cic-v{font-size:calc(17*var(--u));color:#f2f8ff;font-weight:600;margin-top:calc(2*var(--u));letter-spacing:.01em;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cic-card .cic-wide{grid-column:1/3}
.cic-card .cic-big{font-size:calc(24*var(--u));font-weight:700;letter-spacing:.01em}
.cic-card .cic-big.cic-long{font-size:calc(18*var(--u))}
.cic-card .cic-big.cic-vlong{font-size:calc(15*var(--u))}
.cic-card .cic-rank{display:inline-block;margin-top:calc(3*var(--u));padding:calc(3*var(--u)) calc(10*var(--u));border:1px solid rgba(255,187,51,.65);color:#ffcf66;font-size:calc(12*var(--u));font-weight:700;letter-spacing:.14em;text-transform:uppercase;border-radius:calc(3*var(--u))}
.cic-card .cic-holo{position:absolute;right:calc(26*var(--u));top:calc(66*var(--u));width:calc(66*var(--u));height:calc(66*var(--u));border-radius:50%;
  background:conic-gradient(from 20deg,#6ee7ff,#a78bfa,#ffb3d9,#ffe29a,#8dffc6,#6ee7ff);opacity:.9;
  -webkit-mask:radial-gradient(circle,transparent 0 30%,#000 31% 100%);mask:radial-gradient(circle,transparent 0 30%,#000 31% 100%);
  box-shadow:0 0 calc(14*var(--u)) rgba(120,220,255,.35);animation:cic-hs 7s linear infinite;pointer-events:none}
@keyframes cic-hs{to{filter:hue-rotate(360deg)}}
.cic-card .cic-mrz{position:absolute;left:0;right:0;bottom:0;height:calc(74*var(--u));background:rgba(3,10,18,.78);border-top:1px solid rgba(120,180,230,.28);padding:calc(12*var(--u)) calc(26*var(--u));
  font-family:ui-monospace,"SF Mono","Cascadia Mono",Consolas,monospace;
  font-size:calc(12.4*var(--u));line-height:1.55;letter-spacing:.06em;color:#ffcf66;white-space:pre;overflow:hidden}
@media (prefers-reduced-motion:reduce){.cic-card .cic-holo{animation:none!important}}
`;

let styleInjected = false;
function useOneTimeStyle() {
  useEffect(() => {
    if (styleInjected || typeof document === 'undefined') return;
    const el = document.createElement('style');
    el.setAttribute('data-cic', 'citizen-id-card');
    el.textContent = CSS;
    document.head.appendChild(el);
    styleInjected = true;
  }, []);
}

export default function CitizenIdCard({
  name,
  placeOfBirth,
  citizenship,
  rank,
  regDate,
  docNo,
  portraitUrl,
}) {
  useOneTimeStyle();

  const bgPaths = useMemo(() => buildBgSvg(), []);
  const mrz = useMemo(
    () => buildMrz({ name, citizenship, docNo, regDate, rank }),
    [name, citizenship, docNo, regDate, rank]
  );

  // Scale the big NAME field down for long names so it never overflows.
  const nameLen = String(name || '').length;
  const bigCls =
    nameLen > 26 ? 'cic-big cic-vlong'
    : nameLen > 18 ? 'cic-big cic-long'
    : 'cic-big';

  const dash = '—';
  const show = (v) => (v == null || v === '' ? dash : v);

  return (
    <div className="cic-card">
      <svg
        className="cic-bg"
        viewBox="0 0 640 404"
        preserveAspectRatio="none"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: bgPaths }}
      />
      <div className="cic-sheen" />

      <div className="cic-hd">
        <div>
          <div className="cic-ttl">CITIZEN IDENTIFICATION CARD</div>
          <div className="cic-sub">FORM UEE-CIT-001 · OFFICIAL GOVERNMENT DOCUMENT</div>
        </div>
        <div className="cic-gov">
          <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
            <circle cx="16" cy="16" r="14.5" fill="none" stroke="#ffbb33" />
            <circle cx="16" cy="16" r="10"   fill="none" stroke="#ffbb33" />
            <text x="16" y="19" textAnchor="middle" fontSize="7.5" fontWeight="800" fill="#ffbb33" fontFamily="Inter,sans-serif">UEE</text>
          </svg>
          UNITED EMPIRE OF EARTH
        </div>
      </div>

      <div className="cic-ph">
        {portraitUrl && <img src={portraitUrl} alt="" />}
      </div>

      <div className="cic-chip" aria-hidden="true">
        <i /><i /><i /><i />
      </div>

      <div className="cic-doc">
        DOC NO.<b>{docNo || 'NTS-XXXX-XXXX'}</b>
      </div>

      {portraitUrl && (
        <div className="cic-ghost" aria-hidden="true">
          <img src={portraitUrl} alt="" />
        </div>
      )}

      <div className="cic-holo" aria-hidden="true" />

      <div className="cic-fl">
        <div className="cic-wide">
          <div className="cic-lab">Name</div>
          <div className={`cic-v ${bigCls}`}>{show(name)}</div>
        </div>
        <div>
          <div className="cic-lab">Place of birth</div>
          <div className="cic-v">{show(placeOfBirth)}</div>
        </div>
        <div>
          <div className="cic-lab">Citizenship</div>
          <div className="cic-v">{show(citizenship)}</div>
        </div>
        <div>
          <div className="cic-lab">RP rank</div>
          <div className="cic-rank">{show(rank)}</div>
        </div>
        <div>
          <div className="cic-lab">Reg. date</div>
          <div className="cic-v">{show(regDate)}</div>
        </div>
      </div>

      <div className="cic-mrz">{mrz}</div>
    </div>
  );
}
