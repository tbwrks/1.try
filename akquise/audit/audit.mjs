#!/usr/bin/env node
// Technische Bestandsaufnahme einer Website für die Akquise-Fehleranalyse.
//
//   node akquise/audit/audit.mjs <url> [ausgabe-ordner] [--max=40] [--marke=Name] [--klick=Ablehnen]
//
//   --marke   Name, der in jedem Seitentitel stehen sollte (zählt Titel ohne ihn)
//   --klick   Beschriftung des Knopfes, der den Cookie-Hinweis schließt; ohne ihn
//             liegt der Hinweis auf jedem Screenshot
//
// Schreibt in den Ausgabe-Ordner:
//   audit.json   alle Rohdaten (Seite für Seite)
//   messung.md   lesbare Zusammenfassung der Messwerte
//   belege/      Screenshots Desktop + Handy
//
// Braucht nur Playwright mit Chromium (npm i playwright && npx playwright install chromium).

import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const args = process.argv.slice(2);
const start = args.find((a) => /^https?:\/\//.test(a));
const outDir = path.resolve(args.find((a) => !a.startsWith('--') && a !== start) || 'audit-ergebnis');
const option = (name, standard = '') => (args.find((a) => a.startsWith(`--${name}=`)) || `--${name}=${standard}`).split('=').slice(1).join('=');
const maxPages = Number(option('max', '40'));
const marke = option('marke').toLowerCase();
const klick = option('klick');
if (!start) {
  console.error('Aufruf: node audit.mjs <url> [ausgabe-ordner] [--max=40] [--marke=Name] [--klick=Ablehnen]');
  process.exit(1);
}

const TRACKER = /google-analytics|googletagmanager|gtag|matomo|piwik|plausible|etracker|hotjar|facebook\.net|connect\.facebook|clarity\.ms|umami|fathom|statcounter/i;
const KEIN_HTML = /\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp3|mp4|ics)(\?|$)/i;
const KARTEN = /karte|ticket|bestell|kaufen|vorverkauf|reservier/i;

const slug = (u) => {
  const p = new URL(u).pathname.replace(/^\/|\/$/g, '').replace(/\.html?$/, '').replace(/[^a-z0-9]+/gi, '-');
  return p || 'start';
};
const kb = (n) => Math.round(n / 1024);

// Läuft im Browser: liest alles aus, was Google und KI-Systeme von der Seite sehen.
function seiteAuslesen() {
  const meta = (sel) => document.querySelector(sel)?.getAttribute('content')?.trim() ?? null;
  const texte = (sel) => [...document.querySelectorAll(sel)].map((e) => e.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const bilder = [...document.querySelectorAll('img')];
  const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
  const jsonld = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap((s) => {
    try {
      const d = JSON.parse(s.textContent);
      return (Array.isArray(d) ? d : d['@graph'] || [d]).map((x) => x['@type']).flat();
    } catch {
      return ['(fehlerhaft)'];
    }
  });
  const links = [...document.querySelectorAll('a[href]')].map((a) => ({
    href: a.href,
    text: (a.innerText || a.getAttribute('aria-label') || a.querySelector('img')?.alt || '').replace(/\s+/g, ' ').trim(),
  }));
  const nav = performance.getEntriesByType('navigation')[0];
  return {
    titel: document.title.trim(),
    beschreibung: meta('meta[name="description" i]'),
    sprache: document.documentElement.getAttribute('lang'),
    canonical: document.querySelector('link[rel="canonical"]')?.href ?? null,
    robotsMeta: meta('meta[name="robots" i]'),
    viewport: meta('meta[name="viewport" i]'),
    generator: meta('meta[name="generator" i]'),
    openGraph: Object.fromEntries([...document.querySelectorAll('meta[property^="og:"]')].map((m) => [m.getAttribute('property'), m.content])),
    favicon: document.querySelector('link[rel~="icon"]')?.href ?? null,
    h1: texte('h1'),
    h2: texte('h2'),
    h3: texte('h3'),
    bilder: bilder.length,
    bilderOhneAlt: bilder.filter((i) => !i.hasAttribute('alt')).length,
    bilderLeeresAlt: bilder.filter((i) => i.hasAttribute('alt') && !i.alt.trim()).length,
    bildquellen: bilder.map((i) => ({ src: i.currentSrc || i.src, alt: i.getAttribute('alt'), b: i.naturalWidth, h: i.naturalHeight })),
    strukturierteDaten: jsonld,
    woerter: text ? text.split(' ').length : 0,
    text: text.slice(0, 6000),
    jahre: [...new Set(text.match(/\b20[0-3]\d\b/g) || [])].sort(),
    links,
    formulare: document.querySelectorAll('form, textarea').length,
    iframes: [...document.querySelectorAll('iframe')].map((f) => f.src),
    ttfbMs: nav ? Math.round(nav.responseStart) : null,
    domReadyMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
    ladezeitMs: nav ? Math.round(nav.loadEventEnd) : null,
  };
}

// Läuft im Browser (Handy-Ansicht): passt die Seite auf einen Handybildschirm?
function handyPruefen() {
  const breite = window.innerWidth;
  const inhalt = document.documentElement.scrollWidth;
  let zeichen = 0;
  let klein = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.textContent.trim();
    if (!t || !n.parentElement) continue;
    const st = getComputedStyle(n.parentElement);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    zeichen += t.length;
    if (parseFloat(st.fontSize) < 12) klein += t.length;
  }
  const ziele = [...document.querySelectorAll('a[href], button')].filter((e) => e.offsetParent !== null);
  const zuKlein = ziele.filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && (r.width < 24 || r.height < 24);
  }).length;
  return {
    bildschirmBreite: breite,
    inhaltsBreite: inhalt,
    horizontalesScrollen: inhalt > breite + 2,
    anteilKleineSchriftProzent: zeichen ? Math.round((klein / zeichen) * 100) : 0,
    klickziele: ziele.length,
    klickzieleZuKlein: zuKlein,
  };
}

async function laden(context, url) {
  const page = await context.newPage();
  const anfragen = [];
  page.on('response', async (res) => {
    let bytes = 0;
    try {
      const s = await res.request().sizes();
      bytes = s.responseBodySize + s.responseHeadersSize;
    } catch {}
    anfragen.push({ url: res.url(), status: res.status(), typ: res.request().resourceType(), bytes });
  });
  const fremd = new Set();
  page.on('request', (req) => {
    try {
      const h = new URL(req.url()).hostname;
      if (h && h !== new URL(url).hostname) fremd.add(h);
    } catch {}
  });
  let status = null;
  let fehler = null;
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: 45000 });
    status = res?.status() ?? null;
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  } catch (e) {
    fehler = String(e.message).split('\n')[0];
  }
  return { page, status, fehler, anfragen, fremd };
}

// Schließt den Cookie-Hinweis, damit die Screenshots die Seite zeigen und nicht den Hinweis.
async function hinweisSchliessen(page) {
  if (!klick) return false;
  const knopf = page.getByText(klick, { exact: true }).first();
  if (!(await knopf.isVisible().catch(() => false))) return false;
  await knopf.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  return true;
}
const bild = (page, name, ganz = false) =>
  page.screenshot({ path: path.join(outDir, 'belege', `${name}.jpg`), type: 'jpeg', quality: ganz ? 60 : 82, fullPage: ganz, scale: ganz ? 'css' : 'device' });

const browser = await chromium.launch();
const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: 'de-DE' });
const handy = await browser.newContext({ ...devices['iPhone 13'], locale: 'de-DE' });
await fs.mkdir(path.join(outDir, 'belege'), { recursive: true });

const origin = new URL(start).origin;
const host = new URL(start).hostname;
const queue = [start];
const gesehen = new Set([start.replace(/#.*$/, '')]);
const seiten = [];
const dokumente = new Set();
const extern = new Map();

while (queue.length && seiten.length < maxPages) {
  const url = queue.shift();
  process.stderr.write(`· ${url}\n`);
  const { page, status, fehler, anfragen, fremd } = await laden(desktop, url);
  const eintrag = { url, endUrl: page.url(), status, fehler };
  if (!fehler && status && status < 400) {
    Object.assign(eintrag, await page.evaluate(seiteAuslesen));
    eintrag.anfragen = anfragen.length;
    eintrag.gewichtKb = kb(anfragen.reduce((s, a) => s + a.bytes, 0));
    eintrag.groessteDateien = anfragen.sort((a, b) => b.bytes - a.bytes).slice(0, 5).map((a) => ({ url: a.url, kb: kb(a.bytes), typ: a.typ }));
    eintrag.fehlerhafteAnfragen = anfragen.filter((a) => a.status >= 400).map((a) => ({ url: a.url, status: a.status }));
    eintrag.fremdeHosts = [...fremd];
    eintrag.tracking = [...fremd].filter((h) => TRACKER.test(h));
    const html = await page.content();
    eintrag.trackingImQuelltext = (html.match(TRACKER) || []).length > 0;
    if (!seiten.length) await bild(page, 'desktop-start-erstbesuch');
    eintrag.cookieHinweis = await hinweisSchliessen(page);
    await bild(page, `desktop-${slug(url)}`);
    await bild(page, `desktop-${slug(url)}-ganz`, true);

    for (const l of eintrag.links) {
      let u;
      try {
        u = new URL(l.href);
      } catch {
        continue;
      }
      if (!/^https?:$/.test(u.protocol)) continue;
      u.hash = '';
      const ziel = u.toString();
      if (u.hostname !== host) {
        extern.set(ziel, l.text);
      } else if (KEIN_HTML.test(u.pathname)) {
        dokumente.add(ziel);
      } else if (!gesehen.has(ziel)) {
        gesehen.add(ziel);
        queue.push(ziel);
      }
    }

    const m = await laden(handy, url);
    if (!m.fehler) {
      eintrag.handy = await m.page.evaluate(handyPruefen);
      if (!seiten.length) await bild(m.page, 'handy-start-erstbesuch');
      await hinweisSchliessen(m.page);
      await bild(m.page, `handy-${slug(url)}`);
      await bild(m.page, `handy-${slug(url)}-ganz`, true);
    }
    await m.page.close();
  }
  await page.close();
  seiten.push(eintrag);
}

// Website-weite Prüfungen: Dateien für Suchmaschinen und KI, Fehlerseite, Weiterleitungen.
const probe = await desktop.newPage();
await probe.goto(start, { waitUntil: 'load', timeout: 45000 });
const holen = (pfad) =>
  probe.evaluate(async (p) => {
    try {
      const r = await fetch(p, { cache: 'no-store' });
      const t = await r.text();
      return { status: r.status, typ: r.headers.get('content-type'), laenge: t.length, anfang: t.slice(0, 400) };
    } catch (e) {
      return { status: null, fehler: String(e) };
    }
  }, pfad);
const website = {
  robotsTxt: await holen('/robots.txt'),
  sitemapXml: await holen('/sitemap.xml'),
  llmsTxt: await holen('/llms.txt'),
  fehlerseite: await holen('/diese-seite-gibt-es-nicht-' + Date.now()),
  dokumente: [],
};
for (const d of dokumente) {
  const r = await probe.evaluate(async (u) => {
    try {
      const x = await fetch(u, { method: 'HEAD' });
      return { status: x.status, bytes: Number(x.headers.get('content-length') || 0) };
    } catch (e) {
      return { status: null };
    }
  }, d);
  website.dokumente.push({ url: d, ...r });
}
const umleitung = async (u) => {
  const p = await desktop.newPage();
  try {
    const r = await p.goto(u, { waitUntil: 'domcontentloaded', timeout: 20000 });
    return { von: u, nach: p.url(), status: r?.status() ?? null };
  } catch (e) {
    return { von: u, nichtPruefbar: String(e.message).split('\n')[0] };
  } finally {
    await p.close();
  }
};
const nackt = host.replace(/^www\./, '');
website.weiterleitungen = [];
for (const u of [`https://${nackt}/`, `https://www.${nackt}/`, `http://${nackt}/`, `http://www.${nackt}/`]) {
  website.weiterleitungen.push(await umleitung(u));
}
await probe.close();
await browser.close();

const ergebnis = {
  gemessenAm: new Date().toISOString(),
  start,
  seitenAnzahl: seiten.length,
  nichtGecrawlt: queue,
  website,
  externeLinks: [...extern].map(([url, text]) => ({ url, text })),
  kartenLinks: [
    ...new Map(
      seiten
        .flatMap((s) => (s.links || []).filter((l) => l.text && (KARTEN.test(l.text) || KARTEN.test(l.href)) && !l.href.endsWith('#')))
        .map((l) => [`${l.text}|${l.href}`, l]),
    ).values(),
  ],
  seiten,
};
await fs.writeFile(path.join(outDir, 'audit.json'), JSON.stringify(ergebnis, null, 2));

// Lesbare Zusammenfassung
const ok = seiten.filter((s) => s.titel !== undefined);
const anz = (f) => ok.filter(f).length;
const von = `von ${ok.length}`;
const titelDoppelt = ok.length - new Set(ok.map((s) => s.titel)).size;
const z = [];
z.push(`# Messung ${origin}`, '', `Gemessen am ${ergebnis.gemessenAm.slice(0, 10)}, ${seiten.length} Seiten geprüft.`, '');
z.push('## Website gesamt', '', '| Prüfpunkt | Messwert |', '|---|---|');
z.push(`| robots.txt | ${website.robotsTxt.status} |`);
z.push(`| sitemap.xml | ${website.sitemapXml.status} |`);
z.push(`| llms.txt | ${website.llmsTxt.status} |`);
z.push(`| Antwort auf nicht vorhandene Adresse | ${website.fehlerseite.status} |`);
z.push(`| Baukasten/CMS | ${ok[0]?.generator ?? 'nicht angegeben'} |`);
z.push(`| Sprachangabe (lang) fehlt | ${anz((s) => !s.sprache)} ${von} |`);
z.push(`| Seiten ohne Beschreibung (Meta-Description) | ${anz((s) => !s.beschreibung)} ${von} |`);
z.push(`| Seitentitel, die mehrfach vorkommen | ${titelDoppelt} |`);
if (marke) z.push(`| Seitentitel ohne „${option('marke')}“ | ${anz((s) => !s.titel.toLowerCase().includes(marke))} ${von} |`);
z.push(`| Cookie-Hinweis verdeckt die Startseite beim ersten Besuch | ${klick ? (seiten[0]?.cookieHinweis ? 'ja' : 'nein') : 'nicht geprüft (--klick fehlt)'} |`);
z.push(`| Seiten ohne oder mit mehreren H1 | ${anz((s) => s.h1.length !== 1)} ${von} |`);
z.push(`| Seiten mit strukturierten Daten | ${anz((s) => s.strukturierteDaten.length > 0)} ${von} |`);
z.push(`| Seiten mit Vorschau-Angaben (Open Graph) | ${anz((s) => Object.keys(s.openGraph).length > 0)} ${von} |`);
z.push(`| Bilder ohne Alt-Text | ${ok.reduce((n, s) => n + s.bilderOhneAlt + s.bilderLeeresAlt, 0)} von ${ok.reduce((n, s) => n + s.bilder, 0)} |`);
z.push(`| Seiten mit Besuchermessung | ${anz((s) => s.tracking.length > 0 || s.trackingImQuelltext)} ${von} |`);
z.push(`| Seiten mit Formular | ${anz((s) => s.formulare > 0)} ${von} |`);
z.push(`| Seiten, die am Handy seitlich überlaufen | ${anz((s) => s.handy?.horizontalesScrollen)} ${von} |`);
z.push(`| Seiten mit Fehlerstatus | ${seiten.filter((s) => s.fehler || s.status >= 400).length} von ${seiten.length} |`);
z.push('', '### Weiterleitungen', '');
for (const w of website.weiterleitungen) z.push(`- ${w.von} → ${w.nichtPruefbar ? 'nicht prüfbar (' + w.nichtPruefbar + ')' : `${w.nach} (${w.status})`}`);
z.push('', '## Seite für Seite', '', '| Seite | Titel | Beschreibung | H1 | Bilder ohne Alt | Wörter | Daten | kB | Anfragen | Ladezeit | Handy-Überlauf |', '|---|---|---|---|---|---|---|---|---|---|---|');
for (const s of seiten) {
  if (s.titel === undefined) {
    z.push(`| ${new URL(s.url).pathname} | Fehler: ${s.fehler || s.status} | | | | | | | | | |`);
    continue;
  }
  z.push(
    `| ${new URL(s.url).pathname} | ${s.titel || '(leer)'} | ${s.beschreibung ? s.beschreibung.length + ' Zeichen' : 'fehlt'} | ${s.h1.length} | ${s.bilderOhneAlt + s.bilderLeeresAlt}/${s.bilder} | ${s.woerter} | ${s.strukturierteDaten.join(', ') || 'keine'} | ${s.gewichtKb} | ${s.anfragen} | ${s.ladezeitMs} ms | ${s.handy ? (s.handy.horizontalesScrollen ? `ja (${s.handy.inhaltsBreite}px)` : 'nein') : '?'} |`,
  );
}
z.push('', '## Kartenweg', '');
for (const k of ergebnis.kartenLinks) z.push(`- „${k.text}“ → ${k.href}`);
z.push('', '## Externe Links', '');
for (const e of ergebnis.externeLinks) z.push(`- ${e.url} ${e.text ? `(„${e.text}“)` : ''}`);
z.push('', '## Dokumente', '');
for (const d of website.dokumente) z.push(`- ${d.url} – Status ${d.status}, ${kb(d.bytes)} kB`);
await fs.writeFile(path.join(outDir, 'messung.md'), z.join('\n') + '\n');
console.log(`Fertig: ${seiten.length} Seiten, Ergebnis in ${outDir}`);
