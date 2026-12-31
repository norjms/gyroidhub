// OpenPrintHQ's additions to GyroidVault, copied in by convert/convert.py (gyroidhub).
//
// - AHI_BASE_PATH: the path this app is served under (for example /apps/models). A proxy may forward the path
//   whole, like every other OpenPrintHQ app, or strip it: requests under it are served from the root either
//   way, the bare path is sent to its trailing slash (so the page's relative URLs resolve under it), and
//   redirects to the browser get it in front.
// - AHI_SETTING_<KEY>=value: written to system_settings at every start, so the installer, not a person in
//   the settings page, decides sign-in and features (key lowercased: AHI_SETTING_OIDC_ENABLED -> oidc_enabled).
// - AHI_SSO=1: the browser is told to sign in through the OIDC provider without showing a login dialog.
//   The proxy asks Authelia about every request and names the person in Remote-User, which only the proxy can set:
//   this app is on no published port. The app's own cookie counts only for that person, and nothing of a page or an
//   API answer stays in the browser.
// - The library is scanned at start and whenever <library>/.rescan changes: the hub touches that file after it
//   writes models (as it does for Manyfold), so new models show within AHI_RESCAN_SECONDS (15 by default).
// - AHI_OIDC_INTERNAL_URL: where this app itself reaches the OIDC provider, when it cannot use its public address
//   (behind a proxy the person already runs, with a certificate this app does not know). Browsers keep going to the
//   public one, which the provider is told, so its answers are the same.
'use strict';

const fs = require('fs');
const path = require('path');

const BASE = (process.env.AHI_BASE_PATH || '').replace(/\/+$/, '');
const PREFIX = 'AHI_SETTING_';

function prefixed(url) {
  if (!BASE || typeof url !== 'string') return url;
  if (!url.startsWith('/') || url.startsWith('//') || url === BASE || url.startsWith(BASE + '/')) return url;
  return BASE + url;
}

const SSO = process.env.AHI_SSO === '1';

// The login the proxy vouches for, or undefined without one (an installation whose proxy does not ask Authelia).
function login(req) {
  const name = req.headers['remote-user'];
  return SSO && typeof name === 'string' && name ? name.toLowerCase() : undefined;
}

// A cookie from someone else's sign-in, or from before sign-ins were named, is nobody's: the page then signs in
// through Authelia, which knows who this is.
function onePerson(req, res, next) {
  const who = login(req);
  const token = req.cookies && req.cookies.pv_token;
  if (who && token) {
    const { getJwtSecret } = require('./middleware/auth');
    let sso;
    try {
      sso = require('jsonwebtoken').verify(token, getJwtSecret()).sso;
    } catch (e) {
      sso = null;
    }
    if (sso !== who) {
      delete req.cookies.pv_token;
      res.clearCookie('pv_token');
    }
  }
  next();
}

function notKept(req, res, next) {
  const file = req.path.startsWith('/library-files/') || req.path.startsWith('/uploads/');
  if (file) res.set('Cache-Control', 'private, no-cache');
  else if (!/^\/(js|css|img|fonts|favicon|icon)/.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
}

function routes(app) {
  if (BASE) {
    app.use((req, res, next) => {
      const [pathname, query] = req.url.split('?');
      if (pathname === BASE) return res.redirect(301, BASE + '/' + (query ? '?' + query : ''));
      if (pathname.startsWith(BASE + '/')) req.url = req.url.slice(BASE.length);
      const redirect = res.redirect.bind(res);
      res.redirect = function ahiRedirect(a, b) {
        if (typeof a === 'number') return redirect(a, prefixed(b));
        return redirect(prefixed(a));
      };
      next();
    });
  }
  if (SSO) app.use(notKept, onePerson);
  app.get('/ahi-config.js', (req, res) => {
    const config = { sso: process.env.AHI_SSO === '1', base: BASE };
    res.set('Cache-Control', 'no-store');
    res.type('application/javascript').send('window.AHI = ' + JSON.stringify(config) + ';\n');
  });
}

function seed() {
  const { run, saveDb } = require('./database');
  const keys = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith(PREFIX) || name.length === PREFIX.length) continue;
    const key = name.slice(PREFIX.length).toLowerCase();
    run('INSERT OR REPLACE INTO system_settings (key, value) VALUES (?, ?)', [key, value], true);
    keys.push(key);
  }
  if (keys.length) {
    saveDb(true);
    // Names only: some values, such as the OIDC client secret, are secrets.
    console.log('[OpenPrintHQ] settings from the environment: ' + keys.sort().join(', '));
  }
}

function scan(reason) {
  try {
    const { LIBRARY_PATH } = require('./config');
    const { startScanAsync } = require('./utils/library');
    const res = startScanAsync(LIBRARY_PATH);
    const busy = res && res.alreadyRunning ? ': one is already running' : '';
    console.log('[OpenPrintHQ] library scan (' + reason + ')' + busy);
  } catch (e) {
    console.error('[OpenPrintHQ] library scan failed to start: ' + e.message);
  }
}

function watch() {
  const { LIBRARY_PATH } = require('./config');
  const marker = path.join(LIBRARY_PATH, '.rescan');
  const seconds = Math.max(5, Number(process.env.AHI_RESCAN_SECONDS || 15));
  const stamp = () => {
    try {
      return fs.statSync(marker).mtimeMs;
    } catch (e) {
      return null;
    }
  };
  let seen = stamp();
  setTimeout(() => scan('start'), 5000).unref();
  setInterval(() => {
    const now = stamp();
    if (now !== null && now !== seen) {
      seen = now;
      scan('.rescan');
    }
  }, seconds * 1000).unref();
}

function inside(fetchPublic, issuer, internal) {
  const from = issuer.replace(/\/+$/, '');
  const to = internal.replace(/\/+$/, '');
  const pub = new URL(from);
  return function ahiFetch(url, options = {}) {
    const asked = String(url);
    if (asked !== from && !asked.startsWith(from + '/')) return fetchPublic(url, options);
    const headers = new Headers(options.headers);
    headers.set('X-Forwarded-Host', pub.host);
    headers.set('X-Forwarded-Proto', pub.protocol.replace(':', ''));
    return fetchPublic(to + asked.slice(from.length), { ...options, headers });
  };
}

function start() {
  const issuer = process.env.AHI_SETTING_OIDC_ISSUER_URL;
  const internal = process.env.AHI_OIDC_INTERNAL_URL;
  if (issuer && internal) globalThis.fetch = inside(globalThis.fetch, issuer, internal);
  seed();
  watch();
}

module.exports = { routes, seed, start, prefixed, login, onePerson, inside };
