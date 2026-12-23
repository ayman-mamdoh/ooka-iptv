'use strict';
/*
 * Ooka IPTV - TizenBrew background service: local HTTP proxy.
 *
 * Why: the TizenBrew module page is served over HTTPS (jsDelivr), so the
 * TV browser blocks fetch()/video requests to the plain-HTTP Xtream server
 * (mixed content + CORS). This service runs on the TV itself and proxies
 * those requests over loopback, which browsers exempt from mixed-content
 * blocking:
 *
 *   GET http://127.0.0.1:8099/proxy?url=<url-encoded target>
 *   GET http://127.0.0.1:8099/health
 *
 * Credentials travel only between the TV and the user's own server; target
 * URLs are never logged (they contain the Xtream username/password).
 * Plain Node.js, no dependencies, ES5-style for the old Tizen Node runtime.
 */
var http = require('http');
var https = require('https');
var url = require('url');

var HOST = '127.0.0.1';
var PORT = parseInt(process.env.OOKA_PROXY_PORT, 10) || 8099;
var PROXY_BASE = 'http://' + HOST + ':' + PORT + '/proxy?url=';
var MAX_REDIRECTS = 5;
var MAX_PLAYLIST_BYTES = 10 * 1024 * 1024;
var UPSTREAM_IDLE_TIMEOUT_MS = 60000;

function corsHeaders(extra) {
  var h = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Accept, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    'Cache-Control': 'no-store'
  };
  if (extra) for (var k in extra) h[k] = extra[k];
  return h;
}

function sendError(res, status, message) {
  if (res.headersSent) { try { res.end(); } catch (e) {} return; }
  var body = JSON.stringify({ error: message });
  res.writeHead(status, corsHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  }));
  res.end(body);
}

function isPlaylist(targetUrl, contentType) {
  var ct = String(contentType || '').toLowerCase();
  if (ct.indexOf('mpegurl') !== -1 || ct.indexOf('x-mpegurl') !== -1) return true;
  var path = String(targetUrl || '').split('?')[0].toLowerCase();
  return /\.m3u8$/.test(path);
}

/* Rewrite every URI in an HLS playlist so segments/keys/variants also
 * come through this proxy (they are usually plain HTTP too). */
function rewritePlaylist(text, finalUrl) {
  function wrap(uri) {
    var abs;
    try { abs = url.resolve(finalUrl, uri); } catch (e) { return uri; }
    if (!/^https?:\/\//i.test(abs)) return uri;
    return PROXY_BASE + encodeURIComponent(abs);
  }
  return text.split(/\r?\n/).map(function (line) {
    var trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.charAt(0) !== '#') return wrap(trimmed);
    /* #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA etc. carry URI="..." */
    return line.replace(/URI="([^"]+)"/g, function (m, uri) {
      return 'URI="' + wrap(uri) + '"';
    });
  }).join('\n');
}

function proxyRequest(req, res, target, redirectsLeft) {
  var parsed;
  try { parsed = url.parse(target); } catch (e) { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    sendError(res, 400, 'Only http/https target URLs are supported');
    return;
  }

  var headers = {
    'User-Agent': req.headers['user-agent'] ||
      'Mozilla/5.0 (SMART-TV; Linux; Tizen) AppleWebKit/538.1 OokaIPTV/1.2.0',
    'Accept': req.headers.accept || '*/*',
    'Accept-Encoding': 'identity'
  };
  if (req.headers.range) headers.Range = req.headers.range;

  var transport = parsed.protocol === 'https:' ? https : http;
  var upstream = transport.request({
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.path || '/',
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: headers
  }, function (up) {
    var status = up.statusCode || 502;

    if ([301, 302, 303, 307, 308].indexOf(status) !== -1 && up.headers.location) {
      up.resume();
      if (redirectsLeft <= 0) { sendError(res, 502, 'Too many redirects'); return; }
      proxyRequest(req, res, url.resolve(target, up.headers.location), redirectsLeft - 1);
      return;
    }

    if (req.method !== 'HEAD' && status >= 200 && status < 300 &&
        isPlaylist(target, up.headers['content-type'])) {
      var chunks = [], total = 0, tooBig = false;
      up.on('data', function (chunk) {
        total += chunk.length;
        if (total > MAX_PLAYLIST_BYTES) { tooBig = true; upstream.destroy(); return; }
        chunks.push(chunk);
      });
      up.on('end', function () {
        if (tooBig) { sendError(res, 502, 'Playlist too large'); return; }
        var body = rewritePlaylist(Buffer.concat(chunks).toString('utf8'), target);
        res.writeHead(status, corsHeaders({
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Content-Length': Buffer.byteLength(body)
        }));
        res.end(body);
      });
      up.on('error', function () { sendError(res, 502, 'Upstream playlist failed'); });
      return;
    }

    var out = {};
    ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(function (name) {
      if (up.headers[name]) out[name] = up.headers[name];
    });
    res.writeHead(status, corsHeaders(out));
    if (req.method === 'HEAD') { up.resume(); res.end(); return; }
    up.pipe(res);
    up.on('error', function () { try { res.end(); } catch (e) {} });
  });

  upstream.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, function () {
    upstream.destroy(new Error('upstream idle timeout'));
  });
  upstream.on('error', function () {
    /* Never include the target URL: it carries user credentials. */
    sendError(res, 502, 'Could not reach the IPTV server');
  });
  req.on('close', function () { upstream.destroy(); });
  upstream.end();
}

var server = http.createServer(function (req, res) {
  var parsed = url.parse(req.url || '/', true);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  if (parsed.pathname === '/health') {
    var body = JSON.stringify({ ok: true, service: 'ooka-iptv-proxy' });
    res.writeHead(200, corsHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    }));
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  if (parsed.pathname !== '/proxy') {
    sendError(res, 404, 'Not found');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(res, 405, 'Method not allowed');
    return;
  }
  var target = parsed.query && parsed.query.url;
  if (!target || typeof target !== 'string') {
    sendError(res, 400, 'Missing url parameter');
    return;
  }
  proxyRequest(req, res, target, MAX_REDIRECTS);
});

server.on('error', function (err) {
  /* EADDRINUSE just means a previous instance is still running on the TV. */
  if (err && err.code === 'EADDRINUSE') return;
  try { console.log('Ooka IPTV proxy error: ' + (err && err.code || 'unknown')); } catch (e) {}
});

server.listen(PORT, HOST, function () {
  try { console.log('Ooka IPTV proxy listening on ' + HOST + ':' + PORT); } catch (e) {}
});

module.exports = server;
