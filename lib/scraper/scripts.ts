// JavaScript injected into hidden WebView. All extractors are self-contained
// IIFEs that postMessage results back to RN. Communication contract:
//   { type: 'result', data: <any> }   — final answer
//   { type: 'error',  message: string } — failure
//
import { providerClassifierScript } from "../videoProviders";

// Common pattern: wait for Cloudflare to clear + selector to appear, then
// scrape DOM. All selectors mirror the cheerio queries from
// server/routes/merged.js.

const HELPERS = `
function _send(type, payload) {
  try { window.ReactNativeWebView.postMessage(JSON.stringify(Object.assign({type:type}, payload))); } catch (e) {}
}
function _upgradeImg(u) {
  if (!u) return null;
  // Drop the WP thumbnail query hints (resize=w,h / w= / fit=) wholesale, then
  // strip the -WxH rendition suffix. Splitting on '?' avoids the old bug where
  // removing '?resize=..' left a dangling '&quality=..' (a malformed URL).
  return String(u).split('?')[0].replace(/-\\d+x\\d+(\\.\\w+)$/, '$1');
}
function _bestImg(el) {
  var img = el.querySelector('img');
  if (!img) return null;
  var src = img.getAttribute('data-image') || img.getAttribute('data-src')
         || (img.getAttribute('srcset') || '').split(' ')[0]
         || img.getAttribute('src') || '';
  return _upgradeImg(src);
}
function _absUrl(href, base) {
  if (!href) return '';
  if (/^https?:/.test(href)) return href;
  if (href.indexOf('//') === 0) return 'https:' + href;
  return base + (href.charAt(0) === '/' ? '' : '/') + href;
}
function _siteCards() {
  var seen = {};
  var out = [];
  document.querySelectorAll('a[href*="/anime/"], a[href*="/movie/"]').forEach(function (a) {
    var href = _absUrl(a.getAttribute('href') || '', location.origin);
    var titleEl = a.querySelector('h3');
    var img = a.querySelector('img');
    var title = (titleEl && titleEl.textContent.trim()) || '';
    if (!href || !title || !img || seen[href]) return;
    seen[href] = true;
    var type = null;
    a.querySelectorAll('div[class*="top-2"]').forEach(function (badge) {
      var value = (badge.textContent || '').trim();
      if (/^(TV|TV Short|OVA|ONA|Special|Music|PV|CM|فيلم)$/i.test(value)) type = value;
    });
    out.push({ title: title, href: href, image: _bestImg(a), type: type, status: null, synopsis: null });
  });
  return out;
}
// Root element of a home rail by its <h2> heading text. Current witanime
// renders each rail as a <section>; returns null when the heading is absent
// (legacy layouts).
function _headingRoot(heading) {
  var headings = document.querySelectorAll('h2');
  for (var i = 0; i < headings.length; i++) {
    if ((headings[i].textContent || '').trim() === heading) {
      return headings[i].closest('section') || headings[i].parentElement;
    }
  }
  return null;
}
function _siteEpisodes(root) {
  var seen = {};
  var out = [];
  (root || document).querySelectorAll('a[href*="/watch/"]').forEach(function (a) {
    var href = _absUrl(a.getAttribute('href') || '', location.origin);
    var match = href.match(/\\/watch\\/(?!movie\\/)([^/?#]+)\\/(\\d+)(?:[/?#]|$)/i);
    var titleEl = a.querySelector('h3');
    var img = a.querySelector('img');
    if (!match || !titleEl || !img || seen[href]) return;
    seen[href] = true;
    var animeTitle = titleEl.textContent.trim();
    out.push({
      title: 'الحلقة ' + match[2],
      href: href,
      image: _bestImg(a),
      animeTitle: animeTitle,
      animeHref: location.origin + '/anime/' + match[1],
      isNew: true,
    });
  });
  return out;
}
function _waitFor(checkFn, doneFn, timeoutMs, intervalMs) {
  intervalMs = intervalMs || 250;
  timeoutMs = timeoutMs || 25000;
  var start = Date.now();
  var iv = setInterval(function () {
    var cfActive = !!document.querySelector('#challenge-running, .cf-browser-verification, #challenge-stage, #cf-challenge-running, #cf-please-wait');
    var t = (document.title || '').toLowerCase();
    if (t.indexOf('moment') >= 0 || t.indexOf('لحظة') >= 0) cfActive = true;
    // Cloudflare FIREWALL block page: no challenge will ever clear it, so fail
    // now instead of holding this WebView slot until the timeout.
    if (document.readyState !== 'loading' && document.querySelector('#cf-error-details') && /you have been blocked|unable to access/i.test((document.body && document.body.textContent) || '')) {
      clearInterval(iv);
      _send('error', { message: 'source firewall block (cf-hard-block)' });
      return;
    }
    // Never evaluate the check while the HTML is still streaming in. The
    // scraper now gets injected at the document's first bytes, so a partial
    // DOM can satisfy a selector check (an ad iframe, the page header) long
    // before the real content is parsed — and the scraper would harvest an
    // empty/half-parsed page (this is what emptied the anime4up server list).
    // 'interactive' fires at DOMContentLoaded: the whole HTML document is
    // parsed, but WITHOUT waiting for images/ads/trackers — which is the part
    // that makes page-finish so slow on bad connections.
    if (!cfActive && document.readyState !== 'loading') {
      try {
        if (checkFn()) {
          clearInterval(iv);
          doneFn(true);
          return;
        }
      } catch (e) {}
    }
    if (Date.now() - start > timeoutMs) {
      clearInterval(iv);
      doneFn(false, cfActive ? 'cf-still-active' : 'timeout');
    }
  }, intervalMs);
}
`;

const UP4_BASE = "https://w1.anime4up.rest";

// ──────────────────────────────────────────────────────────────
// HOME (witanime) — featured slider + anime cards + recent episodes
// ──────────────────────────────────────────────────────────────
export const EXTRACT_HOME_WIT = `(function(){${HELPERS}
function heroSlides() {
  // Current witanime layout: server-rendered hero carousel ([data-hero-slide]).
  // Each slide carries the banner, the anime link/title, a meta row
  // (type/rating/year/episodes/status/genres) and a synopsis paragraph.
  var out = [];
  document.querySelectorAll('[data-hero-slide]').forEach(function (el) {
    var titleEl = el.querySelector('h2 a') || el.querySelector('a[href*="/anime/"]');
    if (!titleEl) return;
    var href = _absUrl(titleEl.getAttribute('href') || '', location.origin);
    var title = (titleEl.textContent || '').trim();
    if (!href || !title) return;
    var genres = [];
    var meta = el.querySelector('div.mb-4');
    if (meta) {
      var spans = meta.querySelectorAll('span');
      var last = spans[spans.length - 1];
      var text = last ? (last.textContent || '').trim() : '';
      // Genres are the meta row's last span ("أكشن, مغامرة, شونين"). Skip the
      // year/count/status spans that precede them.
      if (text && /[A-Za-zء-ي]/.test(text) && !/[0-9]/.test(text)
          && text.indexOf('حلق') < 0 && text.indexOf('مستمر') < 0
          && text.indexOf('مكتمل') < 0 && text !== 'TV' && text !== 'فيلم') {
        genres = text.split(/[,،]/).map(function (g) { return g.trim(); }).filter(Boolean);
      }
    }
    var p = el.querySelector('p');
    out.push({
      title: title,
      href: href,
      image: el.querySelector('img') ? _upgradeImg(el.querySelector('img').getAttribute('src')) : null,
      description: (p && (p.textContent || '').trim()) || null,
      genres: genres,
    });
  });
  return out;
}
// One home rail by its section heading ("أحدث الأفلام", "أكثر الأنميات مشاهدة"…).
// Current witanime renders each rail as a <section> whose first headings are a
// <h2>; find the heading, scope to its section, and read the standard
// h3+img card anchors. No-op on legacy/missing layouts (returns []).
function headingCards(heading) {
  var out = [];
  var seen = {};
  var root = _headingRoot(heading);
  if (!root) return out;
  root.querySelectorAll('a[href*="/anime/"], a[href*="/movie/"]').forEach(function (a) {
    var href = _absUrl(a.getAttribute('href') || '', location.origin);
    var h3 = a.querySelector('h3');
    var title = h3 ? (h3.textContent || '').trim() : '';
    if (!href || !title || seen[href]) return;
    seen[href] = true;
    out.push({ title: title, href: href, image: _bestImg(a), type: null, status: null, description: null, isNew: false, rating: null });
  });
  return out;
}
function homeRails() {
  return {
    latestMovies: headingCards('أحدث الأفلام'),
    topAnimes: headingCards('أكثر الأنميات مشاهدة'),
    topMovies: headingCards('أكثر الأفلام مشاهدة'),
  };
}
function scrape() {
  var rails = homeRails();
  var hero = heroSlides();
  var siteAnimes = _siteCards().filter(function (item) { return item.href.indexOf('/anime/') >= 0; });
  // Latest-episodes rail only: the home page renders an "الأكثر مشاهدة"
  // (most-watched) rail of /watch/ links ahead of it, whose popularity-ranked
  // older episodes must not leak into the new-episodes feed. Fall back to the
  // whole document on legacy layouts without the heading.
  var siteEpisodes = _siteEpisodes(_headingRoot('أحدث الحلقات') || document);
  if (hero.length || siteAnimes.length || siteEpisodes.length) {
    return Object.assign({
      featured: hero.length ? hero : siteAnimes.slice(0, 5).map(function (item) {
        return { title: item.title, href: item.href, image: item.image, description: null, genres: [] };
      }),
      animes: siteAnimes.map(function (item) {
        return { title: item.title, href: item.href, image: item.image, type: item.type, status: item.status, description: null, isNew: false, rating: null };
      }),
      episodes: siteEpisodes,
    }, rails);
  }
  var featured = [];
  document.querySelectorAll('.lucodeia-slider-slide-item').forEach(function (el) {
    var href = el.getAttribute('href') || (el.querySelector('a') && el.querySelector('a').getAttribute('href')) || '';
    if (!href) return;
    href = _absUrl(href, location.origin);
    var bgMatch = (el.getAttribute('style') || '').match(/url\\(['"]?([^'"()]+)['"]?\\)/);
    var genres = [];
    el.querySelectorAll('.slider-genres a').forEach(function (g) { genres.push(g.textContent.trim()); });
    featured.push({
      title: el.getAttribute('title') || (el.querySelector('.slider-title') && el.querySelector('.slider-title').textContent.trim()) || '',
      href: href,
      image: bgMatch ? _upgradeImg(bgMatch[1]) : null,
      description: (el.querySelector('.slider-details p') && el.querySelector('.slider-details p').textContent.trim()) || null,
      genres: genres,
    });
  });

  var seen = {};
  var animes = [];
  document.querySelectorAll('.anime-card-container').forEach(function (el) {
    var hrefEl = el.querySelector('.anime-card-poster a.overlay');
    var href = (hrefEl && hrefEl.getAttribute('href')) || '';
    if (!href || seen[href]) return;
    seen[href] = true;
    var titleEl = el.querySelector('.anime-card-title h3 a');
    var typeEl = el.querySelector('.anime-card-type a');
    var statusEl = el.querySelector('.anime-card-status a');
    var ratingEl = el.querySelector('.anime-card-rating');
    var titleLink = el.querySelector('.anime-card-title a');
    animes.push({
      title: (titleEl && titleEl.textContent.trim()) || '',
      href: href,
      image: _bestImg(el),
      type: (typeEl && typeEl.textContent.trim()) || null,
      status: (statusEl && statusEl.textContent.trim()) || null,
      description: (titleLink && titleLink.getAttribute('data-content')) || null,
      isNew: ((statusEl && statusEl.textContent.trim()) || '').indexOf('مستمر') >= 0,
      rating: (ratingEl && ratingEl.textContent.trim()) || null,
    });
  });

  var episodes = [];
  document.querySelectorAll('.episodes-card-container').forEach(function (el) {
    var hrefEl = el.querySelector('.episodes-card a.overlay');
    var titleEl = el.querySelector('.episodes-card-title h3 a');
    var animeEl = el.querySelector('.ep-card-anime-title h3 a');
    episodes.push({
      title: (titleEl && titleEl.textContent.trim()) || '',
      href: (hrefEl && hrefEl.getAttribute('href')) || '',
      image: _bestImg(el),
      animeTitle: (animeEl && animeEl.textContent.trim()) || '',
      animeHref: (animeEl && animeEl.getAttribute('href')) || '',
      isNew: true,
    });
  });

  return Object.assign({ featured: featured.slice(0, 5), animes: animes, episodes: episodes }, rails);
}
_waitFor(
  function(){ return !!document.querySelector('[data-hero-slide], a[href*="/anime/"] h3, a[href*="/watch/"] h3, .anime-card-container, .lucodeia-slider-slide-item, .episodes-card-container'); },
  function(ok, reason){ if (ok) _send('result', { data: scrape() }); else _send('error', { message: reason }); },
  15000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// HOME (anime4up) — episode hero slides + anime cards
// ──────────────────────────────────────────────────────────────
export const EXTRACT_HOME_4UP = `(function(){${HELPERS}
function scrape() {
  var featured = [];
  var episodes = [];
  document.querySelectorAll('.lucodeia-slider-slide-item').forEach(function (el) {
    var href = el.getAttribute('href') || '';
    var fullTitle = (el.getAttribute('title') || (el.querySelector('h2') && el.querySelector('h2').textContent) || '').trim();
    var match = fullTitle.match(/^(.*?)\s+الحلقة\s*(\d+)/);
    if (!href || !fullTitle) return;
    var animeTitle = match ? match[1].trim() : fullTitle;
    var bgMatch = (el.getAttribute('style') || '').match(/url\(['"]?([^'"()]+)['"]?\)/);
    var image = bgMatch ? bgMatch[1] : null;
    featured.push({ title: animeTitle, href: href, image: image, description: null, genres: [] });
    if (match) episodes.push({
      title: 'الحلقة ' + match[2], href: href, image: image,
      animeTitle: animeTitle, animeHref: '', isNew: true,
    });
  });
  var seen = {};
  var animes = [];
  document.querySelectorAll('.anime-card-container').forEach(function (el) {
    var hrefEl = el.querySelector('.anime-card-poster a.overlay');
    var href = (hrefEl && hrefEl.getAttribute('href')) || '';
    if (!href || seen[href]) return;
    seen[href] = true;
    var titleEl = el.querySelector('.anime-card-title h3 a');
    var typeEl = el.querySelector('.anime-card-type a');
    animes.push({
      title: (titleEl && titleEl.textContent.trim()) || '',
      href: href,
      image: _bestImg(el),
      type: (typeEl && typeEl.textContent.trim()) || null,
    });
  });
  return { featured: featured.slice(0, 5), animes: animes, episodes: episodes };
}
_waitFor(
  function(){ return !!document.querySelector('.anime-card-container, .lucodeia-slider-slide-item'); },
  function(ok, reason){ if (ok) _send('result', { data: scrape() }); else _send('error', { message: reason }); },
  20000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// EPISODES — anime detail + episode list (witanime).
// Episodes are stored in window.processedEpisodeData as
// '<base64_encrypted>.<base64_key>' and decoded via XOR. We replicate
// that decoder client-side instead of trying to scrape rendered DOM
// (which uses onclick handlers, not anchors, and is unreliable).
// ──────────────────────────────────────────────────────────────
export const EXTRACT_EPISODES_WIT = `(function(){${HELPERS}
function decodeEpisodeData(raw) {
  if (!raw) return [];
  try {
    var parts = String(raw).split('.');
    if (parts.length !== 2) return [];
    var encBin = atob(parts[0]);
    var keyBin = atob(parts[1]);
    var bytes = new Uint8Array(encBin.length);
    for (var i = 0; i < encBin.length; i++) {
      bytes[i] = encBin.charCodeAt(i) ^ keyBin.charCodeAt(i % keyBin.length);
    }
    var json = (typeof TextDecoder !== 'undefined')
      ? new TextDecoder('utf-8').decode(bytes)
      : String.fromCharCode.apply(null, bytes);
    return JSON.parse(json);
  } catch (e) { return []; }
}
function findProcessedData() {
  // 1) Live JS variable set by the site's own scripts
  try { if (typeof window.processedEpisodeData === 'string') return window.processedEpisodeData; } catch (e) {}
  // 2) Fallback: scan inline <script> tags for the raw assignment
  var scripts = document.querySelectorAll('script');
  for (var i = 0; i < scripts.length; i++) {
    var t = scripts[i].textContent || '';
    var m = t.match(/processedEpisodeData\\s*=\\s*['"]([^'"]+)['"]/);
    if (m) return m[1];
  }
  return null;
}
function scrape() {
  var currentTitle = document.querySelector('main h1');
  var currentLinks = document.querySelectorAll('main a[href*="/watch/"]');
  if (currentTitle && currentLinks.length) {
    var currentPoster = document.querySelector('main section img[alt]:not([alt=""])');
    var info = currentTitle.closest('.flex-1') || currentTitle.parentElement;
    var currentSynopsis = info && info.querySelector('p[class*="leading-relaxed"]');
    var currentGenres = [];
    if (info) info.querySelectorAll('div.mb-6.flex.flex-wrap.gap-2 span').forEach(function (el) {
      var value = el.textContent.trim();
      if (value) currentGenres.push(value);
    });
    var currentEpisodes = [];
    var currentSeen = {};
    currentLinks.forEach(function (a) {
      var href = _absUrl(a.getAttribute('href') || '', location.origin);
      var match = href.match(/\\/watch\\/([^/?#]+)\\/(\\d+)(?:[/?#]|$)/i);
      var movie = href.match(/\\/watch\\/movie\\/([^/?#]+)(?:[/?#]|$)/i);
      if ((!match && !movie) || currentSeen[href]) return;
      currentSeen[href] = true;
      var number = match ? parseInt(match[2], 10) : 1;
      currentEpisodes.push({
        title: movie ? 'فيلم' : ('الحلقة ' + number),
        number: number,
        type: movie ? 'فيلم' : '',
        screenshot: (currentPoster && currentPoster.getAttribute('src')) || '',
        href: href,
      });
    });
    currentEpisodes.sort(function (a, b) { return a.number - b.number; });
    return {
      title: currentTitle.textContent.trim(),
      poster: (currentPoster && currentPoster.getAttribute('src')) || '',
      synopsis: (currentSynopsis && currentSynopsis.textContent.trim()) || '',
      genres: currentGenres,
      episodes: currentEpisodes,
    };
  }
  var titleEl = document.querySelector('.anime-details-title') || document.querySelector('h1');
  var posterImg = document.querySelector('.anime-thumbnail img');
  var synopsisEl = document.querySelector('.anime-story');
  var genres = [];
  document.querySelectorAll('.anime-genres a').forEach(function (a) { genres.push(a.textContent.trim()); });

  var raw = findProcessedData();
  var decoded = decodeEpisodeData(raw);
  var episodes = decoded.map(function (ep) {
    var url = ep.url || '';
    if (url && url.indexOf('http') !== 0) url = location.origin + '/' + url.replace(/^\\//, '');
    var num = typeof ep.number === 'string' ? parseInt(ep.number, 10) : (ep.number || 0);
    // Site data sometimes carries type="الحلقة 5" WITH number=5 — the old
    // concat produced "الحلقة 5 5". Keep the type text when it already ends
    // with this episode's number.
    var typeText = (ep.type || '').trim();
    var numText = ep.number != null && ep.number !== '' ? String(ep.number) : '';
    var epTitle;
    if (!typeText) epTitle = numText ? ('الحلقة ' + numText) : ('Episode ' + num);
    else {
      var tail = numText && typeText.slice(-numText.length) === numText;
      var before = numText ? typeText.charAt(typeText.length - numText.length - 1) : '';
      epTitle = (tail && !/[0-9]/.test(before)) ? typeText : (typeText + ' ' + numText).trim();
    }
    return {
      title: epTitle,
      number: num,
      type: ep.type || '',
      screenshot: ep.screenshot || '',
      href: url || null,
    };
  }).filter(function (e) { return e.href; });
  episodes.sort(function (a, b) { return a.number - b.number; });

  // DOM fallback if decoder yielded nothing
  if (episodes.length === 0) {
    var seen = {};
    document.querySelectorAll('a[href*="/episode/"]').forEach(function (a) {
      var href = a.getAttribute('href') || '';
      if (!href || seen[href] || !/\\/episode\\//.test(href)) return;
      seen[href] = true;
      var label = (a.textContent || '').trim();
      var numMatch = label.match(/(\\d+)/) || href.match(/(\\d+)\\/?$/);
      var num = numMatch ? parseInt(numMatch[1], 10) : episodes.length + 1;
      episodes.push({ title: label || ('Episode ' + num), number: num, type: '', screenshot: '', href: href });
    });
    episodes.sort(function (a, b) { return a.number - b.number; });
  }

  return {
    title: (titleEl && titleEl.textContent.trim()) || '',
    poster: (posterImg && (posterImg.getAttribute('data-image') || posterImg.getAttribute('src'))) || '',
    synopsis: (synopsisEl && synopsisEl.textContent.trim()) || '',
    genres: genres,
    episodes: episodes,
    _debug: { hasProcessedData: !!raw, decodedCount: decoded.length },
  };
}
// Wait for either processedEpisodeData OR detail-title to appear (CF passed).
_waitFor(
  function(){
    return !!findProcessedData()
        || !!document.querySelector('main h1 + *, main a[href*="/watch/"]')
        || !!document.querySelector('.anime-details-title, .anime-page-link, .anime-thumbnail');
  },
  function(ok, reason){
    if (!ok) { _send('error', { message: reason }); return; }
    // If the episode payload is already present, scrape and return at once —
    // no need to burn 2.5s waiting. Only wait when we matched on the detail
    // DOM and the site's JS may not have populated the data yet.
    if (document.querySelector('main a[href*="/watch/"]') || findProcessedData()) {
      _send('result', { data: scrape() });
    } else {
      // Short grace for the site's JS to populate the episode payload; poll
      // every 200ms so we return the moment it lands instead of a fixed wait.
      var waited = 0;
      var iv = setInterval(function(){
        waited += 200;
        if (findProcessedData() || waited >= 1600) {
          clearInterval(iv);
          _send('result', { data: scrape() });
        }
      }, 200);
    }
  },
  25000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// EPISODES (anime4up) — list page with episode anchors
// ──────────────────────────────────────────────────────────────
export const EXTRACT_EPISODES_4UP = `(function(){${HELPERS}
function up4EpisodeNumber(href) {
  if (!href) return null;
  try {
    var decoded = decodeURIComponent(href);
    var m = decoded.match(/الحلقة[\\s-]*(\\d+)/);
    if (m) return parseInt(m[1], 10);
    var slug = decoded.replace(/\\/$/, '').split('/').pop() || '';
    var tail = slug.match(/-(\\d+)(?:[-/].*)?$/);
    if (tail) return parseInt(tail[1], 10);
  } catch(e) {}
  return null;
}
function scrape() {
  var titleEl = document.querySelector('.anime-details-title') || document.querySelector('h1');
  var posterImg = document.querySelector('.anime-thumbnail img');
  var synopsisEl = document.querySelector('.anime-story');
  var genres = [];
  document.querySelectorAll('.anime-genres a').forEach(function (a) { genres.push(a.textContent.trim()); });

  var seen = {};
  var episodes = [];
  document.querySelectorAll('a[href*="/episode/"]').forEach(function (a) {
    var href = a.getAttribute('href') || '';
    if (!href || seen[href]) return;
    var num = up4EpisodeNumber(href);
    if (num == null) return;
    seen[href] = true;
    // anime4up's episode <a> wraps the whole card, so a.textContent slurps the
    // anime name, air date and "مترجم اون لاين" decorations into one junk
    // string. The number is parsed reliably from the href, so build a clean
    // "الحلقة N" label instead of trusting the anchor text.
    episodes.push({
      title: 'الحلقة ' + num,
      number: num,
      type: '',
      screenshot: '',
      href: _absUrl(href, '${UP4_BASE}'),
    });
  });
  episodes.sort(function (a, b) { return a.number - b.number; });

  return {
    title: (titleEl && titleEl.textContent.trim()) || '',
    poster: (posterImg && (posterImg.getAttribute('data-image') || posterImg.getAttribute('src'))) || '',
    synopsis: (synopsisEl && synopsisEl.textContent.trim()) || '',
    genres: genres,
    episodes: episodes,
  };
}
_waitFor(
  function(){ return !!document.querySelector('a[href*="/episode/"], .anime-details-title'); },
  function(ok, reason){
    if (ok) setTimeout(function(){ _send('result', { data: scrape() }); }, 600);
    else _send('error', { message: reason });
  },
  25000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// CROSS-SOURCE TITLE MATCH — used to find an anime's anime4up URL by
// searching anime4up by witanime title (and vice versa). Returns the
// best-scoring card URL.
// ──────────────────────────────────────────────────────────────
export const EXTRACT_TITLE_MATCH = (want: string) => `(function(){${HELPERS}
// Convert spelled-out / arabic-digit season words to a number so we can
// compare seasons across the two sites (which name them differently).
function seasonNum(s) {
  // Unicode roman numerals (witanime prints "Ⅲ") folded to ASCII up front so
  // the Roman checks below see "III".
  var uniRomans = { '\\u2160': 'I', '\\u2161': 'II', '\\u2162': 'III', '\\u2163': 'IV',
                    '\\u2164': 'V', '\\u2165': 'VI', '\\u2166': 'VII', '\\u2167': 'VIII',
                    '\\u2168': 'IX', '\\u2169': 'X', '\\u216A': 'XI', '\\u216B': 'XII' };
  var folded = String(s || '').replace(/[\\u2160-\\u217f]/g, function (ch) {
    return uniRomans[ch] || ch;
  });
  var t = folded.toLowerCase();
  // arabic-indic digits → latin
  t = t.replace(/[\\u0660-\\u0669]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); });
  var m = t.match(/(?:season|s|part|cour|الجزء|الموسم)\\s*([0-9]+)/);
  if (m) return parseInt(m[1], 10);
  // Ordinal-before-keyword form: "7th Season", "2nd Part", "3rd Cour".
  m = t.match(/\\b([0-9]+)(?:st|nd|rd|th)\\s+(?:season|part|cour)\\b/);
  if (m) return parseInt(m[1], 10);
  var words = { 'first': 1, 'second': 2, 'third': 3, 'fourth': 4, 'fifth': 5,
                'الاول': 1, 'الأول': 1, 'الثاني': 2, 'الثالث': 3, 'الرابع': 4, 'الخامس': 5 };
  for (var k in words) { if (t.indexOf(k) !== -1) return words[k]; }
  // Roman-numeral seasons ("Mushoku Tensei III", anime4up slug
  // "mushoku-tensei-ii-…"). Multi-letter romans (ii..ix) are unambiguous, so
  // match any case; single V/X collide with real words, so accept them only
  // UPPERCASE. "I" is season 1 (the default) and too collision-prone to match.
  var romans = { 'II': 2, 'III': 3, 'IV': 4, 'V': 5, 'VI': 6, 'VII': 7, 'VIII': 8, 'IX': 9, 'X': 10 };
  var rm = folded.match(/\\b(VIII|VII|VI|IV|IX|III|II)\\b/i);
  if (rm) return romans[rm[1].toUpperCase()];
  var rs = folded.match(/\\b(X|V)\\b/);
  if (rs) return romans[rs[1]];
  return 0; // 0 = unspecified (treated as season 1-ish, never penalised hard)
}
// Latin-only normalisation: lowercase, drop Arabic, strip season/format
// noise, keep alphanumerics.
function normLatin(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\\u0600-\\u06FF]+/g, ' ')
    .replace(/\\b(the\\s+movie|movie|ova|ona|special|tv|season|part|cour|final)\\b/g, ' ')
    .replace(/\\bs\\s*\\d+\\b/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();
}
// Arabic-only normalisation: strip tashkeel, keep arabic letters.
function normArabic(s) {
  return String(s || '')
    .replace(/[\\u064B-\\u0652]/g, '')
    .replace(/[^\\u0600-\\u06FF ]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();
}
function toks(s) { return s.split(' ').filter(function (w) { return w.length > 1; }); }
// Token overlap as a ratio of the smaller set (0..1) — lets short and
// partial titles match without needing many shared words.
function overlap(a, b) {
  if (!a.length || !b.length) return 0;
  var set = {}; a.forEach(function (w) { set[w] = true; });
  var shared = 0;
  b.forEach(function (w) { if (set[w]) { shared++; set[w] = false; } });
  return shared / Math.min(a.length, b.length);
}
function scrape() {
  var rawWant = ${JSON.stringify(want)};
  var wantL = normLatin(rawWant), wantA = normArabic(rawWant);
  var wantLT = toks(wantL), wantAT = toks(wantA);
  var wantSeason = seasonNum(rawWant);
  var best = { url: null, score: 0 };
  function consider(rawT, h) {
    if (!h || !rawT) return;
    var gotL = normLatin(rawT), gotA = normArabic(rawT);
    var score = 0;
    if (wantL && gotL && gotL === wantL) score = 100;
    else if (wantL && gotL && (gotL.indexOf(wantL) === 0 || wantL.indexOf(gotL) === 0)) score = 85;
    else if (wantA && gotA && gotA === wantA) score = 95;
    else {
      var r = Math.max(overlap(wantLT, toks(gotL)), overlap(wantAT, toks(gotA)));
      score = Math.round(r * 75);
    }
    var gotSeason = seasonNum(rawT);
    if (score > 0 && wantSeason && gotSeason) {
      if (wantSeason === gotSeason) score += 8;
      else score -= 12;
    }
    if (score > best.score) best = { url: h, score: score };
  }
  _siteCards().forEach(function (item) { consider(item.title, item.href); });
  document.querySelectorAll('.anime-card-container').forEach(function (el) {
    var titleEl = el.querySelector('.anime-card-title h3 a');
    var hrefEl = el.querySelector('.anime-card-poster a.overlay');
    var rawT = titleEl && titleEl.textContent;
    var h = hrefEl && hrefEl.getAttribute('href');
    consider(rawT, h);
  });
  // Permissive threshold: a ~0.5 token-overlap ratio (≈37) is enough.
  return { url: best.score >= 34 ? best.url : null, score: best.score };
}
_waitFor(
  function(){ return !!document.querySelector('a[href*="/anime/"] h3, a[href*="/movie/"] h3, .anime-card-container, .no-results, .search-empty'); },
  function(ok){ _send('result', { data: ok ? scrape() : { url: null, score: 0 } }); },
  18000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// SEARCH — anime card grid
// ──────────────────────────────────────────────────────────────
export const EXTRACT_SEARCH = `(function(){${HELPERS}
function scrape() {
  var current = _siteCards();
  if (current.length) return { results: current };
  var seen = {};
  var results = [];
  document.querySelectorAll('.anime-card-container').forEach(function (el) {
    var hrefEl = el.querySelector('.anime-card-poster a.overlay');
    var titleEl = el.querySelector('.anime-card-title h3 a');
    var href = (hrefEl && hrefEl.getAttribute('href')) || '';
    var title = (titleEl && titleEl.textContent.trim()) || '';
    if (!href || !title || seen[href]) return;
    seen[href] = true;
    results.push({ title: title, href: href, image: _bestImg(el), type: null, status: null, synopsis: null });
  });
  return { results: results };
}
_waitFor(
  function(){ return !!document.querySelector('a[href*="/anime/"] h3, a[href*="/movie/"] h3, .anime-card-container, .search-results, .no-results'); },
  function(ok, reason){
    // For search, empty results page is also a valid outcome
    if (ok || document.querySelector('.no-results, .search-empty')) _send('result', { data: scrape() });
    else _send('error', { message: reason });
  },
  20000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// RENDERED HTML — load a page in the real-browser WebView and return its fully
// rendered HTML once a marker substring shows up (or after a bounded wait).
// anime3rb / vid3rb pages are pulled this way when their raw-fetch path is
// Cloudflare-challenged on-device: OkHttp (RN's fetch) receives the challenge
// page instead of content, but the WebView solves the challenge like every
// other source, so the real HTML (carrying video_url / video_sources) comes
// back. A timed-out challenge or missing content must stay a failure.
// ──────────────────────────────────────────────────────────────
export const EXTRACT_RENDERED_HTML = (marker: string, rawText = false, timeoutMs = 20000) => `(function(){${HELPERS}
var MARKER = ${JSON.stringify(marker || "")};
var RAW_TEXT = ${rawText};
var _htmlTick = 0;
_waitFor(
  function(){
    if (!MARKER) return document.readyState !== 'loading';
    // Cheap check first: textContent covers script text, where the markers
    // (video_url / video_sources) actually live. Only serialize the full DOM
    // every ~4th tick (the old predicate re-serialized a 1-2MB page every
    // 350ms for up to 20s) — still catches markers that only appear in markup.
    try { if ((document.documentElement.textContent || '').indexOf(MARKER) >= 0) return true; } catch (e) {}
    _htmlTick++;
    if (_htmlTick % 4 !== 0) return false;
    var html = document.documentElement ? document.documentElement.innerHTML : '';
    return html.indexOf(MARKER) >= 0;
  },
  function(ok, reason){
    if (!ok) { _send('error', { message: reason === 'cf-still-active' ? 'source challenge did not finish verification' : 'source content verification timed out', marker: MARKER }); return; }
    try {
      // Chromium wraps JSON/plain responses in <pre>; return the original bytes.
      var pre = RAW_TEXT && document.querySelector('body > pre');
      var html = pre ? pre.textContent : document.documentElement.outerHTML;
      _send('result', { data: { html: html } });
    }
    catch (e) { _send('error', { message: String(e) }); }
  },
  ${timeoutMs}, 350
);
})();true;`;

// Cloudflare warm-up: load a source's home page and report as soon as any
// challenge has cleared and the document is parsed. The point is the side
// effect: the shared cookie jar now holds a fresh cf_clearance for the host,
// so the next direct fetch / scrape on it skips the challenge (see cfWarm.ts).
export const WARM_CF = `(function(){${HELPERS}
_waitFor(
  function(){ return !!document.body; },
  function(ok, reason){
    if (ok) _send('result', { data: { ok: true } });
    else _send('error', { message: reason === 'cf-still-active' ? 'source challenge did not finish verification' : 'warm-up timed out' });
  },
  25000, 300
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// RECENT — paginated episode archive (.anime-card-container with episode hrefs)
// ──────────────────────────────────────────────────────────────
export const EXTRACT_RECENT = `(function(){${HELPERS}
function toAnimeUrl(href) {
  if (!href) return null;
  if (href.indexOf('/anime/') >= 0) return href;
  if (href.indexOf('/episode/') < 0) return null;
  try {
    var d = decodeURIComponent(href);
    var stripped = d.replace(/-?الحلقة[-\\s]*\\d+[^/]*/, '');
    var converted = stripped.replace('/episode/', '/anime/');
    if (converted !== d && converted.indexOf('/anime/') >= 0) {
      var u = new URL(converted);
      return u.origin + u.pathname.split('/').map(function (seg, i) {
        return i === 0 ? seg : encodeURIComponent(decodeURIComponent(seg));
      }).join('/');
    }
  } catch (e) {}
  return null;
}
function scrape() {
  var current = _siteEpisodes();
  if (current.length) return { episodes: current };
  var seen = {};
  var episodes = [];
  document.querySelectorAll('.anime-card-container').forEach(function (el) {
    var hrefEl = el.querySelector('.anime-card-poster a.overlay');
    var href = (hrefEl && hrefEl.getAttribute('href')) || '';
    if (!href || seen[href]) return;
    seen[href] = true;
    var titleEl = el.querySelector('.anime-card-title h3 a, .anime-card-title a');
    var animeTitle = (titleEl && titleEl.textContent.trim()) || '';
    var badge = (el.querySelector('.anime-card-status, [class*="episode"]') && el.querySelector('.anime-card-status, [class*="episode"]').textContent.trim()) || '';
    // Prefer an explicit anime-page link in the card; fall back to the
    // slug-derived URL so this still works on episode-only listings.
    var animePageEl = el.querySelector('.anime-card-title a[href*="/anime/"], .ep-card-anime-title a[href*="/anime/"], a[href*="/anime/"]');
    var animeHref = (animePageEl && animePageEl.getAttribute('href')) || toAnimeUrl(href) || href;
    episodes.push({
      title: badge ? (animeTitle + ' - ' + badge) : animeTitle,
      href: href,
      image: _bestImg(el),
      animeTitle: animeTitle,
      animeHref: animeHref,
      isNew: true,
    });
  });
  return { episodes: episodes };
}
_waitFor(
  function(){ return !!document.querySelector('a[href*="/watch/"] h3, .anime-card-container, .episodes-card-container'); },
  function(ok, reason){ if (ok) _send('result', { data: scrape() }); else _send('error', { message: reason }); },
  25000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// GENRE / ALL-ANIME — paginated anime card grid
// ──────────────────────────────────────────────────────────────
export const EXTRACT_LISTING = `(function(){${HELPERS}
function scrape() {
  var current = _siteCards();
  if (current.length) return { items: current };
  var seen = {};
  var items = [];
  document.querySelectorAll('.anime-card-container').forEach(function (el) {
    var hrefEl = el.querySelector('.anime-card-poster a.overlay');
    var href = (hrefEl && hrefEl.getAttribute('href')) || '';
    if (!href || seen[href] || href.indexOf('/anime/') < 0) return;
    seen[href] = true;
    var titleEl = el.querySelector('.anime-card-title h3 a, .anime-card-title a');
    var typeEl = el.querySelector('.anime-card-type a');
    var statusEl = el.querySelector('.anime-card-status a');
    items.push({
      title: (titleEl && titleEl.textContent.trim()) || '',
      href: href,
      image: _bestImg(el),
      type: (typeEl && typeEl.textContent.trim()) || null,
      status: (statusEl && statusEl.textContent.trim()) || null,
      synopsis: null,
    });
  });
  return { items: items };
}
_waitFor(
  function(){ return !!document.querySelector('a[href*="/anime/"] h3, a[href*="/movie/"] h3, .anime-card-container'); },
  function(ok, reason){ if (ok) _send('result', { data: scrape() }); else _send('error', { message: reason }); },
  25000
);
})();true;`;

// The redesigned browse page applies genres through Livewire instead of a
// crawlable genre URL. Select the existing native checkbox and scrape the
// server-updated grid; no duplicate filter protocol to maintain.
export const EXTRACT_WIT_GENRE = (genre: string, page = 1) => `(function(){${HELPERS}
var GENRE = ${JSON.stringify(genre)};
var PAGE = ${page};
var sent = false;
function finish() {
  if (sent) return;
  sent = true;
  _send('result', { data: { items: _siteCards().filter(function (item) { return item.href.indexOf('/anime/') >= 0; }) } });
}
_waitFor(
  function(){
    return !!window.Livewire && Array.prototype.some.call(document.querySelectorAll('input[wire\\\\:model="selectedGenres"]'), function (el) {
      return el.value === GENRE;
    });
  },
  async function(ok, reason){
    if (!ok) { _send('error', { message: reason }); return; }
    try {
      var input = Array.prototype.find.call(document.querySelectorAll('input[wire\\\\:model="selectedGenres"]'), function (el) {
        return el.value === GENRE;
      });
      if (!input) { _send('error', { message: 'genre-not-found' }); return; }
      var before = (_siteCards()[0] || {}).href || '';
      input.click();
      var apply = document.querySelector('button[wire\\\\:click="applyFilters"]');
      if (apply) apply.click();
      await new Promise(function (resolve) {
        var started = Date.now();
        var iv = setInterval(function () {
          var first = (_siteCards()[0] || {}).href || '';
          if ((input.checked && first !== before) || Date.now() - started > 3500) { clearInterval(iv); resolve(); }
        }, 200);
      });
      if (PAGE > 1) {
        var component = (window.Livewire.all() || []).find(function (item) {
          return Array.isArray(item.reactive && item.reactive.selectedGenres);
        });
        if (component && component.$wire && component.$wire.$set) {
          var pageBefore = (_siteCards()[0] || {}).href || '';
          await component.$wire.$set('page', PAGE, true);
          await new Promise(function (resolve) {
            var started = Date.now();
            var iv = setInterval(function () {
              if (((_siteCards()[0] || {}).href || '') !== pageBefore || Date.now() - started > 3500) { clearInterval(iv); resolve(); }
            }, 200);
          });
        }
      }
      finish();
    } catch (e) { _send('error', { message: String(e && e.message || e) }); }
  },
  20000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// VIDEO SERVERS — load episode page, click each server tab, collect iframes.
// The site's own JS decodes the obfuscated server data into iframes on demand.
// ──────────────────────────────────────────────────────────────
export const EXTRACT_VIDEO_SERVERS = `(function(){${HELPERS}
${providerClassifierScript("provider")}
function badIframe(src) {
  if (!src || src.indexOf('http') !== 0) return true;
  if (/google|facebook|pyppo|popads|disqus/.test(src) && !/(?:drive|docs)[.]google[.]com[/]/.test(src)) return true;
  // Reject malformed hosts. witanime's loadIframe() decode occasionally
  // produces 'https://undefined/<encoded>' which dies with ERR_NAME_NOT_RESOLVED.
  try {
    var h = new URL(src).hostname.toLowerCase();
    if (!h || h === 'undefined' || h === 'null' || h.indexOf('.') < 0) return true;
  } catch (e) { return true; }
  return false;
}
function collectIframes(seen, out) {
  // anime4up servers: the embed URL lives in a data-watch attribute on each
  // tab <li>; the live iframe is only injected by JS on click and the markup
  // also hides copies inside inert <noscript> tags. Read the attribute
  // directly so we capture every server without depending on click handlers.
  document.querySelectorAll('#episode-servers li[data-watch], #watch-servers li[data-watch], li[data-watch]').forEach(function (li) {
    var src = (li.getAttribute('data-watch') || '').trim();
    if (badIframe(src) || seen[src]) return;
    seen[src] = true;
    // The label sits in the <a> alongside a <noscript><iframe></noscript>
    // copy of the embed; reading textContent directly drags the whole iframe
    // URL into the name, so strip those inert nodes off a clone first.
    var a = li.querySelector('a');
    var name = '';
    if (a) {
      var labelEl = a.cloneNode(true);
      labelEl.querySelectorAll('noscript, iframe, script').forEach(function (n) {
        if (n.parentNode) n.parentNode.removeChild(n);
      });
      name = (labelEl.textContent || '').replace(/\\s+/g, ' ').trim();
    }
    if (!name) name = 'Server ' + (out.length + 1);
    out.push({ id: String(out.length), name: name, iframeUrl: src, provider: provider(src) });
  });
  // Anime4up's server tabs are authoritative; page-wide iframes include ads.
  if (out.length && document.querySelector('#episode-servers li[data-watch]')) return;
  document.querySelectorAll('iframe').forEach(function (f) {
    var src = (f.src || f.getAttribute('data-src') || '').trim();
    if (badIframe(src) || seen[src]) return;
    seen[src] = true;
    out.push({ id: String(out.length), name: 'Server ' + (out.length + 1), iframeUrl: src, provider: provider(src) });
  });
}
function extractTitles() {
  var anime = document.querySelector('.anime-page-link a, h1 a[href*="/anime/"]') || document.querySelector('h1');
  var ep = document.querySelector('.main-section h3') || document.querySelector('.episode-title');
  var episodeTitle = (ep && ep.textContent.trim()) || '';
  if (!episodeTitle) {
    // The new Witanime watch page has no dedicated episode heading (the h1 is
    // the anime name), so the episode number comes from the URL instead:
    // /watch/<slug>/12 or /watch/movie/<slug>/1
    var isMovie = location.pathname.indexOf('/movie/') >= 0;
    var m = location.pathname.match(/\\/watch\\/(?:movie\\/)?[^\\/]+\\/(\\d+)/);
    episodeTitle = m ? (isMovie ? 'فيلم ' + m[1] : 'الحلقة ' + m[1]) : '';
  }
  return {
    episodeTitle: episodeTitle,
    animeTitle: (anime && anime.textContent.trim()) || '',
  };
}
async function runWitSite() {
  var root = document.querySelector('[x-data*="watchPlayer"]');
  var config = root && root.getAttribute('x-data') || '';
  var sourceMatch = config.match(/sourcesUrl:\\s*'([^']+)'/);
  var csrf = document.querySelector('meta[name="csrf-token"]');
  if (!sourceMatch || !csrf) { _send('error', { message: 'witanime-player-config-missing' }); return; }
  var sourcesUrl = sourceMatch[1].split(String.fromCharCode(92) + '/').join('/');
  try {
    var headers = { Accept: 'application/json', 'X-CSRF-TOKEN': csrf.getAttribute('content') || '' };
    // Reuse the site's manifest so its session-bound tokens stay in sync.
    var manifest = null;
    for (var wait = 0; wait < 32; wait++) {
      var state = window.Alpine && window.Alpine.$data && window.Alpine.$data(root);
      if (state && state.sourcesLoaded) {
        if (!state.sourcesError) manifest = { players: state.players };
        break;
      }
      await new Promise(function (r) { setTimeout(r, 250); });
    }
    if (!manifest) {
      var response = await fetch(sourcesUrl, { method: 'POST', headers: headers });
      if (!response.ok) throw new Error('sources-' + response.status);
      manifest = await response.json();
    }
    var entries = [];
    var seenLabels = {};
    Object.keys(manifest.players || {}).forEach(function (quality) {
      (manifest.players[quality] || []).forEach(function (entry) {
        var label = (entry.label || 'witanime').toLowerCase();
        // Qualities are ordered best-first. One entry per mirror avoids the
        // stream-source rate limit while preserving every distinct server.
        if (seenLabels[label]) return;
        seenLabels[label] = true;
        entries.push({ quality: quality, token: entry.token, label: label });
      });
    });
    function witPriority(label) {
      if (label.indexOf('hgcloud') >= 0) return 0;
      if (label.indexOf('videa') >= 0) return 1;
      if (label.indexOf('mp4upload') >= 0) return 2;
      return 3;
    }
    entries.sort(function (a, b) { return witPriority(a.label) - witPriority(b.label); });
    var resolved = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!/^[a-f0-9]{64}$/.test(entry.token || '')) continue;
      try {
        var ready = await fetch('/watch/stream-source/' + entry.token, { method: 'POST', headers: headers });
        if (ready.status === 429) {
          await new Promise(function (r) { setTimeout(r, 900); });
          ready = await fetch('/watch/stream-source/' + entry.token, { method: 'POST', headers: headers });
        }
        if (!ready.ok) continue;
        var settings = await ready.json();
        var hints = navigator.userAgentData;
        window.__witGateReplies = window.__witGateReplies || {};
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type:'wit-gate', token:entry.token, url:location.origin+'/watch/stream-gate/'+entry.token,
          ua:navigator.userAgent, language:navigator.language + ',en;q=0.9',
          brands:hints && hints.brands ? hints.brands.map(function (b) { return JSON.stringify(b.brand)+';v='+JSON.stringify(b.version); }).join(', ') : '',
          mobile:hints ? hints.mobile : true, platform:hints && hints.platform || 'Android'
        }));
        for (var gateWait = 0; gateWait < 52 && !(entry.token in window.__witGateReplies); gateWait++) await new Promise(function (r) { setTimeout(r,250); });
        var target = window.__witGateReplies[entry.token];
        resolved.push({
        id: entry.token,
        name: ((entry.label || 'WitAnime') + ' ' + entry.quality).trim(),
        iframeUrl: target || location.origin + '/watch/stream-gate/' + entry.token,
        provider: target ? provider(target) : 'generic',
        sandbox: settings.sandbox,
        referrerPolicy: settings.referrerPolicy,
        });
      } catch (e) {}
      // Bursting gates returns intermittent 404/429 even for valid tokens.
      if (i + 1 < entries.length) await new Promise(function (r) { setTimeout(r, 1200); });
    }
    var titles = extractTitles();
    var episodeLabel = null;
    document.querySelectorAll('main h1 ~ span').forEach(function (span) {
      if (!episodeLabel && /الحلقة|فيلم/.test(span.textContent || '')) episodeLabel = span;
    });
    _send('result', { data: {
      servers: resolved,
      episodeTitle: (episodeLabel && episodeLabel.textContent.trim()) || titles.episodeTitle,
      animeTitle: titles.animeTitle,
      up4EpisodeUrl: null,
      up4AnimeUrl: null,
    } });
  } catch (e) {
    _send('error', { message: String(e && e.message || e) });
  }
}
async function runClicks() {
  // Install the popup guard after source verification, before the tab sweep.
  window.open = function(){ return null; };
  var seen = {};
  var out = [];
  var titles = extractTitles();

  // Continuously collect as the DOM mutates. Server iframes are injected
  // asynchronously after a tab is clicked (sometimes hundreds of ms later),
  // so a fixed wait can miss them intermittently. A MutationObserver catches
  // every iframe / data-watch tab the moment it appears, regardless of timing.
  var observer = null;
  try {
    observer = new MutationObserver(function () { collectIframes(seen, out); });
    // Observe the document node, not documentElement — with early injection
    // the root element may not exist yet, and observe(null) would throw the
    // observer away entirely.
    observer.observe(document, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['data-watch', 'src'],
    });
  } catch (e) {}

  // anime4up (2026-11-29+): data-watch holds an opaque 64-hex id, not a URL.
  // Resolve each id the way the page's own player does — a same-origin POST to
  // <page>?a4sl_media=1 returning {play: embedUrl}. Running in the page, the
  // WebView already sends the site's live Origin, which the endpoint requires.
  try {
    var epIdMatch = (document.documentElement.innerHTML.match(/\\bepisodeId\\s*=\\s*["']?(\\d+)/) || [])[1];
    var hashed = [];
    document.querySelectorAll('#episode-servers li[data-watch]').forEach(function (li) {
      var tok = (li.getAttribute('data-watch') || '').trim();
      if (!/^[a-f0-9]{64}$/.test(tok)) return;
      var nameEl = li.querySelector('.watch-server-name') || li.querySelector('a');
      var qEl = li.querySelector('.quality');
      hashed.push({
        tok: tok,
        name: ((nameEl && nameEl.textContent) || '').replace(/\\s+/g, ' ').trim(),
        quality: ((qEl && qEl.textContent) || '').replace(/\\s+/g, ' ').trim(),
      });
    });
    if (epIdMatch && hashed.length) {
      var endpoint = location.origin + location.pathname + '?a4sl_media=1';
      var plays = await Promise.all(hashed.map(function (h) {
        return fetch(endpoint, {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'Accept': 'application/json' },
          body: new URLSearchParams({ ep: String(epIdMatch), kind: 'watch', id: h.tok }),
        }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
      }));
      plays.forEach(function (p, i) {
        var src = p && typeof p.play === 'string' ? p.play : '';
        if (badIframe(src) || seen[src]) return;
        seen[src] = true;
        // Same FHD/HD/SD tag as up4QualityTag in direct.ts: "متعدد الجودات" is
        // 1080p-capable on anime4up's HLS players + megamax, the HD copy elsewhere.
        var prov = provider(src);
        var q = hashed[i].quality;
        var tag = /^(fhd|full\\s*hd|1080p?)$/i.test(q) ? 'FHD'
          : /^(hd|720p?)$/i.test(q) ? 'HD'
          : /^(sd|480p?|360p?)$/i.test(q) ? 'SD'
          : /متعدد|multi/i.test(q) ? ((prov === 'anime4upcdn' || prov === 'share4max') ? 'FHD' : 'HD') : '';
        var nm = hashed[i].name || ('Server ' + (out.length + 1));
        out.push({ id: String(out.length), name: tag ? nm + ' [' + tag + ']' : nm, iframeUrl: src, provider: prov });
      });
    }
  } catch (e) {}

  // 1st pass: harvest data-watch attributes + any iframes already rendered.
  // Both anime4up and witanime keep embed URLs in li[data-watch].
  collectIframes(seen, out);
  await new Promise(function (r) { setTimeout(r, 100); });
  collectIframes(seen, out);

  // 2nd pass: click through every server tab so witanime's lazy-injected
  // iframes get created. The observer above collects whatever each click
  // produces, even if it renders after the per-click wait.
  var TAB_SEL = '#episode-servers .server-link, .server-btn, [data-server], .servers-list a, ul.servers li a, .episode-servers a, .server-tabs li, .servers-tabs a';
  async function clickSweep() {
    var tabs = document.querySelectorAll(TAB_SEL);
    for (var i = 0; i < tabs.length && i < 20; i++) {
      var t = tabs[i];
      var name = (t.textContent || '').trim() || ('Server ' + (i + 1));
      var before = out.length;
      try { t.click(); } catch (e) {}
      await new Promise(function (r) { setTimeout(r, 120); });
      collectIframes(seen, out);
      // Rename just-added entries with the tab name
      for (var j = before; j < out.length; j++) out[j].name = name;
    }
  }
  await clickSweep();

  // Final settle: catch any iframe that injected after its tab's window.
  await new Promise(function (r) { setTimeout(r, 350); });
  collectIframes(seen, out);

  // Nothing collected: the clicks fired before the site's own decode script
  // attached its tab handlers — the extractor now runs at DOMContentLoaded,
  // where async/deferred site scripts (the _zX/_zK registry decoder) may
  // still be in flight. Give them a moment and re-sweep before giving up.
  for (var round = 0; round < 5 && out.length === 0; round++) {
    await new Promise(function (r) { setTimeout(r, 800); });
    collectIframes(seen, out);
    if (out.length > 0) break;
    await clickSweep();
  }
  if (observer) { try { observer.disconnect(); } catch (e) {} }

  // Harvest a direct anime4up link if witanime embeds one on this page — an
  // exact episode URL lets us pull the anime4up servers with zero title/
  // episode-number guessing. Prefer an episode link over an anime-page link.
  var up4EpisodeUrl = null, up4AnimeUrl = null;
  document.querySelectorAll('a[href*="anime4up"]').forEach(function (a) {
    var h = (a.getAttribute('href') || '').trim();
    if (!h) return;
    if (h.indexOf('http') !== 0) h = (h.indexOf('//') === 0 ? 'https:' : 'https://') + h.replace(/^\\/+/, '');
    var dh = h;
    try { dh = decodeURIComponent(h); } catch (e) {}
    if (/\\/episode\\/|الحلقة/.test(dh)) { if (!up4EpisodeUrl) up4EpisodeUrl = h; }
    else if (/anime4up/.test(h) && !up4AnimeUrl) { up4AnimeUrl = h; }
  });

  _send('result', { data: { servers: out, episodeTitle: titles.episodeTitle, animeTitle: titles.animeTitle, up4EpisodeUrl: up4EpisodeUrl, up4AnimeUrl: up4AnimeUrl } });
}
_waitFor(
  function(){ return !!document.querySelector('[x-data*="watchPlayer"], iframe, #episode-servers, .server-btn, .anime-page-link, .main-section'); },
  function(ok, reason){
    if (ok) {
      if (document.querySelector('[x-data*="watchPlayer"]')) runWitSite();
      else setTimeout(runClicks, 200);
    }
    else _send('error', { message: reason });
  },
  30000
);
})();true;`;

// ──────────────────────────────────────────────────────────────
// VIDEO URL hook — injected BEFORE the embed page loads.
// Captures the first m3u8/mp4 URL the player tries to load via
// fetch/XHR/<video> — used as a fallback when HTML extraction fails.
// ──────────────────────────────────────────────────────────────
export const HOOK_VIDEO_BEFORE = `
(function () {
  if (window.__videoHookInstalled) return true;
  window.__videoHookInstalled = true;
  window.__hookedUrls = [];

  // Hidden-scrape playback must be SILENT. The embed player has to start
  // (we capture the media URL from its requests) but the user may already
  // be elsewhere in the app — never let embed audio escape the hidden
  // WebView. Mute at play() time so even unmuted autoplays stay silent.
  try {
    var _origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      try { this.muted = true; this.volume = 0; } catch (e) {}
      return _origPlay.apply(this, arguments);
    };
  } catch (e) {}

  function isVideoUrl(u) {
    if (typeof u !== 'string') return false;
    if (/\\.(m3u8|mp4|mkv|webm|ogg)(\\?|$)/i.test(u)) return true;
    // videa.hu streams carry NO file extension — the path is
    // /static/<quality>/<numeric id>?md5=...&expires=... — so the extension
    // check above never matches them.
    return /videa\\.hu\\/static\\/.*[?&]md5=/i.test(u);
  }
  function isDecoy(u) {
    var lu = (u || '').toLowerCase();
    return /test-videos\\.co\\.uk|bigbuckbunny|sample[-_.]|placeholder|tos\\.mp4|googleapis\\.com\\/.*oggtheora|\\/lol\\/file\\.mp4|doubleclick|adserv|\\/vast|preroll|\\/ads\\//.test(lu);
  }
  function maybeReport(u) {
    if (!isVideoUrl(u) || isDecoy(u)) return;
    if (window.__hookedUrls.indexOf(u) !== -1) return;
    window.__hookedUrls.push(u);
  }
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        var u = typeof input === 'string' ? input : (input && input.url);
        maybeReport(u);
      } catch (e) {}
      return origFetch.apply(this, arguments);
    };
  }
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { maybeReport(url); } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  setInterval(function () {
    document.querySelectorAll('video,audio').forEach(function (v) {
      try { v.muted = true; v.volume = 0; } catch (e) {}
      if (v.src) maybeReport(v.src);
      if (v.currentSrc) maybeReport(v.currentSrc);
      v.querySelectorAll('source').forEach(function (s) { if (s.src) maybeReport(s.src); });
    });
    // <video> element requests bypass fetch/XHR, but they DO land in the
    // resource-timing log — scan it so progressive MP4 loads (videa,
    // mp4upload) are captured even when the src attribute is cleared.
    try {
      performance.getEntriesByType('resource').forEach(function (en) { maybeReport(en.name); });
    } catch (e) {}
  }, 500);
  return true;
})();
true;
`;

// ──────────────────────────────────────────────────────────────
// VIDEO URL extraction — injected AFTER the embed page loads.
// Strategy (highest reliability first):
//   1) Provider-specific (dailymotion metadata API)
//   2) Packed-JS unpacker (mp4upload, streamwish, hgcloud, …)
//   3) JWPlayer / source-tag / generic m3u8/mp4 regex on HTML
//   4) Wait for fetch/XHR hook from HOOK_VIDEO_BEFORE (auto-clicks play)
//
// The URLs from packed JS have all tokens baked in → playable in native
// player without cookies (just Referer/Origin headers which the player
// already sets).
// ──────────────────────────────────────────────────────────────
// vid3rb's player no longer inlines its qualities: the page passes an
// invisible Cloudflare Turnstile check, then XHRs /player/<id>/sources with
// that token (a raw GET gets 422). Loading the page in the hidden WebView lets
// it run its own check like any visitor's browser; this document-start hook
// records the reply. It also keeps the hidden player silent.
export const HOOK_VID3RB_SOURCES_BEFORE = `
(function () {
  if (window.__pfVid3rbHook) return true;
  window.__pfVid3rbHook = true;
  window.__pfVid3rbSources = null;
  window.__pfVid3rbStatus = 0;
  try {
    HTMLMediaElement.prototype.play = function () {
      try { this.muted = true; this.pause(); } catch (e) {}
      return Promise.resolve();
    };
  } catch (e) {}
  try {
    var X = window.XMLHttpRequest;
    var origOpen = X.prototype.open;
    var origSend = X.prototype.send;
    X.prototype.open = function (method, url) {
      this.__pfUrl = String(url || '');
      return origOpen.apply(this, arguments);
    };
    X.prototype.send = function () {
      var xhr = this;
      var u = xhr.__pfUrl || '';
      if (u.indexOf('/player/') >= 0 && u.indexOf('/sources?') >= 0) {
        xhr.addEventListener('load', function () {
          window.__pfVid3rbStatus = xhr.status;
          if (xhr.status >= 200 && xhr.status < 300) {
            try { window.__pfVid3rbSources = JSON.parse(xhr.responseText); } catch (e) {}
          }
        });
      }
      return origSend.apply(this, arguments);
    };
  } catch (e) {}
  return true;
})();
`;

// Waits for the hook's capture. Never interacts with the challenge: a visible
// (managed) Turnstile, a rejected token, or a firewall page all fail fast so
// the watch screen moves on to other servers.
export const COLLECT_VID3RB_SOURCES_AFTER = (timeoutMs = 25000) => `(function(){${HELPERS}
  if (window.__pfVid3rbCollecting) return true;
  window.__pfVid3rbCollecting = true;
  var started = Date.now();
  var deadline = started + ${Math.max(5000, timeoutMs)};
  function blocked() {
    var t = (document.title || '') + ' ' + ((document.body && document.body.innerText) || '').slice(0, 2000);
    return /Sorry, you have been blocked|You are unable to access/i.test(t);
  }
  function challengeVisible() {
    var cw = document.querySelector('.captcha-wrapper');
    if (!cw) return false;
    try { return window.getComputedStyle(cw).display !== 'none' && Date.now() - started > 1500; } catch (e) { return false; }
  }
  function tick() {
    var s = window.__pfVid3rbSources;
    if (s && typeof s.length === 'number') { _send('result', { data: { sources: s, ua: navigator.userAgent } }); return; }
    if (blocked()) { _send('error', { message: 'source firewall block (cf-hard-block)' }); return; }
    var st = window.__pfVid3rbStatus;
    if (st && (st < 200 || st > 299)) { _send('error', { message: 'vid3rb turnstile rejected (' + st + ')' }); return; }
    if (challengeVisible()) { _send('error', { message: 'vid3rb turnstile needs interaction' }); return; }
    var html = document.documentElement ? document.documentElement.outerHTML : '';
    if (/video_sources\\s*=\\s*\\[\\{/.test(html)) { _send('result', { data: { html: html, ua: navigator.userAgent } }); return; }
    if (Date.now() > deadline) { _send('error', { message: 'vid3rb sources timed out' }); return; }
    setTimeout(tick, 250);
  }
  tick();
  return true;
})();`;

export const COLLECT_VIDEO_AFTER = `
(function () {
  // This script now runs in EVERY frame (allFrames job flag) so providers
  // that nest the real player in an iframe (videa via vidvaita/vidit) still
  // get extracted. Subframes may report a found URL but must stay silent on
  // failure — only the main frame is allowed to fail the job.
  var isTop = true;
  try { isTop = (window.top === window.self); } catch (e) { isTop = false; }
  if (!isTop && /google|doubleclick|facebook|analytics|adservice|popads|pyppo|disqus/i.test(location.host)) return true;
  function send(type, payload) {
    try { window.ReactNativeWebView.postMessage(JSON.stringify(Object.assign({type:type}, payload))); } catch (e) {}
  }
  function isDecoy(u) {
    var lu = (u || '').toLowerCase();
    if (!lu || lu.indexOf('http') !== 0) return true;
    return /test-videos\\.co\\.uk|bigbuckbunny|sample[-_.]|placeholder|tos\\.mp4|googleapis\\.com\\/.*oggtheora|\\/lol\\/file\\.mp4|doubleclick|adserv|\\/vast|preroll|\\/ads\\//.test(lu);
  }
  function isEmbedPage(u) {
    var lu = (u || '').toLowerCase();
    return /\\/embed|mp4upload\\.com\\/e|hgcloud\\.to\\/e\\/|yonaplay\\.net\\/embed/.test(lu);
  }
  function isTracker(u) {
    var lu = (u || '').toLowerCase();
    return /google|facebook|cloudflare|analytics|tracker/.test(lu);
  }

  // ── packed-JS unpacker ──
  function unpack(p, a, c, k) {
    var chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    function baseN(n, r) {
      var s = '';
      while (n > 0) { s = chars[n % r] + s; n = Math.floor(n / r); }
      return s || '0';
    }
    while (c--) {
      if (k[c]) p = p.replace(new RegExp('\\\\b' + baseN(c, a) + '\\\\b', 'g'), k[c]);
    }
    return p;
  }
  function extractPackedJS(html) {
    // The packer's function body can't be matched with [^}] — real packer
    // output nests braces inside it, so the old single-regex approach never
    // matched (mp4upload/streamwish packed sources silently fell through).
    // Find the eval head, then match the packed args from there. The last
    // param is 'd' or 'r' depending on the packer variant.
    var head = /eval\\s*\\(\\s*function\\s*\\(\\s*p\\s*,\\s*a\\s*,\\s*c\\s*,\\s*k\\s*,\\s*e\\s*,\\s*[dr]\\s*\\)/.exec(html);
    if (!head) return null;
    var m = html.slice(head.index).match(/\\}\\s*\\(\\s*'((?:[^'\\\\]|\\\\.)*)'\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*'((?:[^'\\\\]|\\\\.)*)'\\s*\\.\\s*split\\s*\\(\\s*'\\|'\\s*\\)/);
    if (!m) return null;
    try {
      var unpacked = unpack(m[1].replace(/\\\\(.)/g, '$1'), +m[2], +m[3], m[4].split('|'));
      return extractJWPlayer(unpacked) || extractGeneric(unpacked);
    } catch (e) { return null; }
  }
  function extractJWPlayer(html) {
    var res = [
      /file\\s*:\\s*["']([^"']+\\.m3u8[^"']*)["']/i,
      /file\\s*:\\s*["']([^"']+\\.mp4[^"']*)["']/i,
      /sources\\s*:\\s*\\[\\s*\\{\\s*(?:type\\s*:\\s*["'][^"']*["']\\s*,\\s*)?file\\s*:\\s*["']([^"']+)["']/i,
      /src\\s*:\\s*["']([^"']+\\.m3u8[^"']*)["']/i,
      /src\\s*:\\s*["']([^"']+\\.mp4[^"']*)["']/i,
      /player\\.src\\(\\{[^}]*?src\\s*:\\s*["']([^"']+)["']/i,
      /source\\s*:\\s*["']([^"']+\\.m3u8[^"']*)["']/i,
      /source\\s*:\\s*["']([^"']+\\.mp4[^"']*)["']/i,
    ];
    for (var i = 0; i < res.length; i++) {
      var m = html.match(res[i]);
      if (m && !isEmbedPage(m[1])) return m[1];
    }
    return null;
  }
  function extractSourceTag(html) {
    var m = html.match(/<source[^>]*?src\\s*=\\s*["']([^"']+\\.(?:mp4|m3u8|webm|mkv|ogg)[^"']*)["']/i)
         || html.match(/<video[^>]*?src\\s*=\\s*["']([^"']+\\.(?:mp4|m3u8|webm|mkv|ogg)[^"']*)["']/i);
    return m ? m[1] : null;
  }
  function extractGeneric(text) {
    var patterns = [/https?:\\/\\/[^"'\\s<>]+\\.m3u8[^"'\\s<>]*/gi, /https?:\\/\\/[^"'\\s<>]+\\.mp4[^"'\\s<>]*/gi, /https?:\\/\\/[^"'\\s<>]*videa\\.hu\\/static\\/[^"'\\s<>]*[?&]md5=[^"'\\s<>]*/gi];
    for (var i = 0; i < patterns.length; i++) {
      var ms = text.match(patterns[i]);
      if (ms) {
        for (var j = 0; j < ms.length; j++) {
          if (!isEmbedPage(ms[j]) && !isTracker(ms[j]) && !isDecoy(ms[j])) return ms[j];
        }
      }
    }
    return null;
  }
  function pickHooked() {
    if (!window.__hookedUrls || !window.__hookedUrls.length) return null;
    var us = window.__hookedUrls.filter(function (u) { return !isDecoy(u); });
    if (!us.length) return null;
    var master = us.find(function (u) { return /master\\.m3u8|playlist\\.m3u8|index\\.m3u8/i.test(u); });
    var m3u8 = us.find(function (u) { return /\\.m3u8/i.test(u); });
    var mp4 = us.find(function (u) { return /\\.mp4/i.test(u); });
    return master || m3u8 || mp4 || us[0];
  }

  // ── Provider-specific extractors ──
  // voe: sources object with base64-encoded 'hls'/'mp4' URLs (page may have
  // redirected from voe.sx to a random mirror domain first).
  function tryVoe(html) {
    var keys = ['hls', 'mp4', 'video_src'];
    for (var i = 0; i < keys.length; i++) {
      var m = html.match(new RegExp("['\\"]" + keys[i] + "['\\"]\\\\s*:\\\\s*['\\"]([^'\\"]+)['\\"]"));
      if (!m) continue;
      var u = m[1];
      if (u.indexOf('http') !== 0) { try { u = atob(u); } catch (e) { continue; } }
      if (u.indexOf('http') === 0 && !isDecoy(u)) return u;
    }
    return null;
  }
  // ok.ru: player options live in a data-options JSON attribute.
  function tryOkru() {
    var el = document.querySelector('[data-options]');
    if (!el) return null;
    try {
      var opts = JSON.parse(el.getAttribute('data-options'));
      var fv = opts && opts.flashvars;
      var meta = fv && fv.metadata ? JSON.parse(fv.metadata) : null;
      if (meta) {
        if (meta.hlsManifestUrl) return meta.hlsManifestUrl;
        if (meta.videos && meta.videos.length) return meta.videos[meta.videos.length - 1].url;
      }
    } catch (e) {}
    return null;
  }
  // doodstream family: GET the /pass_md5/ endpoint, then append a random
  // tail + the page token. The result is a direct progressive stream.
  async function tryDood() {
    try {
      // Early injection can run before the root element exists.
      var html = (document.documentElement && document.documentElement.outerHTML) || '';
      var m = html.match(/['"]([^'"]*\\/pass_md5\\/[^'"]+)['"]/);
      if (!m) return null;
      var passUrl = m[1].indexOf('http') === 0 ? m[1] : location.origin + m[1];
      var tk = html.match(/token=([a-zA-Z0-9]+)/);
      var resp = await fetch(passUrl, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
      var base = (await resp.text()).trim();
      if (!base || base.indexOf('http') !== 0) return null;
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      var rand = '';
      for (var i = 0; i < 10; i++) rand += chars.charAt(Math.floor(Math.random() * chars.length));
      return base + rand + '?token=' + (tk ? tk[1] : '') + '&expiry=' + Date.now();
    } catch (e) { return null; }
  }

  // ── Provider routing ──
  function extractFromHtml(html) {
    return tryVoe(html) || extractPackedJS(html) || extractJWPlayer(html) || extractSourceTag(html) || extractGeneric(html);
  }
  async function tryDailymotion() {
    try {
      var m = location.href.match(/(?:dailymotion\\.com\\/(?:embed\\/)?video\\/|dai\\.ly\\/)([a-zA-Z0-9]+)/);
      // www.dailymotion.com/embed/video/<id> now 301s to
      // geo.dailymotion.com/player.html?video=<id> — the path regex above
      // never matches that shape, so also accept a ?video= query param.
      if (!m && /dailymotion/i.test(location.host)) {
        m = location.href.match(/[?&]video=([a-zA-Z0-9]+)/);
      }
      if (!m) return null;
      var resp = await fetch('https://www.dailymotion.com/player/metadata/video/' + m[1], { credentials: 'omit' });
      var data = await resp.json();
      if (!data || !data.qualities) return null;
      var order = ['1080','720','480','380','240'];
      for (var i = 0; i < order.length; i++) {
        var arr = data.qualities[order[i]];
        if (arr && arr.length) {
          var mp4 = arr.find(function (v) { return v.type === 'video/mp4'; });
          if (mp4 && mp4.url) return mp4.url;
        }
      }
      if (data.qualities.auto && data.qualities.auto.length) {
        var hls = data.qualities.auto.find(function (q) { return q.type === 'application/x-mpegURL'; });
        if (hls && hls.url) return hls.url;
        if (data.qualities.auto[0].url) return data.qualities.auto[0].url;
      }
      var s = JSON.stringify(data);
      var m2 = s.match(/https?:\\/\\/[^"'\\\\]+\\.m3u8[^"'\\\\]*/);
      return m2 ? m2[0] : null;
    } catch (e) { return null; }
  }
  // Some "videa" servers are intermediary pages (vidvaita/vidit) that nest
  // the real videa.hu player in an iframe. Android WebView can't inject JS
  // into cross-origin subframes, so this page alone never yields a URL.
  function findPlayerIframe() {
    var fr = document.querySelectorAll('iframe');
    for (var i = 0; i < fr.length; i++) {
      var src = (fr[i].src || fr[i].getAttribute('data-src') || '').trim();
      if (src.indexOf('//') === 0) src = 'https:' + src;
      if (src.indexOf('http') !== 0) continue;
      if (src === location.href) continue;
      if (/videa\\.|videakid|mp4upload|streamwish|hlswish|wishembed|wishfast|hgcloud|jwembed|voe\\.|dood|ds2play|ds2video|vidply|all3do|doply|dsvplay|uqload|ok\\.ru|rubyvidhub|streamruby|share4max|megamax|dailymotion|dai\\.ly/i.test(src)) return src;
    }
    return null;
  }
  function triggerPlay(safeOnly) {
    // flowplayer (videa.hu) exposes a global API — far more reliable than
    // clicking its overlay, which sometimes sits under an ad layer.
    try {
      if (typeof flowplayer === 'function') {
        var fp = flowplayer();
        if (fp && fp.play) fp.play();
      }
    } catch (e) {}
    try {
      var sels = ['.jw-icon-display', '.vjs-big-play-button', '.fp-ui', '.fp-play', '.plyr__control--overlaid', '[class*="play"][class*="btn"]', 'button[aria-label*="lay" i]'];
      // The catch-all selectors can hit ad overlays / popunder triggers on
      // shell pages — only use them when the host is a known player.
      if (!safeOnly) { sels.push('.play'); sels.push('button'); }
      for (var i = 0; i < sels.length; i++) {
        var el = document.querySelector(sels[i]);
        if (el) { try { el.click(); return; } catch (e) {} }
      }
    } catch (e) {}
    try {
      document.querySelectorAll('video').forEach(function (v) {
        try { v.muted = true; v.play().catch(function(){}); } catch (e) {}
      });
    } catch (e) {}
  }

  // ── Main loop ──
  var sent = false;
  function done(url) {
    if (sent) return;
    sent = true;
    send('result', { data: { url: url } });
  }
  function fail(reason) {
    if (sent) return;
    sent = true;
    if (isTop) send('error', { message: reason });
  }
  // For providers whose CDN ties URLs to per-session tokens (mp4upload,
  // streamwish, voe, …), the LIVE URL the player actually fetches is
  // far more reliable than the packed-JS one — by the time the native
  // player makes its request, the packed URL may have expired tokens or
  // missing cookies. So we wait for the fetch/XHR hook to fire before
  // falling back to HTML extractors.
  var isTokenizedHost = /mp4upload|streamwish|hgcloud|wishfast|wishembed|jwembed|voe\\.sx|voe\\./i.test(location.host);
  var isDoodHost = /dood|ds2play|ds2video|d0o0d|do0od|d000d|vidply|all3do|doply|dsvplay|d-s\\.io/i.test(location.host);
  var isOkruHost = /ok\\.ru|odnoklassniki/i.test(location.host);
  // Intermediary shells (vidvaita/vidit wrap videa.hu) never serve media
  // themselves — the real player sits in a nested cross-origin iframe that
  // Android can't inject into. Their HTML often contains decoy mp4 strings
  // too, so on these hosts we skip extraction entirely and hop ASAP.
  var isIntermediaryHost = /vidvaita|vidit|videakid|yonaplay/i.test(location.host) && !/videa\\./i.test(location.host);

  (async function run() {
    var start = Date.now();

    // 0) Intermediary shells: hop into the nested player iframe the moment
    //    it exists (waiting the generic 2.5s here used to eat most of the
    //    extraction budget, and a junk HTML match could pre-empt the hop).
    if (isTop && isIntermediaryHost) {
      for (var w = 0; w < 24; w++) {
        var inner0 = findPlayerIframe();
        // __sjAllowNav: the hidden WebView's anti-hijack guard blocks
        // cross-origin location changes — flag this intentional hop first.
        if (inner0) { sent = true; window.__sjAllowNav = true; location.replace(inner0); return; }
        // Some shells only create the iframe after a first interaction.
        if (w === 6) triggerPlay(true);
        await new Promise(function (r) { setTimeout(r, 250); });
      }
    }

    // 1) Provider metadata fast paths
    var dm = await tryDailymotion();
    if (dm) return done(dm);
    if (isOkruHost) {
      var ok = tryOkru();
      if (ok) return done(ok);
    }
    if (isDoodHost) {
      var dd = await tryDood();
      if (dd) return done(dd);
    }

    // 2) Kick the player so it issues its real media fetches.
    triggerPlay(isIntermediaryHost);
    await new Promise(function (r) { setTimeout(r, 350); });
    triggerPlay(isIntermediaryHost);

    // 3) Unified fast poll. The hook (the URL the player actually fetches)
    //    is the most reliable for tokenized CDNs, but waiting only on it is
    //    slow — so we run the HTML extractors on every tick too and use
    //    whichever lands first. Non-tokenized hosts commit to the HTML URL
    //    instantly; tokenized hosts give the live hook a short (~3.5s) head
    //    start before falling back to the HTML-extracted URL.
    var htmlUrl = null;
    var lastTrigger = Date.now();
    var lastHtmlScan = 0;
    var doodRetried = false;
    while (Date.now() - start < 28000) {
      var h = pickHooked();
      if (h) return done(h);

      if (isOkruHost) {
        var ok2 = tryOkru();
        if (ok2) return done(ok2);
      }
      if (isDoodHost && !doodRetried && Date.now() - start > 3000) {
        doodRetried = true;
        var dd2 = await tryDood();
        if (dd2) return done(dd2);
      }

      // Full-DOM extraction is expensive (serializes the page + ~10 regexes).
      // Run it on the first tick, then at most ~1/s — the 250ms cadence was
      // competing with the player's own JS on the same renderer thread.
      if (!htmlUrl && !isIntermediaryHost && Date.now() - lastHtmlScan > 900) {
        lastHtmlScan = Date.now();
        // documentElement can be null when the script was early-injected into
        // a document whose first bytes haven't produced a root element yet.
        var found = extractFromHtml((document.documentElement && document.documentElement.outerHTML) || '');
        if (found && !isDecoy(found)) {
          if (!isTokenizedHost) return done(found);
          htmlUrl = found;
        }
      }
      if (htmlUrl && Date.now() - start > 3500) return done(htmlUrl);

      // Nested-player hop (Android can't reach subframes with injected JS):
      // if this page produced nothing but embeds a known player iframe,
      // navigate the whole WebView to it — RN re-injects both scripts on the
      // new page and extraction restarts there with the time that's left.
      if (isTop && !htmlUrl && Date.now() - start > 2500) {
        var inner = findPlayerIframe();
        if (inner) { sent = true; window.__sjAllowNav = true; location.replace(inner); return; }
      }

      if (Date.now() - lastTrigger > 1600) { triggerPlay(isIntermediaryHost); lastTrigger = Date.now(); }
      await new Promise(function (r) { setTimeout(r, 250); });
    }

    if (htmlUrl) return done(htmlUrl);
    var hLast = pickHooked();
    if (hLast) return done(hLast);
    fail('no-video-url');
  })();
  return true;
})();
true;
`;
