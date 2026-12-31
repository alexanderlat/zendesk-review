const express = require('express');
const fetch = require('node-fetch');
const app = express();

// Express 4 vangt fouten in async routes niet op: zonder dit stopt de hele server bij één fout.
for (const methode of ['get', 'post']) {
  const origineel = app[methode].bind(app);
  app[methode] = (pad, ...handlers) => origineel(pad, ...handlers.map(h =>
    typeof h !== 'function' ? h : (req, res, next) => Promise.resolve().then(() => h(req, res, next)).catch(next)));
}
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const ZENDESK_SUBDOMAIN = process.env.ZENDESK_SUBDOMAIN;
const ZENDESK_EMAIL = process.env.ZENDESK_EMAIL;
const ZENDESK_TOKEN = process.env.ZENDESK_TOKEN;
const CLAUDE_MODEL = 'claude-sonnet-5-6';

// ── Supabase helpers ─────────────────────────────────────────────────────────
function supabaseHeaders() {
  return {
    'apikey': process.env.SUPABASE_KEY,
    'Authorization': `Bearer ${process.env.SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };
}

// agent_stats tabel moet eenmalig worden aangemaakt in Supabase:
// CREATE TABLE IF NOT EXISTS agent_stats (
//   id bigserial PRIMARY KEY,
//   agent_id text NOT NULL,
//   ticket_id text NOT NULL,
//   created_at timestamptz NOT NULL DEFAULT now()
// );

// Sla een event op in agent_stats (event_type: 'sent' of 'generated')
async function logAgentEvent(agentId, ticketId, eventType, extraData = {}) {
  try {
    const base = process.env.SUPABASE_URL || '';
    const url = `${base}/agent_stats`;
    const payload = {
      agent_id: String(agentId),
      ticket_id: String(ticketId),
      event_type: eventType,
      ...extraData
    };
    console.log('[stats] POST naar', url, payload);
    const resp = await fetch(url, {
      method: 'POST',
      headers: { ...supabaseHeaders(), 'Prefer': 'return=minimal' },
      body: JSON.stringify(payload)
    });
    const tekst = await resp.text();
    console.log('[stats] response', resp.status, tekst);
    // Als de extra kolommen (event_type, ticket_subject, ...) nog niet bestaan in
    // Supabase, sla dan in elk geval de basisgegevens op zodat er niets verloren gaat.
    if (!resp.ok) {
      const basis = { agent_id: payload.agent_id, ticket_id: payload.ticket_id };
      const retry = await fetch(url, {
        method: 'POST',
        headers: { ...supabaseHeaders(), 'Prefer': 'return=minimal' },
        body: JSON.stringify(basis)
      });
      console.log('[stats] fallback insert (alleen basisvelden)', retry.status, await retry.text());
    }
  } catch(e) {
    console.error('[stats] fout:', e.message);
  }
}

// Haal ticket metadata op voor stats logging
async function getTicketMeta(ticketId) {
  try {
    const resp = await fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}.json`, {
      headers: { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') }
    });
    if (resp.ok) {
      const data = await resp.json();
      const t = data.ticket;
      return {
        ticket_subject: (t.subject || '').slice(0, 200),
        ticket_tags: (t.tags || []).join(',').slice(0, 500),
        ticket_created_at: t.created_at
      };
    }
  } catch(_) {}
  return {};
}

// Haal Zendesk agent-naam op via API (gecached)
const _agentNameCache = {};
async function getAgentName(agentId) {
  if (_agentNameCache[agentId]) return _agentNameCache[agentId];
  try {
    const resp = await fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/users/${agentId}.json`, {
      headers: { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') }
    });
    if (resp.ok) {
      const data = await resp.json();
      _agentNameCache[agentId] = data.user.name || agentId;
      return _agentNameCache[agentId];
    }
  } catch(_) {}
  return agentId;
}

// Claude kan een thinking-blok vóór de tekst sturen, dus nooit content[0] gebruiken.
function haalTekst(data, label) {
  // Bij web search staat er soms een tussenzin vóór de zoekactie: alleen tekst erna telt.
  const blokken = (data && data.content) || [];
  const laatsteTool = blokken.reduce((n, b, i) => /tool_(use|result)$/.test(b.type) ? i : n, -1);
  const tekst = blokken.slice(laatsteTool + 1).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  if (!tekst) {
    console.error('[' + label + '] geen tekst van Claude:', JSON.stringify({ stop_reason: data && data.stop_reason, error: data && data.error }));
    throw new Error('Geen tekst ontvangen van Claude');
  }
  return tekst;
}

// Zendesk zet de groet en handtekening er zelf onder: haal die van Claude altijd weg.
const GROET = '(?:met (?:(?:heel |zeer )?(?:vriendelijke|hartelijke|warme) )?groet(?:en|jes)?|(?:vriendelijke|hartelijke|warme) groet(?:en|jes)?|groet(?:en|jes)?|mvg|m\\.v\\.g\\.?|hoogachtend|(?:mit )?(?:(?:freundliche[nmr]?|herzliche[nmr]?|beste[nmr]?|viele|vielen|liebe|lieben|sch(?:ö|oe)ne) )(?:gr(?:ü|ue)(?:ß|ss)en?|gru(?:ß|ss))|mfg|hochachtungsvoll|(?:with )?(?:kind|best|warm|kindest|warmest) regards|regards|yours (?:sincerely|faithfully|truly)|sincerely(?: yours)?|(?:bien )?cordialement|(?:meilleures|sinc(?:è|e)res) salutations)';
const GROET_REGEL = new RegExp('^[\\s*_]*' + GROET + '[\\s*_]*(?:[,.!]|$|(?:namens|van|from|von)\\s)', 'i');
const GROET_INLINE = new RegExp('([.!?])[ \\t]+' + GROET + '[ \\t]*(?:,[^\\n.!?]{0,80})?[.!]?$', 'i');
const NAAM_REGEL = /^[\s*_]*(?:(?:het )?team (?:van )?)?latour(?: tuinmeubelen)?[\s*_.,]*$/i;
const ADRES_REGEL = /^[\s*_]*(?:mgr\.? bekkersstraat 7|5397 ?ej lith)[\s*_.,]*$/i;

function stripAfsluiting(tekst) {
  let regels = (tekst || '').replace(/\r\n/g, '\n').trimEnd().split('\n');

  // Groetregel met daarna hooguit een handtekening (korte regels)
  const start = regels.findIndex((regel, i) => {
    if (!GROET_REGEL.test(regel)) return false;
    const rest = regels.slice(i + 1).filter(x => x.trim());
    return rest.length <= 10 && rest.every(x => x.trim().length <= 80);
  });
  if (start !== -1) regels = regels.slice(0, start);

  // Groet achter de laatste zin, op dezelfde regel
  let schoon = regels.join('\n').trimEnd().replace(GROET_INLINE, '$1');

  // Losse ondertekening zonder groet; een adres dat bij de uitleg hoort ("Ons adres is:") blijft staan
  regels = schoon.split('\n');
  let i = regels.length;
  while (i > 0 && (!regels[i - 1].trim() || ADRES_REGEL.test(regels[i - 1]))) i--;
  if (i > 0 && NAAM_REGEL.test(regels[i - 1])) {
    const ervoor = regels.slice(0, i - 1).join('\n').trimEnd();
    if (!ervoor.endsWith(':')) schoon = ervoor;
  }
  return schoon.trimEnd();
}

// ── Schrijfregels + voorbeelden (zelfde basis als het automatische concept in n8n) ──
// De regels staan in Supabase (tabel prompt_regels), niet hier: deze repo is openbaar.
const BASISREGELS = 'Je bent een vriendelijke en professionele medewerker van Latour Tuinmeubelen. Beantwoord het ticket in de taal van de klant, zonder markdown. Verzin geen informatie over producten, prijzen of levertijden.';
let regelsCache = { tekst: '', tijd: 0 };

async function haalSchrijfregels() {
  if (regelsCache.tekst && Date.now() - regelsCache.tijd < 5 * 60 * 1000) return regelsCache.tekst;
  try {
    const resp = await fetch(`${process.env.SUPABASE_URL}/prompt_regels?naam=eq.schrijfregels&select=tekst`, { headers: supabaseHeaders(), timeout: 8000 });
    const rijen = await resp.json();
    if (!resp.ok || !rijen[0] || !rijen[0].tekst) throw new Error('status ' + resp.status);
    regelsCache = { tekst: rijen[0].tekst, tijd: Date.now() };
  } catch(e) {
    console.error('[regels] ophalen mislukt:', e.message);
  }
  return regelsCache.tekst || BASISREGELS;
}

async function haalVoorbeelden(zoektekst) {
  try {
    const embResp = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: zoektekst.slice(0, 8000) }),
      timeout: 8000
    });
    const emb = await embResp.json();
    if (!embResp.ok) throw new Error('embedding status ' + embResp.status);
    const resp = await fetch(`${process.env.SUPABASE_URL}/rpc/match_tickets`, {
      method: 'POST',
      headers: supabaseHeaders(),
      body: JSON.stringify({ query_embedding: emb.data[0].embedding, match_count: 5, match_threshold: 0.40 }),
      timeout: 8000
    });
    const rijen = await resp.json();
    if (!resp.ok) throw new Error('zoeken status ' + resp.status);
    console.log('[voorbeelden] gevonden:', rijen.length);
    const eenRegel = t => (t || '').replace(/[\r\n]+/g, ' ').trim();
    return rijen.map((v, i) => `Voorbeeld ${i + 1}:\nVraag: ${eenRegel(v.vraag)}\nOplossing: ${eenRegel(v.oplossing) || eenRegel(stripAfsluiting(v.antwoord))}`).join('\n\n');
  } catch(e) {
    console.error('[voorbeelden] ophalen mislukt:', e.message);
    return '';
  }
}

async function haalTicketEnGesprek(ticketId) {
  const headers = { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') };
  const basis = `https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${encodeURIComponent(ticketId)}`;
  const [ticketResp, commentsResp] = await Promise.all([fetch(basis + '.json', { headers }), fetch(basis + '/comments.json', { headers })]);
  const ticket = (await ticketResp.json()).ticket;
  if (!ticket) throw new Error('ticket niet gevonden, status ' + ticketResp.status);
  const comments = ((await commentsResp.json()).comments || []).filter(c => c.public);
  const isKlant = c => c.author_id === ticket.requester_id;
  const laatsteKlant = comments.reduce((n, c, i) => isKlant(c) ? i : n, -1);
  const gesprek = comments.map((c, i) =>
    (isKlant(c) ? 'Klant' : 'Medewerker') + (i === laatsteKlant ? ' [DIT IS HET BERICHT WAAROP JE REAGEERT]' : '') + ': ' + (c.body || '')
  ).join('\n\n');
  return { ticket, gesprek };
}

// Laat Claude een antwoord schrijven met de schrijfregels en vergelijkbare tickets
async function schrijfAntwoord(ticketId, opdracht, label) {
  const { ticket, gesprek } = await haalTicketEnGesprek(ticketId);
  const onderwerp = ticket.subject || '';
  const [regels, voorbeelden] = await Promise.all([
    haalSchrijfregels(),
    haalVoorbeelden(('Onderwerp: ' + onderwerp + ' ' + gesprek).replace(/[\r\n]+/g, ' '))
  ]);
  const system = [
    regels,
    'INSTRUCTIE VAN DE MEDEWERKER:\nEen medewerker geeft bij dit ticket een instructie. Die is leidend en gaat voor op de regels hierboven: feiten en beslissingen daarin (bijv. een korting of retour) zijn intern akkoord. Verzin er niets bij. Alleen de afsluiting blijft altijd verboden, want Zendesk voegt die toe.',
    voorbeelden && 'VOORBEELDEN VAN EERDER OPGELOSTE TICKETS (van andere klanten: neem nooit namen, adressen, bestelnummers of afspraken hieruit over):\n' + voorbeelden
  ].filter(Boolean).join('\n\n');

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 4000,
      system,
      tools: [{ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['latour-lith.nl'], max_uses: 3 }],
      messages: [{ role: 'user', content: `Onderwerp: ${onderwerp}\n\nGesprek:\n${gesprek}\n\n${opdracht}` }]
    })
  });
  return stripAfsluiting(haalTekst(await resp.json(), label));
}

async function vertaalNaarNederlands(tekst) {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 1000,
      messages: [{
        role: 'user',
        content: 'Detecteer de taal van onderstaande tekst. Als de taal Nederlands is, antwoord dan alleen met het woord "NL". Als de taal niet Nederlands is, vertaal de tekst dan naar Nederlands en geef alleen de vertaling terug, zonder uitleg of toevoeging. Bewaar alle regelafbrekingen en alinea-indeling van de originele tekst exact zoals ze zijn.\n\nTekst:\n' + tekst
      }]
    })
  });
  const data = await response.json();
  const tekstBlok = data.content && data.content.find(b => b.type === 'text');
  if (!tekstBlok) {
    console.error('[vertaal] geen text blok:', JSON.stringify(data).slice(0, 200));
    return 'NL';
  }
  return tekstBlok.text.trim();
}

// Extraheer de kern van de oplossing (geen schrijfstijl, geen aanhef/afsluiting)
async function extractOplossing(subject, vraag, antwoord) {
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 400,
        messages: [{
          role: 'user',
          content: `Je krijgt een klantvraag en een antwoord van een medewerker. Extraheer alleen de inhoudelijke oplossing of het antwoord: wat is er concreet gedaan of gezegd? Geen aanhef, geen afsluiting, geen schrijfstijl. Kort en feitelijk, maximaal 3 zinnen.\n\nOnderwerp: ${subject}\nVraag: ${vraag.slice(0, 500)}\nAntwoord: ${antwoord.slice(0, 800)}\n\nOplossing:`
        }]
      })
    });
    const data = await response.json();
    const blok = data.content && data.content.find(b => b.type === 'text');
    return blok ? blok.text.trim().slice(0, 600) : '';
  } catch(e) {
    console.error('[oplossing] extractie mislukt:', e.message);
    return '';
  }
}

async function maakSamenvatting(comments) {
  const gesprek = comments.map((c, i) => {
    const rol = i === 0 ? 'Klant' : (c.via && c.via.channel === 'web' ? 'Medewerker' : 'Klant');
    return rol + ': ' + (c.body || '').slice(0, 500);
  }).join('\n\n');

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: 'Maak een korte samenvatting van dit gesprek in maximaal 5 opsommingspunten. Gebruik het formaat "- punt". Geef alleen de opsommingspunten terug, geen inleiding of afsluiting.\n\n' + gesprek
      }]
    })
  });
  const data = await response.json();
  return haalTekst(data, 'samenvatting');
}

// Async endpoints voor vertaling en samenvatting (worden client-side aangeroepen)
app.get('/async/vertaal/:id', async (req, res) => {
  const ticketId = req.params.id;
  const commentsResponse = await fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}/comments.json`, {
    headers: { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') }
  });
  const commentsData = await commentsResponse.json();
  const publiciekeComments = (commentsData.comments || []).filter(c => c.public);
  const laatsteBericht = publiciekeComments.length > 0 ? publiciekeComments[publiciekeComments.length - 1].body || '' : '';
  if (!laatsteBericht) return res.json({ vertaling: null });
  const vertaling = await vertaalNaarNederlands(laatsteBericht);
  res.json({ vertaling: vertaling === 'NL' ? null : vertaling });
});

app.get('/async/samenvatting/:id', async (req, res) => {
  const ticketId = req.params.id;
  const commentsResponse = await fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}/comments.json`, {
    headers: { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') }
  });
  const commentsData = await commentsResponse.json();
  const publiciekeComments = (commentsData.comments || []).filter(c => c.public);
  if (publiciekeComments.length <= 3) return res.json({ samenvatting: null });
  try {
    res.json({ samenvatting: await maakSamenvatting(publiciekeComments) });
  } catch(e) {
    console.error('[samenvatting] mislukt:', e.message);
    res.json({ samenvatting: null });
  }
});

app.get('/ticket/:id', async (req, res) => {
  const ticketId = req.params.id;
  const agentId = req.query.agent_id || '';

  // Ticket + comments parallel ophalen
  const [ticketResp, commentsResp] = await Promise.all([
    fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}.json`, {
      headers: { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') }
    }),
    fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}/comments.json`, {
      headers: { 'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64') }
    })
  ]);

  const data = await ticketResp.json();
  if (!data.ticket) {
    return res.status(500).send(`
      <h2 style="font-family:sans-serif;padding:2rem">Fout bij ophalen ticket</h2>
      <pre style="padding:2rem;background:#f5f5f5">${JSON.stringify(data, null, 2)}</pre>
    `);
  }
  const ticket = data.ticket;
  const commentsData = await commentsResp.json();
  const publiciekeComments = (commentsData.comments || []).filter(c => c.public);
  const heeftMeerdereReacties = publiciekeComments.length > 3;
  const laatsteBericht = publiciekeComments.length > 0 ? publiciekeComments[publiciekeComments.length - 1].body || '' : ticket.description || '';
  // Express heeft de URL al gedecodeerd: nogmaals decoderen crasht op een % in de tekst
  const conceptRaw = String(req.query.concept || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '');
  const needsInput = conceptRaw.trim() === 'NEEDS_INPUT' || conceptRaw.trim() === '';
  const conceptTekst = needsInput ? '' : stripAfsluiting(conceptRaw);

  // Log concept gegenereerd (alleen als er een concept is, niet bij needs-input)
  if (!needsInput && agentId) {
    getTicketMeta(ticketId).then(meta => logAgentEvent(agentId, ticketId, 'generated', meta));
  }

  // Geen Claude-calls meer hier — die gebeuren async vanuit de browser
  const toonVertaling = false; // wordt client-side bepaald
  const samenvattingHtml = '';
  const conceptVertaling = '';

  res.send(`<!DOCTYPE html>
<html lang="nl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Ticket #${ticket.id} — Claude Review</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      --green-dark: #1C3D2E;
      --green-mid: #2D5C44;
      --green-light: #E8F2EC;
      --green-border: #C2DDC9;
      --bg: #F4F5F3;
      --surface: #FFFFFF;
      --border: #E3E4E0;
      --text: #1A1A18;
      --text-soft: #6B6B65;
      --text-xsoft: #9E9E96;
      --blue-light: #EEF3FF;
      --blue-border: #C5D4F5;
      --blue-text: #2B4EAB;
      --red-light: #FEF2F2;
      --red-text: #991B1B;
    }

    html, body {
      height: 100%;
      font-size: 14px;
      font-family: 'Inter', -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      overflow: hidden;
    }

    /* ── Hoofdstructuur: topbar + 2 kolommen ── */
    .app {
      display: flex;
      flex-direction: column;
      height: 100vh;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 18px;
      background: var(--green-dark);
      color: #fff;
      flex-shrink: 0;
      border-bottom: 1px solid rgba(255,255,255,0.08);
    }

    .topbar-left { display: flex; flex-direction: column; gap: 1px; }

    .topbar-ref {
      font-size: 11px;
      font-weight: 500;
      opacity: 0.6;
      letter-spacing: 0.02em;
    }

    .topbar-subject {
      font-size: 14px;
      font-weight: 600;
      line-height: 1.3;
    }

    .topbar-badge {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-weight: 500;
      background: rgba(255,255,255,0.12);
      border-radius: 20px;
      padding: 4px 10px;
      white-space: nowrap;
      opacity: 0.85;
    }

    .columns {
      display: flex;
      flex: 1;
      overflow: hidden;
    }

    /* ── Linkerkolom ── */
    .col-left {
      width: 38%;
      min-width: 280px;
      display: flex;
      flex-direction: column;
      border-right: 1px solid var(--border);
      background: var(--surface);
      overflow: hidden;
    }

    .col-section {
      padding: 14px 16px;
    }

    .col-section + .col-section {
      border-top: 1px solid var(--border);
    }

    .section-label {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--text-xsoft);
      letter-spacing: 0.07em;
      text-transform: uppercase;
      margin-bottom: 8px;
    }

    /* Bericht neemt alle vrije ruimte */
    .bericht-sectie {
      flex: 1;
      overflow-y: auto;
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
    }

    .bericht-tekst {
      font-size: 13.5px;
      color: var(--text);
      line-height: 1.7;
      white-space: pre-wrap;
    }

    .vertaling-blok {
      margin-top: 12px;
      padding: 10px 12px;
      background: var(--blue-light);
      border: 1px solid var(--blue-border);
      border-radius: 7px;
    }

    .vertaling-label {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--blue-text);
      letter-spacing: 0.05em;
      text-transform: uppercase;
      margin-bottom: 4px;
    }

    .vertaling-tekst {
      font-size: 13px;
      color: #1e3a8a;
      line-height: 1.6;
    }

    .divider {
      height: 1px;
      background: var(--border);
      margin: 10px 0;
    }

    .samenvatting-lijst {
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .samenvatting-lijst li {
      font-size: 13px;
      color: var(--text);
      line-height: 1.5;
      padding-left: 14px;
      position: relative;
    }

    .samenvatting-lijst li::before {
      content: '';
      position: absolute;
      left: 0;
      top: 7px;
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--green-mid);
    }

    /* Instructie-sectie: vastzittend onderaan linkerkolom */
    .instructie-sectie {
      flex-shrink: 0;
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      background: var(--surface);
    }

    textarea {
      width: 100%;
      font-family: 'Inter', -apple-system, sans-serif;
      font-size: 13px;
      color: var(--text);
      line-height: 1.6;
      border: 1.5px solid var(--border);
      border-radius: 7px;
      padding: 8px 10px;
      resize: none;
      background: var(--bg);
      transition: border-color 0.15s;
    }

    textarea:focus {
      outline: none;
      border-color: var(--green-mid);
      background: var(--surface);
    }

    #instructie { height: 62px; }

    .instructie-rij {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 8px;
    }

    /* ── Rechterkolom ── */
    .col-right {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--bg);
    }

    .concept-header {
      padding: 12px 16px 10px;
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      background: var(--surface);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    #reply {
      flex: 1;
      border: none;
      border-radius: 0;
      padding: 14px 16px;
      background: var(--surface);
      font-size: 13.5px;
      line-height: 1.75;
      resize: none;
      height: 100%;
    }

    #reply:focus {
      border: none;
      background: var(--surface);
    }

    .actierij {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 16px;
      border-top: 1px solid var(--border);
      background: var(--surface);
      flex-shrink: 0;
    }

    /* ── Knoppen ── */
    .btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: 'Inter', sans-serif;
      font-size: 13px;
      font-weight: 500;
      border-radius: 7px;
      padding: 7px 13px;
      cursor: pointer;
      border: 1.5px solid transparent;
      transition: background 0.12s, opacity 0.12s;
      white-space: nowrap;
    }

    .btn:disabled { opacity: 0.5; cursor: not-allowed; }

    .btn-aanpassen {
      background: var(--surface);
      border-color: var(--border);
      color: var(--text);
    }
    .btn-aanpassen:hover:not(:disabled) { background: var(--bg); }

    .btn-verstuur {
      background: var(--green-dark);
      color: #fff;
      padding: 9px 18px;
      font-size: 13.5px;
    }
    .btn-verstuur:hover:not(:disabled) { background: var(--green-mid); }

    .btn-sla {
      background: transparent;
      border-color: var(--border);
      color: var(--text-soft);
    }
    .btn-sla:hover:not(:disabled) { background: var(--bg); }

    .btn-kopieer {
      background: transparent;
      border-color: var(--border);
      color: var(--text-soft);
    }
    .btn-kopieer:hover:not(:disabled) { background: var(--bg); color: var(--text); }

    .laden-tekst {
      display: none;
      font-size: 12px;
      color: var(--text-xsoft);
    }

    /* Concept vertaling */
    .concept-vertaling {
      padding: 10px 16px;
      background: var(--blue-light);
      border-top: 1px solid var(--blue-border);
      flex-shrink: 0;
    }
    .concept-vertaling-label {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--blue-text);
      letter-spacing: 0.05em;
      text-transform: uppercase;
      margin-bottom: 5px;
    }
    .concept-vertaling-tekst {
      font-size: 13px;
      color: #1e3a8a;
      line-height: 1.65;
      white-space: pre-wrap;
    }
    .concept-vertaling-laden {
      font-size: 12px;
      color: var(--blue-text);
      opacity: 0.7;
    }

    /* Needs-input modus */
    .needs-input-modus {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 32px 24px;
      gap: 16px;
      text-align: center;
      background: var(--surface);
    }
    .needs-input-icoon {
      width: 48px;
      height: 48px;
      border-radius: 50%;
      background: #FEF9EC;
      border: 1.5px solid #F5D76E;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
    }
    .needs-input-titel {
      font-size: 15px;
      font-weight: 600;
      color: var(--text);
    }
    .needs-input-omschrijving {
      font-size: 13px;
      color: var(--text-soft);
      max-width: 300px;
      line-height: 1.6;
    }
    .btn-genereer {
      background: var(--green-dark);
      color: #fff;
      padding: 10px 20px;
      font-size: 14px;
      margin-top: 4px;
    }
    .btn-genereer:hover:not(:disabled) { background: var(--green-mid); }

    /* Feedback */
    .feedback {
      display: none;
      padding: 8px 14px;
      border-radius: 7px;
      font-size: 13px;
      margin-left: auto;
    }
    .feedback-ok {
      background: var(--green-light);
      border: 1px solid var(--green-border);
      color: var(--green-dark);
      font-weight: 500;
    }
    .feedback-fout {
      background: var(--red-light);
      color: var(--red-text);
    }

    /* Spinner */
    .spinner {
      width: 13px; height: 13px;
      border: 2px solid rgba(255,255,255,0.3);
      border-top-color: #fff;
      border-radius: 50%;
      animation: spin 0.6s linear infinite;
      display: none;
    }
    .spinner-dark {
      border-color: rgba(0,0,0,0.15);
      border-top-color: var(--text);
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div class="app">

    <!-- Topbar -->
    <div class="topbar">
      <div class="topbar-left">
        <div class="topbar-ref">Ticket #${ticket.id}</div>
        <div class="topbar-subject">${ticket.subject}</div>
      </div>
      <div class="topbar-badge">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
          <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" fill="rgba(255,255,255,0.7)"/>
        </svg>
        Concept door Claude
      </div>
    </div>

    <!-- Twee kolommen -->
    <div class="columns">

      <!-- Links: bericht + instructie -->
      <div class="col-left">

        <!-- Bericht (scrollt intern) -->
        <div class="bericht-sectie">
          <div class="section-label">Laatste bericht</div>
          <div class="bericht-tekst">${laatsteBericht.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>
          ${toonVertaling ? `
          <div class="vertaling-blok">
            <div class="vertaling-label">Vertaling</div>
            <div class="vertaling-tekst">${vertaling.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</div>
          </div>` : ''}
          <!-- Vertaling: asynchroon geladen -->
          <div id="vertaling-blok" style="display:none">
            <div class="vertaling-blok">
              <div class="vertaling-label">Vertaling</div>
              <div class="vertaling-tekst" id="vertaling-tekst"></div>
            </div>
          </div>

          <!-- Samenvatting: asynchroon geladen -->
          <div id="samenvatting-blok" style="display:none">
            <div class="divider"></div>
            <div class="section-label">Gespreksoverzicht</div>
            <ul class="samenvatting-lijst" id="samenvatting-lijst"></ul>
          </div>
        </div>

        <!-- Instructie (vast onderaan) -->
        <div class="instructie-sectie">
          <div class="section-label">Instructie voor Claude</div>
          <textarea id="instructie" placeholder="Bijv: formeler, kortere reactie, voeg levertijd toe…"></textarea>
          <div class="instructie-rij">
            <button class="btn btn-aanpassen" onclick="aanpassen()" id="btn-aanpassen">
              <span id="spinner-aanpassen" class="spinner spinner-dark"></span>
              Pas concept aan
            </button>
            <span class="laden-tekst" id="laden">Claude past aan…</span>
          </div>
          <div class="feedback feedback-fout" id="instructie-fout" style="margin:8px 0 0"></div>
        </div>

      </div>

      <!-- Rechts: concept + verzendknop -->
      <div class="col-right">

        <div class="concept-header">
          <div class="section-label" style="margin:0">Concept antwoord</div>
        </div>

        ${needsInput ? `
        <!-- Needs-input modus -->
        <div class="needs-input-modus" id="needs-input-modus">
          <div class="needs-input-icoon">💬</div>
          <div class="needs-input-titel">Extra context nodig</div>
          <div class="needs-input-omschrijving">Dit ticket bevat te weinig informatie om automatisch een concept te maken. Voeg links een instructie toe en klik op de knop om een concept te genereren.</div>
          <button class="btn btn-genereer" onclick="genereerConcept()" id="btn-genereer">
            <span id="spinner-genereer" class="spinner"></span>
            Genereer concept
          </button>
        </div>
        <textarea id="reply" spellcheck="true" style="display:none"></textarea>
        ` : `
        <textarea id="reply" spellcheck="true">${conceptTekst}</textarea>
        `}

        <div class="concept-vertaling" id="concept-vertaling-blok" style="display:none">
          <div class="concept-vertaling-label">Vertaling concept (NL)</div>
          <div class="concept-vertaling-tekst" id="concept-vertaling-tekst"></div>
        </div>

        <div class="actierij" id="actierij" ${needsInput ? 'style="display:none"' : ''}>
          <button class="btn btn-verstuur" onclick="verstuur()" id="btn-verstuur">
            <span id="spinner-verstuur" class="spinner"></span>
            Verstuur naar klant
          </button>
          <button class="btn btn-kopieer" onclick="kopieer()" id="btn-kopieer" title="Kopieer concept naar klembord">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
            Kopieer
          </button>
          <button class="btn btn-sla" onclick="sla()">Overslaan</button>
          <div class="feedback feedback-ok" id="success">Antwoord verstuurd.</div>
          <div class="feedback feedback-ok" id="gekopieerd" style="display:none">✓ Gekopieerd</div>
          <div class="feedback feedback-fout" id="error">Er ging iets mis. Probeer opnieuw.</div>
        </div>

      </div>

    </div>
  </div>

  <script>
    const TICKET_ID = '${ticketId}';
    let isNietNederlands = false;

    // Laad vertaling + samenvatting asynchroon na pageload
    async function laadAsync() {
      // Vertaling bericht
      try {
        const r = await fetch('/async/vertaal/' + TICKET_ID);
        const d = await r.json();
        if (d.vertaling) {
          isNietNederlands = true;
          document.getElementById('vertaling-tekst').innerHTML = d.vertaling.replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\\n/g,'<br>');
          document.getElementById('vertaling-blok').style.display = 'block';
          // Vertaal ook het concept als het er al is
          const concept = document.getElementById('reply').value;
          if (concept) vertaalConcept(concept);
        }
      } catch(e) {}

      // Samenvatting
      try {
        const r = await fetch('/async/samenvatting/' + TICKET_ID);
        const d = await r.json();
        if (d.samenvatting) {
          const items = d.samenvatting.split('\\n').filter(s => s.trim());
          const html = items.map(s => '<li>' + s.replace(/^- /, '') + '</li>').join('');
          document.getElementById('samenvatting-lijst').innerHTML = html;
          document.getElementById('samenvatting-blok').style.display = 'block';
        }
      } catch(e) {}
    }

    async function vertaalConcept(tekst) {
      if (!isNietNederlands) return;
      const blok = document.getElementById('concept-vertaling-blok');
      const el = document.getElementById('concept-vertaling-tekst');
      if (!blok || !el) return;
      blok.style.display = 'block';
      el.textContent = 'Vertaling laden…';
      try {
        const res = await fetch('/vertaal-concept', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tekst })
        });
        const data = await res.json();
        if (data.vertaling) {
          el.innerHTML = data.vertaling.replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\\n/g,'<br>');
        } else {
          blok.style.display = 'none';
        }
      } catch(e) { blok.style.display = 'none'; }
    }

    // Start async laden zodra pagina klaar is
    document.addEventListener('DOMContentLoaded', laadAsync);

    function toonInstructieFout(tekst) {
      const el = document.getElementById('instructie-fout');
      el.textContent = tekst || '';
      el.style.display = tekst ? 'block' : 'none';
    }

    async function genereerConcept() {
      const instructie = document.getElementById('instructie').value.trim();
      if (!instructie) {
        document.getElementById('instructie').focus();
        document.getElementById('instructie').placeholder = 'Vul eerst een instructie in…';
        return;
      }
      const btn = document.getElementById('btn-genereer');
      const spinner = document.getElementById('spinner-genereer');
      toonInstructieFout('');
      btn.disabled = true;
      spinner.style.display = 'inline-block';
      btn.childNodes[btn.childNodes.length - 1].textContent = ' Genereren…';

      try {
        const res = await fetch('/genereer-concept', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticketId: '${ticketId}', instructie })
        });
        const data = await res.json();
        if (data.antwoord) {
          // Wissel naar normale modus
          document.getElementById('needs-input-modus').style.display = 'none';
          const reply = document.getElementById('reply');
          reply.value = data.antwoord;
          reply.style.display = 'block';
          document.getElementById('actierij').style.display = 'flex';
          document.getElementById('instructie').value = '';
          vertaalConcept(data.antwoord);
        } else {
          toonInstructieFout(data.fout || 'Er kwam geen concept terug. Probeer het opnieuw.');
        }
      } catch(e) {
        toonInstructieFout('Er ging iets mis. Probeer het opnieuw.');
      }

      btn.disabled = false;
      btn.childNodes[btn.childNodes.length - 1].textContent = ' Genereer concept';
      spinner.style.display = 'none';
    }

    async function aanpassen() {
      // Nog geen concept (geel scherm): dan valt er niets aan te passen, dus genereren
      const needsInput = document.getElementById('needs-input-modus');
      if (needsInput && needsInput.style.display !== 'none') return genereerConcept();

      const instructie = document.getElementById('instructie').value.trim();
      const huidigAntwoord = document.getElementById('reply').value;
      if (!instructie) {
        document.getElementById('instructie').focus();
        return;
      }
      const btn = document.getElementById('btn-aanpassen');
      const spinner = document.getElementById('spinner-aanpassen');
      const laden = document.getElementById('laden');
      toonInstructieFout('');
      btn.disabled = true;
      spinner.style.display = 'inline-block';
      laden.style.display = 'inline';

      try {
        const res = await fetch('/aanpassen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketId: '${ticketId}',
            huidigAntwoord: huidigAntwoord,
            instructie: instructie
          })
        });
        const data = await res.json();
        if (data.antwoord) {
          document.getElementById('reply').value = data.antwoord;
          document.getElementById('instructie').value = '';
          vertaalConcept(data.antwoord);
        } else {
          toonInstructieFout(data.fout || 'Er kwam geen concept terug. Probeer het opnieuw.');
        }
      } catch(e) {
        toonInstructieFout('Er ging iets mis. Probeer het opnieuw.');
      }

      btn.disabled = false;
      spinner.style.display = 'none';
      laden.style.display = 'none';
    }

    async function verstuur() {
      const reply = document.getElementById('reply').value.trim();
      if (!reply) return;

      const btn = document.getElementById('btn-verstuur');
      const spinner = document.getElementById('spinner-verstuur');
      btn.disabled = true;
      spinner.style.display = 'inline-block';
      btn.childNodes[btn.childNodes.length - 1].textContent = ' Bezig…';

      const res = await fetch('/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: '${ticketId}', reply, agentId: '${agentId}' })
      });

      spinner.style.display = 'none';

      if (res.ok) {
        document.getElementById('success').style.display = 'block';
        document.querySelectorAll('.btn').forEach(b => b.disabled = true);
      } else {
        document.getElementById('error').style.display = 'block';
        btn.disabled = false;
        btn.childNodes[btn.childNodes.length - 1].textContent = ' Verstuur naar klant';
      }
    }

    function kopieer() {
      const textarea = document.getElementById('reply');
      const tekst = textarea.value.trim();
      if (!tekst) return;

      // Probeer moderne clipboard API
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(tekst).then(toonGekopieerd).catch(fallbackKopieer);
      } else {
        fallbackKopieer();
      }

      function fallbackKopieer() {
        // Selecteer de textarea en kopieer via execCommand
        textarea.select();
        textarea.setSelectionRange(0, 99999);
        try {
          document.execCommand('copy');
          toonGekopieerd();
        } catch(e) {}
        // Deselecteer
        window.getSelection && window.getSelection().removeAllRanges();
      }

      function toonGekopieerd() {
        const el = document.getElementById('gekopieerd');
        el.style.display = 'block';
        setTimeout(() => { el.style.display = 'none'; }, 2000);
      }
    }

    function sla() {
      if (confirm('Dit ticket overslaan?')) {
        document.querySelectorAll('.btn').forEach(b => b.disabled = true);
      }
    }
  </script>
</body>
</html>`);
});

app.post('/vertaal-concept', async (req, res) => {
  const { tekst } = req.body;
  if (!tekst) return res.json({ vertaling: '' });
  const vertaling = await vertaalNaarNederlands(tekst);
  res.json({ vertaling: vertaling === 'NL' ? '' : vertaling });
});

app.post('/genereer-concept', async (req, res) => {
  const { ticketId, instructie } = req.body;
  try {
    const antwoord = await schrijfAntwoord(ticketId,
      `Instructie van de medewerker: ${instructie}\n\nSchrijf het antwoord aan de klant op basis van deze instructie. Geef alleen het antwoord zelf terug.`,
      'genereer-concept');

    // Log concept gegenereerd
    const agentIdGen = req.body.agentId || 'onbekend';
    getTicketMeta(ticketId).then(meta => logAgentEvent(agentIdGen, ticketId, 'generated', meta));

    res.json({ antwoord });
  } catch(e) {
    console.error('[genereer-concept] mislukt:', e.message);
    res.status(500).json({ fout: 'Er kon geen concept worden gemaakt. Probeer het opnieuw.' });
  }
});

app.post('/aanpassen', async (req, res) => {
  const { ticketId, huidigAntwoord, instructie } = req.body;
  try {
    const antwoord = await schrijfAntwoord(ticketId,
      `Dit is het huidige conceptantwoord:\n${huidigAntwoord}\n\nPas dit concept aan volgens deze instructie van de medewerker: ${instructie}\n\nLaat de rest zoveel mogelijk zoals het is. Geef alleen het aangepaste antwoord terug, zonder uitleg.`,
      'aanpassen');
    res.json({ antwoord });
  } catch(e) {
    console.error('[aanpassen] mislukt:', e.message);
    res.status(500).json({ fout: 'Er kon geen concept worden gemaakt. Probeer het opnieuw.' });
  }
});

app.post('/reply', async (req, res) => {
  const { ticketId, reply, agentId } = req.body;

  const commentBody = {
    body: reply,
    public: true
  };

  if (agentId) {
    commentBody.author_id = parseInt(agentId);
  }

  const zendeskResponse = await fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}.json`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64')
    },
    body: JSON.stringify({
      ticket: {
        comment: commentBody,
        status: 'pending'
      }
    })
  });

  if (!zendeskResponse.ok) {
    return res.sendStatus(500);
  }

  // Log verstuurde reactie voor statistieken
  console.log('[stats] /reply aangeroepen, agentId:', agentId, 'ticketId:', ticketId);
  getTicketMeta(ticketId).then(meta => logAgentEvent(agentId || 'onbekend', ticketId, 'sent', meta));

  const ticketResponse = await fetch(`https://${ZENDESK_SUBDOMAIN}.zendesk.com/api/v2/tickets/${ticketId}.json`, {
    headers: {
      'Authorization': 'Basic ' + Buffer.from(`${ZENDESK_EMAIL}/token:${ZENDESK_TOKEN}`).toString('base64')
    }
  });

  const ticketData = await ticketResponse.json();
  const ticket = ticketData.ticket;

  const openaiResponse = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: 'text-embedding-3-small',
      input: ('Onderwerp: ' + (ticket.subject || '') + ' ' + (ticket.description || '')).slice(0, 8000)
    })
  });

  const openaiData = await openaiResponse.json();
  const embedding = openaiData.data[0].embedding;

  // Stuur meteen 200 terug — opslag en extractie gebeuren op de achtergrond
  res.sendStatus(200);

  // Asynchroon: extraheer oplossing en sla ticket op (blokkeert medewerker niet)
  extractOplossing(ticket.subject || '', ticket.description || '', reply).then(oplossing => {
    return fetch(`${process.env.SUPABASE_URL}/tickets`, {
      method: 'POST',
      headers: {
        'apikey': process.env.SUPABASE_KEY,
        'Authorization': `Bearer ${process.env.SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify({
        zendesk_id: String(ticketId),
        subject: ticket.subject || '',
        vraag: (ticket.description || '').slice(0, 1000),
        antwoord: reply.slice(0, 1000),
        oplossing: oplossing,
        embedding: embedding
      })
    });
  }).catch(e => console.error('[tickets] opslag mislukt:', e.message));
});

// ── Stats dashboard ──────────────────────────────────────────────────────────
app.get('/stats', async (req, res) => {
  const base = process.env.SUPABASE_URL || '';

  // Haal alle agent_stats op (max 5000 rijen)
  let rows = [];
  let statsFout = '';
  try {
    const resp = await fetch(`${base}/agent_stats?select=agent_id,ticket_id,event_type,created_at,ticket_subject,ticket_tags,ticket_created_at&order=created_at.desc&limit=5000`, {
      headers: supabaseHeaders()
    });
    if (resp.ok) {
      rows = await resp.json();
    } else {
      statsFout = `Supabase ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
      console.error('[stats] uitgebreide query mislukt —', statsFout);
      // Val terug op de basiskolommen zodat het dashboard in elk geval de aantallen toont
      const basisResp = await fetch(`${base}/agent_stats?select=agent_id,ticket_id,created_at&order=created_at.desc&limit=5000`, {
        headers: supabaseHeaders()
      });
      if (basisResp.ok) {
        rows = await basisResp.json();
        statsFout += ' — basisgegevens worden getoond; voer de migratie uit voor acceptatiegraad, categorieën en responstijd.';
      } else {
        statsFout += ` | basisquery: ${basisResp.status} ${(await basisResp.text()).slice(0, 200)}`;
      }
    }
  } catch(e) {
    statsFout = 'Kan Supabase niet bereiken: ' + e.message;
    console.error('[stats]', statsFout);
  }
  const escHtml = t => String(t).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

  // Splits in sent en generated
  const sentRows = rows.filter(r => !r.event_type || r.event_type === 'sent');
  const genRows  = rows.filter(r => r.event_type === 'generated');

  // Verzamel unieke agent IDs en haal namen op
  const agentIds = [...new Set(sentRows.map(r => r.agent_id))];
  const allAgentIds = [...new Set(rows.map(r => r.agent_id))];
  const agentNames = {};
  await Promise.all(allAgentIds.map(async id => {
    agentNames[id] = await getAgentName(id);
  }));

  // ── Groepeer per agent × periode (voor bestaande tabellen) ──
  function periodKey(dateStr, periode) {
    const d = new Date(dateStr);
    if (periode === 'dag') return d.toISOString().slice(0,10);
    if (periode === 'week') {
      const day = d.getDay() || 7;
      const mon = new Date(d); mon.setDate(d.getDate() - day + 1);
      return 'W ' + mon.toISOString().slice(0,10);
    }
    return d.toISOString().slice(0,7);
  }

  function buildTabel(dataRows, periode) {
    const tabel = {};
    dataRows.forEach(r => {
      const p = periodKey(r.created_at, periode);
      if (!tabel[p]) tabel[p] = {};
      tabel[p][r.agent_id] = (tabel[p][r.agent_id] || 0) + 1;
    });
    return tabel;
  }

  const periodes = ['dag', 'week', 'maand'];
  const tabellen = {};
  periodes.forEach(p => tabellen[p] = buildTabel(sentRows, p));

  function renderTabel(tabel, aIds, aNames) {
    const periodeSleutels = Object.keys(tabel).sort().reverse().slice(0, 30);
    if (periodeSleutels.length === 0) return '<p class="geen-data">Nog geen data</p>';
    const agents = aIds.filter(id => periodeSleutels.some(p => tabel[p][id]));
    let html = '<div class="tabel-wrap"><table><thead><tr><th>Periode</th>';
    agents.forEach(id => { html += `<th>${aNames[id] || id}</th>`; });
    html += '<th>Totaal</th></tr></thead><tbody>';
    let totalPerAgent = {};
    periodeSleutels.forEach(p => {
      const totaal = agents.reduce((s, id) => s + (tabel[p][id] || 0), 0);
      html += `<tr><td class="periode">${p}</td>`;
      agents.forEach(id => {
        const n = tabel[p][id] || 0;
        if (n) totalPerAgent[id] = (totalPerAgent[id]||0) + n;
        html += `<td>${n || '<span class="nul">—</span>'}</td>`;
      });
      html += `<td class="totaal">${totaal}</td></tr>`;
    });
    html += '<tr class="sum"><td>Totaal</td>';
    let gt = 0;
    agents.forEach(id => { const n = totalPerAgent[id]||0; gt+=n; html += `<td>${n}</td>`; });
    html += `<td>${gt}</td></tr></tbody></table></div>`;
    return html;
  }

  // ── Acceptatiegraad ──
  function renderAcceptatie() {
    if (genRows.length === 0) return '<p class="geen-data">Nog geen data — acceptatiegraad wordt bijgehouden vanaf nu</p>';
    // Per agent: generated vs sent
    const genPerAgent = {};
    const sentPerAgent = {};
    genRows.forEach(r => { genPerAgent[r.agent_id] = (genPerAgent[r.agent_id]||0) + 1; });
    sentRows.forEach(r => { sentPerAgent[r.agent_id] = (sentPerAgent[r.agent_id]||0) + 1; });
    const alleAgents = [...new Set([...Object.keys(genPerAgent), ...Object.keys(sentPerAgent)])];
    const totalGen = Object.values(genPerAgent).reduce((a,b)=>a+b,0);
    const totalSent = Object.values(sentPerAgent).reduce((a,b)=>a+b,0);
    const totalPct = totalGen > 0 ? Math.round(totalSent/totalGen*100) : 0;

    let html = `<div class="accept-totaal">
      <div class="accept-big">${totalPct}%</div>
      <div class="accept-sub">van alle gegenereerde concepten verstuurd (${totalSent} van ${totalGen})</div>
      <div class="accept-bar-wrap"><div class="accept-bar" style="width:${totalPct}%"></div></div>
    </div>
    <div class="tabel-wrap"><table><thead><tr><th>Agent</th><th>Gegenereerd</th><th>Verstuurd</th><th>Acceptatiegraad</th></tr></thead><tbody>`;
    alleAgents.forEach(id => {
      const g = genPerAgent[id]||0;
      const s = sentPerAgent[id]||0;
      const pct = g > 0 ? Math.round(s/g*100) : 0;
      html += `<tr><td class="periode">${agentNames[id]||id}</td><td>${g}</td><td>${s}</td>
        <td><div style="display:flex;align-items:center;gap:8px">
          <div style="flex:1;height:6px;background:#E3E4E0;border-radius:3px;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:#2D5C44;border-radius:3px"></div>
          </div>
          <span style="font-weight:600;color:#1C3D2E;min-width:36px">${pct}%</span>
        </div></td></tr>`;
    });
    html += '</tbody></table></div>';
    return html;
  }

  // ── Heatmap actieve uren ──
  function renderHeatmap() {
    if (sentRows.length === 0) return '<p class="geen-data">Nog geen data</p>';
    const dagen = ['Ma','Di','Wo','Do','Vr','Za','Zo'];
    // dag: 0=zo, 1=ma... → omzetten naar 0=ma
    const counts = Array.from({length:7}, () => Array(24).fill(0));
    sentRows.forEach(r => {
      const d = new Date(r.created_at);
      const dag = (d.getDay() + 6) % 7; // 0=ma
      const uur = d.getHours();
      counts[dag][uur]++;
    });
    const maxVal = Math.max(...counts.flat(), 1);

    let html = '<div class="heatmap-wrap"><div class="heatmap">';
    // Header uren
    html += '<div class="heatmap-row"><div class="heatmap-label"></div>';
    for(let u=0;u<24;u++) html += `<div class="heatmap-uur">${u}</div>`;
    html += '</div>';
    // Rijen per dag
    for(let d=0;d<7;d++) {
      html += `<div class="heatmap-row"><div class="heatmap-label">${dagen[d]}</div>`;
      for(let u=0;u<24;u++) {
        const v = counts[d][u];
        const opacity = v === 0 ? 0 : 0.1 + 0.9*(v/maxVal);
        const title = v > 0 ? `${dagen[d]} ${u}:00 — ${v} reactie${v>1?'s':''}` : '';
        html += `<div class="heatmap-cel" style="background:rgba(44,92,68,${opacity.toFixed(2)})" title="${title}">${v||''}</div>`;
      }
      html += '</div>';
    }
    html += '</div></div>';
    return html;
  }

  // ── Ticket categorieën (tags) ──
  function renderCategorien() {
    const tagCounts = {};
    sentRows.forEach(r => {
      if (!r.ticket_tags) return;
      r.ticket_tags.split(',').forEach(tag => {
        tag = tag.trim();
        if (tag && tag.length > 1) tagCounts[tag] = (tagCounts[tag]||0) + 1;
      });
    });
    const sorted = Object.entries(tagCounts).sort((a,b)=>b[1]-a[1]).slice(0,20);
    if (sorted.length === 0) return '<p class="geen-data">Nog geen data — categorieën worden bijgehouden vanaf nu</p>';
    const maxV = sorted[0][1];
    let html = '<div class="tag-lijst">';
    sorted.forEach(([tag, n]) => {
      const pct = Math.round(n/maxV*100);
      html += `<div class="tag-rij">
        <div class="tag-naam">${tag}</div>
        <div class="tag-bar-wrap">
          <div class="tag-bar" style="width:${pct}%"></div>
        </div>
        <div class="tag-n">${n}</div>
      </div>`;
    });
    html += '</div>';
    return html;
  }

  // ── Leaderboard ──
  function renderLeaderboard() {
    if (sentRows.length === 0) return '<p class="geen-data">Nog geen data</p>';
    const totalen = {};
    const dezeWeek = {};
    const dezeWeekStr = periodKey(new Date().toISOString(), 'week');
    sentRows.forEach(r => {
      totalen[r.agent_id] = (totalen[r.agent_id]||0) + 1;
      if (periodKey(r.created_at, 'week') === dezeWeekStr) {
        dezeWeek[r.agent_id] = (dezeWeek[r.agent_id]||0) + 1;
      }
    });
    const sorted = Object.entries(totalen).sort((a,b)=>b[1]-a[1]);
    const maxTot = sorted[0]?.[1] || 1;
    const medals = ['🥇','🥈','🥉'];

    let html = '<div class="leader-lijst">';
    sorted.forEach(([id, n], i) => {
      const naam = agentNames[id]||id;
      const week = dezeWeek[id]||0;
      const genCount = (rows.filter(r=>r.agent_id===id&&r.event_type==='generated').length);
      const pct = genCount > 0 ? Math.round(n/genCount*100) : null;
      html += `<div class="leader-rij">
        <div class="leader-rank">${medals[i]||('#'+(i+1))}</div>
        <div class="leader-info">
          <div class="leader-naam">${naam}</div>
          <div class="leader-meta">${week} deze week · ${pct !== null ? pct+'% acceptatie' : 'acceptatie n.v.t.'}</div>
          <div class="leader-bar-wrap"><div class="leader-bar" style="width:${Math.round(n/maxTot*100)}%"></div></div>
        </div>
        <div class="leader-totaal">${n}</div>
      </div>`;
    });
    html += '</div>';
    return html;
  }

  // ── Gemiddelde responstijd ──
  function renderResponstijd() {
    const metTijd = sentRows.filter(r => r.ticket_created_at);
    if (metTijd.length === 0) return '<p class="geen-data">Nog geen data — responstijd wordt bijgehouden vanaf nu</p>';
    const tijden = metTijd.map(r => {
      const diff = new Date(r.created_at) - new Date(r.ticket_created_at);
      return diff / 1000 / 60; // minuten
    }).filter(t => t > 0 && t < 60*24*30); // filter outliers (> 30 dagen)

    if (tijden.length === 0) return '<p class="geen-data">Nog geen geldige responstijden</p>';

    const gem = tijden.reduce((a,b)=>a+b,0) / tijden.length;
    const med = [...tijden].sort((a,b)=>a-b)[Math.floor(tijden.length/2)];

    function fmtMin(m) {
      if (m < 60) return Math.round(m) + ' min';
      const h = Math.floor(m/60), min = Math.round(m%60);
      return h + 'u ' + (min > 0 ? min + 'min' : '');
    }

    // Per agent
    const agentTijden = {};
    metTijd.forEach(r => {
      const diff = (new Date(r.created_at) - new Date(r.ticket_created_at)) / 60000;
      if (diff > 0 && diff < 60*24*30) {
        if (!agentTijden[r.agent_id]) agentTijden[r.agent_id] = [];
        agentTijden[r.agent_id].push(diff);
      }
    });

    let html = `<div class="resp-kpis">
      <div class="resp-kpi"><div class="resp-kpi-val">${fmtMin(gem)}</div><div class="resp-kpi-lbl">Gemiddeld</div></div>
      <div class="resp-kpi"><div class="resp-kpi-val">${fmtMin(med)}</div><div class="resp-kpi-lbl">Mediaan</div></div>
      <div class="resp-kpi"><div class="resp-kpi-val">${tijden.length}</div><div class="resp-kpi-lbl">Metingen</div></div>
    </div>
    <div class="tabel-wrap"><table><thead><tr><th>Agent</th><th>Gem. responstijd</th><th>Mediaan</th><th>Reacties</th></tr></thead><tbody>`;
    Object.entries(agentTijden).sort((a,b)=>a[1].reduce((x,y)=>x+y,0)/a[1].length - b[1].reduce((x,y)=>x+y,0)/b[1].length).forEach(([id, ts]) => {
      const g = ts.reduce((a,b)=>a+b,0)/ts.length;
      const m = [...ts].sort((a,b)=>a-b)[Math.floor(ts.length/2)];
      html += `<tr><td class="periode">${agentNames[id]||id}</td><td>${fmtMin(g)}</td><td>${fmtMin(m)}</td><td>${ts.length}</td></tr>`;
    });
    html += '</tbody></table></div>';
    return html;
  }

  res.send(`<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent statistieken — Latour</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --green: #1C3D2E; --green-mid: #2D5C44; --green-light: #E8F2EC;
    --bg: #F4F5F3; --surface: #fff; --border: #E3E4E0;
    --text: #1A1A18; --soft: #6B6B65; --xsoft: #9E9E96;
  }
  body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; font-size: 14px; line-height: 1.5; }
  .topbar { background: var(--green); color: #fff; padding: 14px 24px; display: flex; align-items: center; gap: 10px; }
  .topbar h1 { font-size: 15px; font-weight: 600; }
  .topbar span { font-size: 12px; opacity: 0.6; margin-left: auto; }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 28px 20px; display: flex; flex-direction: column; gap: 28px; }

  /* Sectie headers */
  .sectie { display: flex; flex-direction: column; gap: 10px; }
  .sectie-titel { font-size: 13px; font-weight: 600; color: var(--soft); display: flex; align-items: center; gap: 7px; }
  .sectie-titel svg { opacity: 0.6; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }

  /* Tabs */
  .tabs { display: flex; gap: 4px; }
  .tab { padding: 6px 16px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--soft); font-size: 13px; font-weight: 500; cursor: pointer; transition: all 0.15s; }
  .tab.actief { background: var(--green); color: #fff; border-color: var(--green); }
  .tab:hover:not(.actief) { background: var(--green-light); color: var(--green); }
  .panel { display: none; }
  .panel.actief { display: block; }

  /* Tabellen */
  .tabel-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  thead tr { background: var(--bg); }
  th { padding: 10px 14px; text-align: left; font-weight: 600; color: var(--soft); border-bottom: 1px solid var(--border); white-space: nowrap; }
  td { padding: 9px 14px; border-bottom: 1px solid var(--border); }
  tr:last-child td { border-bottom: none; }
  td.periode { font-weight: 500; color: var(--text); white-space: nowrap; }
  td.totaal { font-weight: 600; color: var(--green); }
  tr.sum { background: var(--green-light); }
  tr.sum td { border-top: 2px solid var(--border); color: var(--green); font-weight: 700; }
  .nul { color: var(--xsoft); }
  .geen-data { color: var(--xsoft); font-size: 13px; padding: 20px; }

  /* Acceptatiegraad */
  .accept-totaal { padding: 20px 20px 16px; border-bottom: 1px solid var(--border); }
  .accept-big { font-size: 40px; font-weight: 700; color: var(--green); line-height: 1; }
  .accept-sub { font-size: 13px; color: var(--soft); margin-top: 4px; margin-bottom: 10px; }
  .accept-bar-wrap { height: 8px; background: var(--border); border-radius: 4px; overflow: hidden; max-width: 400px; }
  .accept-bar { height: 100%; background: var(--green-mid); border-radius: 4px; transition: width 0.5s; }

  /* Heatmap */
  .heatmap-wrap { padding: 16px; overflow-x: auto; }
  .heatmap { display: flex; flex-direction: column; gap: 3px; min-width: 600px; }
  .heatmap-row { display: flex; align-items: center; gap: 3px; }
  .heatmap-label { width: 28px; font-size: 11px; color: var(--soft); font-weight: 500; flex-shrink: 0; }
  .heatmap-uur { width: 28px; font-size: 10px; color: var(--xsoft); text-align: center; flex-shrink: 0; }
  .heatmap-cel { width: 28px; height: 22px; border-radius: 3px; background: #E3E4E0; flex-shrink: 0; font-size: 9px; display: flex; align-items: center; justify-content: center; color: rgba(0,0,0,0.4); cursor: default; }

  /* Tags */
  .tag-lijst { padding: 16px; display: flex; flex-direction: column; gap: 8px; }
  .tag-rij { display: flex; align-items: center; gap: 10px; }
  .tag-naam { width: 160px; font-size: 13px; font-weight: 500; flex-shrink: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tag-bar-wrap { flex: 1; height: 8px; background: var(--border); border-radius: 4px; overflow: hidden; }
  .tag-bar { height: 100%; background: var(--green-mid); border-radius: 4px; }
  .tag-n { width: 36px; text-align: right; font-size: 13px; color: var(--soft); flex-shrink: 0; }

  /* Leaderboard */
  .leader-lijst { padding: 12px 16px; display: flex; flex-direction: column; gap: 12px; }
  .leader-rij { display: flex; align-items: center; gap: 14px; }
  .leader-rank { font-size: 20px; width: 32px; flex-shrink: 0; text-align: center; }
  .leader-info { flex: 1; }
  .leader-naam { font-size: 14px; font-weight: 600; }
  .leader-meta { font-size: 12px; color: var(--soft); margin: 2px 0 5px; }
  .leader-bar-wrap { height: 6px; background: var(--border); border-radius: 3px; overflow: hidden; }
  .leader-bar { height: 100%; background: var(--green-mid); border-radius: 3px; }
  .leader-totaal { font-size: 22px; font-weight: 700; color: var(--green); min-width: 44px; text-align: right; }

  /* Responstijd KPIs */
  .resp-kpis { display: flex; gap: 0; border-bottom: 1px solid var(--border); }
  .resp-kpi { flex: 1; padding: 18px 20px; border-right: 1px solid var(--border); }
  .resp-kpi:last-child { border-right: none; }
  .resp-kpi-val { font-size: 28px; font-weight: 700; color: var(--green); line-height: 1; }
  .resp-kpi-lbl { font-size: 12px; color: var(--soft); margin-top: 4px; }

  .meta { font-size: 12px; color: var(--xsoft); }

  /* Twee-koloms grid voor kleinere secties */
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
  @media (max-width: 800px) { .grid-2 { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="topbar">
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></svg>
  <h1>Agent statistieken</h1>
  <span>Latour Tuinmeubelen · Claude Concept Review</span>
</div>
<div class="wrap">
  ${statsFout ? `<div style="background:#fff4e5;border:1px solid #f0b46c;color:#7a4b00;border-radius:8px;padding:12px 16px;margin-bottom:20px;font-size:13px"><strong>Statistieken konden niet volledig geladen worden.</strong><br>${escHtml(statsFout)}</div>` : ''}

  <!-- Verstuurde reacties -->
  <div class="sectie">
    <div class="sectie-titel">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13M22 2L15 22l-4-9-9-4 20-7z"/></svg>
      Verstuurde reacties
    </div>
    <div class="tabs">
      <button class="tab actief" onclick="toonTab('maand',this)">Per maand</button>
      <button class="tab" onclick="toonTab('week',this)">Per week</button>
      <button class="tab" onclick="toonTab('dag',this)">Per dag</button>
    </div>
    <div id="tab-maand" class="panel actief card">${renderTabel(tabellen['maand'], agentIds, agentNames)}</div>
    <div id="tab-week"  class="panel card">${renderTabel(tabellen['week'],  agentIds, agentNames)}</div>
    <div id="tab-dag"   class="panel card">${renderTabel(tabellen['dag'],   agentIds, agentNames)}</div>
  </div>

  <div class="grid-2">

    <!-- Leaderboard -->
    <div class="sectie">
      <div class="sectie-titel">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
        Leaderboard
      </div>
      <div class="card">${renderLeaderboard()}</div>
    </div>

    <!-- Acceptatiegraad -->
    <div class="sectie">
      <div class="sectie-titel">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>
        Acceptatiegraad
      </div>
      <div class="card">${renderAcceptatie()}</div>
    </div>

  </div>

  <!-- Gemiddelde responstijd -->
  <div class="sectie">
    <div class="sectie-titel">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
      Gemiddelde responstijd
    </div>
    <div class="card">${renderResponstijd()}</div>
  </div>

  <!-- Heatmap actieve uren -->
  <div class="sectie">
    <div class="sectie-titel">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
      Actieve uren (dag × uur)
    </div>
    <div class="card">${renderHeatmap()}</div>
  </div>

  <!-- Ticket categorieën -->
  <div class="sectie">
    <div class="sectie-titel">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>
      Ticket categorieën (tags)
    </div>
    <div class="card">${renderCategorien()}</div>
  </div>

  <p class="meta">${sentRows.length} verstuurde reacties in totaal · automatisch bijgehouden</p>
</div>
<script>
  function toonTab(id, btn) {
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('actief'));
    btn.closest('.sectie').querySelectorAll('.tab').forEach(t => t.classList.remove('actief'));
    document.getElementById('tab-' + id).classList.add('actief');
    btn.classList.add('actief');
  }
</script>
</body>
</html>`);
});

// Vangnet: toon een nette melding in plaats van te crashen
app.use((err, req, res, next) => {
  console.error('[fout]', req.method, req.path, err.message);
  if (res.headersSent) return next(err);
  if (req.method === 'GET' && req.path.startsWith('/ticket/')) {
    return res.status(500).send('<p style="font-family:sans-serif;padding:2rem">Het ticket kon niet worden geladen. Sluit dit venster en probeer het opnieuw.</p>');
  }
  res.status(err.status || 500).json({ fout: 'Er ging iets mis. Probeer het opnieuw.' });
});

app.listen(process.env.PORT || 3000, () => {
  console.log('Server draait!');
});
