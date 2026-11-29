#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readEvidence } from './evidence';

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>TestSniffer evidence</title>
  <style>
    :root { color-scheme: dark; font: 15px/1.5 system-ui, sans-serif; background: #10141c; color: #e6edf7; }
    body { margin: 0 auto; max-width: 1080px; padding: 28px 20px 60px; }
    h1 { margin: 0; font-size: 1.8rem; } h2 { margin-top: 32px; font-size: 1.2rem; }
    .muted { color: #9aa8bb; } .toolbar, .cards { display: flex; flex-wrap: wrap; gap: 12px; margin: 18px 0; }
    .card, .event, .run { background: #191f2a; border: 1px solid #2b3545; border-radius: 10px; padding: 14px; }
    .card { min-width: 130px; flex: 1; } .card strong { display: block; font-size: 1.5rem; }
    .event, .run { margin: 10px 0; } .event header, .run header { display:flex; justify-content:space-between; gap: 12px; }
    .event p, .run p { margin: 8px 0; overflow-wrap: anywhere; }
    .badge { border-radius: 99px; padding: 2px 9px; font-size: .82rem; background: #29364a; }
    .healed { color: #70e0a1; } .rejected, .failed, .invalid { color: #ff8e8e; }
    button, select { font: inherit; color: inherit; background: #202a39; border: 1px solid #3b4960; border-radius: 6px; padding: 7px 10px; }
    button { cursor: pointer; } button:hover { background:#2b384b; }
    details { margin-top: 8px; } pre { white-space: pre-wrap; overflow-wrap: anywhere; background:#0d1117; padding:12px; border-radius:6px; }
    #error { color:#ff8e8e; }
  </style>
</head>
<body>
  <h1>TestSniffer evidence</h1>
  <p class="muted">Local Playwright outcomes and verified locator-healing evidence. Snapshot contents are intentionally excluded.</p>
  <div class="toolbar">
    <label>Healing outcomes
      <select id="outcome"><option value="all">All</option><option value="healed">Healed</option><option value="rejected">Rejected</option></select>
    </label>
    <button id="refresh" type="button">Refresh</button>
    <span id="integrity" class="badge">Loading…</span>
    <span id="updated" class="muted"></span>
  </div>
  <p id="error" role="alert"></p>
  <div id="totals" class="cards"></div>
  <h2>Playwright runs</h2><section id="runs"></section>
  <h2>Healing events</h2><section id="events"></section>
  <script>
    const outcome = document.querySelector('#outcome');
    const totals = document.querySelector('#totals');
    const runs = document.querySelector('#runs');
    const events = document.querySelector('#events');
    const integrity = document.querySelector('#integrity');
    const updated = document.querySelector('#updated');
    const error = document.querySelector('#error');
    function element(tag, text, className) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (className) node.className = className;
      return node;
    }
    function card(label, value) {
      const node = element('div', undefined, 'card');
      node.append(element('strong', String(value)), element('span', label, 'muted'));
      return node;
    }
    function renderRun(run) {
      const article = element('article', undefined, 'run');
      const header = element('header');
      header.append(element('strong', run.status), element('span', run.runId, 'badge'));
      article.append(header);
      article.append(element('p', run.startedAt + ' · ' + run.durationMs + ' ms', 'muted'));
      const failures = run.tests;
      article.append(element('p', run.testCount + ' tests · ' + run.failed + ' failed · ' + run.flaky + ' flaky'));
      for (const test of failures.slice(0, 20)) {
        article.append(element('p', test.title + ' — ' + test.status, 'failed'));
      }
      if (failures.length > 20) article.append(element('p', (failures.length - 20) + ' more failures omitted', 'muted'));
      return article;
    }
    function renderEvent(event) {
      const article = element('article', undefined, 'event');
      const header = element('header');
      const outcomeClass = event.outcome === 'healed' ? 'healed' : 'rejected';
      header.append(element('strong', event.outcome, outcomeClass), element('span', event.timestamp, 'muted'));
      article.append(header);
      article.append(element('p', (event.test || 'Unknown test') + ' · ' + (event.action || 'action unknown')));
      if (event.originalSelector) article.append(element('p', 'Original locator: ' + event.originalSelector, 'muted'));
      if (event.error) article.append(element('p', event.error, 'muted'));
      if (event.acceptedLocator) article.append(element('p', 'Verified locator: ' + event.acceptedLocator));
      for (const failure of event.failures) {
        article.append(element('p', failure.locator + ' — ' + failure.reason, 'rejected'));
      }
      const detail = document.createElement('details');
      const summary = element('summary', 'Structured evidence');
      const pre = element('pre', JSON.stringify(event, null, 2));
      detail.append(summary, pre);
      article.append(detail);
      return article;
    }
    async function refresh() {
      error.textContent = '';
      try {
        const response = await fetch('/api/evidence?outcome=' + encodeURIComponent(outcome.value), { cache: 'no-store' });
        if (!response.ok) throw new Error('Evidence request failed (' + response.status + ')');
        const data = await response.json();
        integrity.textContent = 'Audit integrity: ' + data.integrity;
        integrity.className = 'badge ' + (data.integrity === 'invalid' ? 'invalid' : '');
        updated.textContent = 'Updated ' + new Date(data.generatedAt).toLocaleTimeString();
        totals.replaceChildren(
          card('Runs', data.totals.runs), card('Tests', data.totals.tests),
          card('Passed', data.totals.passed), card('Failed', data.totals.failed), card('Flaky', data.totals.flaky),
          card('Healed', data.totals.healed), card('Rejected', data.totals.rejected)
        );
        runs.replaceChildren(...data.runs.map(renderRun));
        events.replaceChildren(...data.events.map(renderEvent));
        if (!data.runs.length) runs.append(element('p', 'No Playwright run summaries yet. Add the TestSniffer reporter to playwright.config.ts.', 'muted'));
        if (!data.events.length) events.append(element('p', 'No healing events found.', 'muted'));
      } catch (cause) {
        error.textContent = cause instanceof Error ? cause.message : 'Unable to load evidence.';
      }
    }
    document.querySelector('#refresh').addEventListener('click', refresh);
    outcome.addEventListener('change', refresh);
    refresh();
  </script>
</body>
</html>`;

function send(response: ServerResponse, status: number, contentType: string, body: string): void {
  response.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
  });
  response.end(body);
}

function handle(request: IncomingMessage, response: ServerResponse, port: number): void {
  const host = request.headers.host;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    send(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
    return;
  }
  if (request.method !== 'GET') {
    send(response, 405, 'text/plain; charset=utf-8', 'Method not allowed');
    return;
  }
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/') {
    send(response, 200, 'text/html; charset=utf-8', page);
    return;
  }
  if (url.pathname === '/api/evidence') {
    try {
      const rawOutcome = url.searchParams.get('outcome') ?? 'all';
      const outcome = rawOutcome === 'healed' || rawOutcome === 'rejected' ? rawOutcome : 'all';
      send(
        response,
        200,
        'application/json; charset=utf-8',
        JSON.stringify(readEvidence({ outcome, limit: 100 }))
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Unable to read evidence';
      console.error(`[testsniffer-dashboard] ${message}`);
      send(response, 500, 'application/json; charset=utf-8', JSON.stringify({ error: 'Unable to read evidence.' }));
    }
    return;
  }
  send(response, 404, 'text/plain; charset=utf-8', 'Not found');
}

function readPort(): number {
  const value = Number(process.env.TESTSNIFFER_UI_PORT ?? '4179');
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    throw new Error('TESTSNIFFER_UI_PORT must be an integer between 1024 and 65535');
  }
  return value;
}

const port = readPort();
const httpServer = createServer((request, response) => handle(request, response, port));
httpServer.on('error', (error: Error) => {
  console.error(`[testsniffer-dashboard] ${error.message}`);
  process.exitCode = 1;
});
httpServer.listen(port, '127.0.0.1', () => {
  console.log(`[testsniffer-dashboard] http://127.0.0.1:${port}`);
});
