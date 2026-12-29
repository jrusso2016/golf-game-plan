/* Radar, lightning, storm warnings and the chance of thunderstorms, centered on one place.
   The same file is used by Picked My Stand, Picked My Spot and Golf Game Plan.
   Radar: National Weather Service. Lightning: NOAA nowCOAST, a 5-mile grid of strikes that is updated about every 15 minutes.
   Warnings: api.weather.gov. Chance of thunderstorms: the National Blend of Models, through Open-Meteo.
   Nothing here is saved, because an old radar picture is worse than none. */
(function (root) {
  "use strict";

  var RADAR = { url: "https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows", layer: "conus_bref_qcd" };
  var LIGHTNING = { url: "https://nowcoast.noaa.gov/geoserver/observations/lightning_detection/ows", layer: "ldn_lightning_strike_density" };
  var BASE = "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/";
  var MIN = 60000, HOUR = 60 * MIN;
  var REFRESH = 5 * MIN;      // while the card is on screen
  var RADAR_OLD = 20 * MIN;   // older than this is not shown
  var LIGHTNING_OLD = 45 * MIN;
  var NEAR_MILES = 100;       // how far out the "nearest lightning" line looks
  var EARTH = 20037508.342789244;
  var RAD = Math.PI / 180;

  // Shades go from light to dark, all blue, so they read the same for colorblind eyes. dBZ is the radar's own scale.
  var LEVELS = [
    { from: 10, name: "Very light", rgb: [190, 219, 243] },
    { from: 20, name: "Light", rgb: [122, 178, 227] },
    { from: 30, name: "Moderate", rgb: [52, 123, 194] },
    { from: 40, name: "Heavy", rgb: [18, 74, 150] },
    { from: 50, name: "Very heavy", rgb: [9, 24, 56] }
  ];
  // The Weather Service's picture colors: [dBZ, red, green, blue], with even steps of half a dBZ between the rows.
  // Matched against the raw radar numbers (NOAA MRMS MergedBaseReflectivityQC) on December 29, 2026.
  var COLORS = [[-14.5, 181, 181, 136], [-10, 210, 212, 180], [-5, 176, 182, 180], [0, 148, 155, 181], [5, 99, 118, 168], [10, 67, 94, 159], [15, 94, 173, 207],
    [20, 82, 214, 162], [25, 14, 214, 20], [30, 11, 136, 15], [35, 9, 94, 9], [40, 255, 226, 0], [45, 255, 177, 0], [50, 255, 0, 0]];
  var PALETTE = [];
  COLORS.forEach(function (to, i) {
    var from = COLORS[i - 1] || to;
    for (var d = i ? from[0] + 0.5 : to[0]; d <= to[0]; d += 0.5) {
      var part = i ? (d - from[0]) / (to[0] - from[0]) : 1;
      PALETTE.push([d, from[1] + (to[1] - from[1]) * part, from[2] + (to[2] - from[2]) * part, from[3] + (to[3] - from[3]) * part]);
    }
  });

  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; }); }

  /* ---- Map math (Web Mercator) ---- */
  function toMeters(lat, lon) {
    return { x: lon / 180 * EARTH, y: Math.log(Math.tan((90 + lat) * RAD / 2)) / Math.PI * EARTH };
  }
  function toLatLon(x, y) {
    return { lat: 2 * Math.atan(Math.exp(y / EARTH * Math.PI)) / RAD - 90, lon: x / EARTH * 180 };
  }
  function miles(a, b) {
    var h = Math.pow(Math.sin((b.lat - a.lat) * RAD / 2), 2) + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.pow(Math.sin((b.lon - a.lon) * RAD / 2), 2);
    return 7917.5 * Math.asin(Math.sqrt(h));
  }
  function direction(a, b) {
    var x = (b.lon - a.lon) * Math.cos((a.lat + b.lat) / 2 * RAD), y = b.lat - a.lat;
    return ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(Math.atan2(x, y) / RAD / 45 + 8) % 8];
  }
  function boxAround(place, halfWidth, halfHeight) {
    var c = toMeters(place.lat, place.lon);
    return [c.x - halfWidth, c.y - halfHeight, c.x + halfWidth, c.y + halfHeight];
  }

  /* ---- Reading the pictures ---- */
  function levelOf(dbz) {
    var level = -1;
    LEVELS.forEach(function (l, i) { if (dbz >= l.from) level = i; });
    return level;
  }
  var known = {};
  // The rain level of one picture pixel, or -1 for none.
  function pixelLevel(r, g, b, a) {
    if (a < 40) return -1;
    var key = r << 16 | g << 8 | b;
    if (known[key] == null) {
      var best = null, bestGap = Infinity;
      PALETTE.forEach(function (p) {
        var gap = Math.pow(p[1] - r, 2) + Math.pow(p[2] - g, 2) + Math.pow(p[3] - b, 2);
        if (gap < bestGap) { bestGap = gap; best = p[0]; }
      });
      // The table ends at 50 dBZ. A color that is not in it is stronger than that.
      known[key] = bestGap > 60 ? LEVELS.length - 1 : levelOf(best);
    }
    return known[key];
  }
  // Nearest pixel with lightning in a square picture that has the place at its center. Null when there is none.
  function nearestStrike(data, size, box, place) {
    var best = null;
    for (var i = 0; i < size * size; i++) {
      if (data[i * 4 + 3] < 40) continue;
      var at = toLatLon(box[0] + (i % size + 0.5) / size * (box[2] - box[0]), box[3] - (Math.floor(i / size) + 0.5) / size * (box[3] - box[1]));
      var far = miles(place, at);
      if (far <= NEAR_MILES && (!best || far < best.miles)) best = { miles: far, to: direction(place, at) };
    }
    return best;
  }
  // Picture times from a map server's GetCapabilities answer, oldest first.
  function timesFrom(xml, layer) {
    var from = xml.indexOf("<Name>" + layer + "</Name>");
    if (from < 0) return [];
    var m = /<(?:Dimension|Extent)[^>]*name="time"[^>]*>([^<]*)</.exec(xml.slice(from));
    return (m ? m[1].split(",") : []).map(function (t) { return Date.parse(t.trim().split("/")[0]); })
      .filter(function (t) { return t > 0; }).sort(function (a, b) { return a - b; });
  }
  // About one picture every ten minutes over the last hour, ending with the newest.
  function pickFrames(times) {
    var last = times[times.length - 1], out = [];
    for (var back = 60; back >= 0; back -= 10) {
      var want = last - back * MIN;
      var near = times.reduce(function (a, b) { return Math.abs(b - want) < Math.abs(a - want) ? b : a; });
      if (Math.abs(near - want) <= 6 * MIN && out.indexOf(near) < 0) out.push(near);
    }
    return out;
  }

  /* ---- Chance of thunderstorms ---- */
  function thunderHours(json) {
    var h = json && json.hourly;
    if (!h || !h.thunderstorm_probability) return [];
    return h.time.map(function (t, i) { return { t: t * 1000, pct: h.thunderstorm_probability[i] }; }).filter(function (x) { return x.pct != null; });
  }
  // The highest hourly chance between two times. Null when the forecast does not cover all of it.
  function chance(hours, start, end) {
    var span = hours.filter(function (h) { return h.t + HOUR > start && h.t < end; });
    if (!span.length || span[0].t > start || span[span.length - 1].t + HOUR < end) return null;
    return span.reduce(function (a, b) { return b.pct > a.pct ? b : a; });
  }
  function percent(n) { return n < 1 ? "Less than 1%" : Math.round(n) + "%"; }

  /* ---- Fetching ---- */
  function get(url, type) {
    if (root.navigator && root.navigator.onLine === false) return Promise.reject(new Error("offline"));
    var stop = new AbortController();
    var timer = setTimeout(function () { stop.abort(); }, 15000);
    return fetch(url, { signal: stop.signal }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r[type]();
    }).finally(function () { clearTimeout(timer); });
  }
  function capabilities(source) {
    return get(source.url + "?service=WMS&version=1.3.0&request=GetCapabilities", "text").then(function (xml) {
      var times = timesFrom(xml, source.layer);
      if (!times.length) throw new Error("no times");
      return times;
    });
  }
  // Pixels of one map picture.
  function picture(source, time, box, width, height) {
    var url = source.url + "?service=WMS&version=1.3.0&request=GetMap&layers=" + source.layer + "&styles=&format=image/png&transparent=true&crs=EPSG:3857&bbox=" +
      box.map(function (v) { return v.toFixed(0); }).join(",") + "&width=" + width + "&height=" + height + "&time=" + new Date(time).toISOString();
    return get(url, "blob").then(function (blob) {
      if (!/^image\//.test(blob.type)) throw new Error("not a picture");
      var link = URL.createObjectURL(blob);
      return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error("bad picture")); };
        img.src = link;
      }).finally(function () { URL.revokeObjectURL(link); });
    }).then(function (img) {
      var c = document.createElement("canvas");
      c.width = width; c.height = height;
      var ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height).data;
    });
  }

  /* ---- The card ---- */
  // options: host (element), heading ("h2" or "h3"), button (class for buttons), timeZone(), place() -> { lat, lon, label } or null,
  // when() -> { start, end, label } or null, noPlace (text), onSummary(text)
  function create(options) {
    var host = options.host;
    var place = null, placeKey = "", run = 0;
    var zoom = 8, visible = false, loading = false, loadedAt = 0;
    var hours = null, thunderNote = "Getting the forecast.", alerts = null, alertNote = "Checking for weather alerts.", forecastAt = 0;
    var radar = null;     // { times, frames: { time: levels }, at, note }
    var strikes = null;   // { at, map: pixels, nearest, note }
    var shown = 0, playing = null, size = { w: 0, h: 0 };

    host.innerHTML = "<" + options.heading + ">Radar and lightning</" + options.heading + '><p class="wr-place"></p><div class="wr-alerts" aria-live="polite"></div>' +
      '<dl class="wr-facts"></dl><div class="wr-hours"></div>' +
      '<div class="wr-map"><div class="wr-tiles"></div><canvas role="img"></canvas><i class="wr-pin" aria-hidden="true"></i><p class="wr-msg" role="status"></p>' +
      '<div class="wr-zoom"><button type="button" data-wr="in" aria-label="Zoom in">+</button><button type="button" data-wr="out" aria-label="Zoom out">−</button></div></div>' +
      '<p class="wr-time"></p><div class="wr-row"><button type="button" class="' + options.button + '" data-wr="play">Play last hour</button><button type="button" class="' + options.button + '" data-wr="refresh">Refresh</button></div>' +
      '<ul class="wr-legend">' + LEVELS.map(function (l) { return '<li><i style="background:rgb(' + l.rgb + ')"></i>' + l.name + "</li>"; }).join("") +
      '<li><svg viewBox="-8 -10 16 20" aria-hidden="true"><path d="' + BOLT + '"/></svg>Lightning</li></ul>' +
      '<p class="wr-safe"><b>No lightning on this map does not mean you are safe.</b> The map runs behind and can miss strikes. If you hear thunder, get inside a building or a hard-topped vehicle, and wait 30 minutes after the last thunder.</p>' +
      '<p class="wr-credit">Shades show rain or snow. Radar, lightning and alerts: National Weather Service and NOAA. Chance of thunderstorms: National Blend of Models from <a href="https://open-meteo.com/" rel="noopener">Open-Meteo</a>. Map: USGS.</p>';
    var part = function (name) { return host.querySelector(".wr-" + name); };
    var canvas = host.querySelector("canvas");
    var playButton = host.querySelector('[data-wr="play"]');

    function clock(t) { return new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: options.timeZone() }); }
    function hourName(t) { return new Date(t).toLocaleTimeString("en-US", { hour: "numeric", timeZone: options.timeZone() }); }
    function ago(t) {
      var m = Math.max(0, Math.round((Date.now() - t) / MIN));
      return m < 1 ? "just now" : m + (m === 1 ? " minute ago" : " minutes ago");
    }
    function radarOk() { return radar && radar.at && Date.now() - radar.at <= RADAR_OLD; }
    function strikesOk() { return strikes && strikes.at && Date.now() - strikes.at <= LIGHTNING_OLD; }

    /* Words */
    function drawText() {
      part("place").textContent = place ? "Centered on " + place.label.replace(/^(My|Your) location/, "your location") + "." : options.noPlace;
      host.classList.toggle("wr-empty", !place);
      if (!place) { if (options.onSummary) options.onSummary(""); return; }

      part("alerts").innerHTML = alerts && alerts.length
        ? '<div class="wr-alert"><b>Weather alerts for this spot</b><ul>' + alerts.map(function (a) { return "<li>" + esc(a.event) + (a.until ? ", until " + esc(a.until) : "") + "</li>"; }).join("") +
          '</ul><a href="https://forecast.weather.gov/MapClick.php?lat=' + place.lat.toFixed(3) + "&lon=" + place.lon.toFixed(3) + '" target="_blank" rel="noopener">Read them at weather.gov</a></div>'
        : "<p>" + (alerts ? "No weather alerts for this spot right now." : alertNote) + "</p>";

      var now = Date.now();
      var facts = [];
      var plan = options.when && options.when();
      var say = function (c) { return c ? percent(c.pct) + (c.pct >= 1 ? ", highest around " + hourName(c.t) : "") : hours ? "No forecast for this time" : thunderNote; };
      var soon = hours && chance(hours, now, now + 12 * HOUR);
      if (plan) {
        // A forecast can't cover time that has gone by.
        facts.push(["Chance of thunderstorms, " + plan.label, plan.end <= now ? "This time has passed" : say(hours && chance(hours, Math.max(now, plan.start), plan.end))]);
      }
      facts.push(["Chance of thunderstorms, next 12 hours", say(soon)]);
      if (radarOk()) {
        var here = radar.here;
        facts.push(["Rain or snow at this spot", here < 0 ? "None on radar" : LEVELS[here].name]);
      }
      if (strikesOk()) {
        var n = strikes.nearest;
        facts.push(["Nearest lightning", !n ? "None detected within " + NEAR_MILES + " miles" : n.miles < 8 ? "At or very close to this spot" : "About " + Math.round(n.miles / 5) * 5 + " miles " + n.to]);
      } else if (strikes) facts.push(["Nearest lightning", "Not available right now"]);
      part("facts").innerHTML = facts.map(function (f) { return "<div><dt>" + esc(f[0]) + "</dt><dd>" + esc(f[1]) + "</dd></div>"; }).join("");

      var cells = [];
      for (var i = 0; hours && i < 6; i++) {
        var start = Math.floor(now / HOUR) * HOUR + i * 2 * HOUR;
        var c = chance(hours, start, start + 2 * HOUR);
        if (c) cells.push("<li><b>" + (c.pct < 1 ? "&lt;1" : Math.round(c.pct)) + "%</b>" + (i ? hourName(start) : "Now") + "</li>");
      }
      part("hours").innerHTML = cells.length ? '<ol aria-label="Highest chance of thunderstorms in each two hours">' + cells.join("") + "</ol>" : "";

      var line = [];
      if (radarOk()) line.push("Radar from " + clock(playing ? shown : radar.at) + (playing ? "" : ", " + ago(radar.at)) + ".");
      if (strikesOk()) line.push("Lightning map from " + clock(strikes.at) + ", " + ago(strikes.at) + ".");
      else if (strikes) line.push("The lightning map could not load. Do not take that as no lightning.");
      part("time").textContent = line.join(" ");

      if (options.onSummary) {
        // Storms first, then any other warning, then the chance.
        var storm = (alerts || []).filter(function (a) { return /thunderstorm|tornado/i.test(a.event); })[0] || (alerts || []).filter(function (a) { return /warning/i.test(a.event); })[0];
        options.onSummary(storm ? storm.event : soon ? percent(soon.pct) + " chance of thunderstorms in the next 12 hours" : "");
      }
    }

    /* Map */
    function measure() {
      size.w = Math.round(part("map").clientWidth);
      size.h = Math.round(part("map").clientHeight);
      canvas.width = size.w; canvas.height = size.h;
    }
    function mapBox() {
      var perPixel = 2 * EARTH / (256 * Math.pow(2, zoom));
      return boxAround(place, size.w / 2 * perPixel, size.h / 2 * perPixel);
    }
    function drawTiles() {
      var n = Math.pow(2, zoom), c = toMeters(place.lat, place.lon);
      var left = (c.x + EARTH) / (2 * EARTH) * n * 256 - size.w / 2, top = (EARTH - c.y) / (2 * EARTH) * n * 256 - size.h / 2;
      var html = "";
      for (var y = Math.floor(top / 256); y * 256 < top + size.h; y++) {
        for (var x = Math.floor(left / 256); x * 256 < left + size.w; x++) {
          html += '<img alt="" width="256" height="256" src="' + BASE + zoom + "/" + y + "/" + x + '" style="left:' + Math.round(x * 256 - left) + "px;top:" + Math.round(y * 256 - top) + 'px">';
        }
      }
      part("tiles").innerHTML = html;
    }
    function drawMap() {
      var ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, size.w, size.h);
      var ok = radarOk();
      var frame = ok && radar.frames[playing ? shown : radar.at];
      if (frame) {
        var out = ctx.createImageData(size.w, size.h);
        for (var i = 0; i < frame.length; i++) {
          if (frame[i] < 0) continue;
          var rgb = LEVELS[frame[i]].rgb;
          out.data[i * 4] = rgb[0]; out.data[i * 4 + 1] = rgb[1]; out.data[i * 4 + 2] = rgb[2]; out.data[i * 4 + 3] = 205;
        }
        ctx.putImageData(out, 0, 0);
      }
      // Lightning has no history here, so it is left off while the last hour plays.
      if (strikesOk() && strikes.map && !playing) drawBolts(ctx, strikes.map);
      part("msg").textContent = loading && !ok ? "Getting the radar." : !ok ? (radar && radar.note) || "" : "";
      part("msg").hidden = !part("msg").textContent;
      canvas.setAttribute("aria-label", "Radar map. The lines above say what it shows at this spot.");
      playButton.disabled = !ok;
      playButton.textContent = playing ? "Stop" : "Play last hour";
    }
    function drawBolts(ctx, data) {
      var step = 16, path = new Path2D(BOLT);
      ctx.fillStyle = "#fff"; ctx.strokeStyle = "#0B1A33"; ctx.lineWidth = 1.6; ctx.lineJoin = "round";
      for (var y = 0; y < size.h; y += step) {
        for (var x = 0; x < size.w; x += step) {
          var hit = false;
          for (var j = y; j < Math.min(size.h, y + step) && !hit; j += 2) for (var i = x; i < Math.min(size.w, x + step) && !hit; i += 2) hit = data[(j * size.w + i) * 4 + 3] >= 40;
          if (!hit) continue;
          ctx.save();
          ctx.translate(x + step / 2, y + step / 2);
          ctx.fill(path); ctx.stroke(path);
          ctx.restore();
        }
      }
    }
    function draw() { drawText(); if (place && size.w) drawMap(); }

    /* Loading */
    function loadForecast() {
      if (Date.now() - forecastAt < REFRESH) return;
      forecastAt = Date.now();
      var mine = placeKey, at = "latitude=" + place.lat.toFixed(2) + "&longitude=" + place.lon.toFixed(2);
      get("https://api.open-meteo.com/v1/forecast?" + at + "&hourly=thunderstorm_probability&models=ncep_nbm_conus&timeformat=unixtime&forecast_days=9", "json").then(function (json) {
        if (mine !== placeKey) return;
        hours = thunderHours(json);
        if (!hours.length) { hours = null; thunderNote = "Not available for this place"; }
      }).catch(function () { if (mine === placeKey) { hours = null; thunderNote = "Could not load"; forecastAt = Date.now() - REFRESH + MIN; } }).then(function () { if (mine === placeKey) draw(); });
      get("https://api.weather.gov/alerts/active?point=" + place.lat.toFixed(3) + "," + place.lon.toFixed(3), "json").then(function (json) {
        if (mine !== placeKey) return;
        var seen = {};
        alerts = (json.features || []).map(function (f) { return f.properties; }).filter(function (p) {
          return p.status === "Actual" && p.messageType !== "Cancel" && !seen[p.event] && (seen[p.event] = true);
        }).map(function (p) {
          var end = Date.parse(p.ends || p.expires);
          return { event: p.event, until: end ? new Date(end).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: options.timeZone() }) : "" };
        });
      }).catch(function () { if (mine === placeKey) { alerts = null; alertNote = "Could not check for weather alerts."; forecastAt = Date.now() - REFRESH + MIN; } }).then(function () { if (mine === placeKey) draw(); });
    }
    function levels(data) {
      var out = new Int8Array(data.length / 4);
      for (var i = 0; i < out.length; i++) out[i] = pixelLevel(data[i * 4], data[i * 4 + 1], data[i * 4 + 2], data[i * 4 + 3]);
      return out;
    }
    function atCenter(frame) {
      var most = -1, cx = Math.floor(size.w / 2), cy = Math.floor(size.h / 2);
      for (var y = cy - 1; y <= cy + 1; y++) for (var x = cx - 1; x <= cx + 1; x++) most = Math.max(most, frame[y * size.w + x]);
      return most;
    }
    function loadMap() {
      if (!place || !visible) return;
      stopPlaying();
      measure();
      if (!size.w) return;
      drawTiles();
      var mine = ++run, box = mapBox(), w = size.w, h = size.h;
      loading = true;
      loadedAt = Date.now();
      draw();
      var radarJob = capabilities(RADAR).then(function (times) {
        var last = times[times.length - 1];
        return picture(RADAR, last, box, w, h).then(function (data) {
          if (mine !== run) return;
          var frame = levels(data), frames = {};
          frames[last] = frame;
          radar = { times: times, frames: frames, at: last, box: box, here: atCenter(frame), note: "The newest radar picture is too old to show." };
        });
      }).catch(function () {
        if (mine === run) radar = { note: root.navigator.onLine === false ? "No signal, so there is no radar. Watch the sky." : "The radar could not load. Try Refresh in a minute." };
      });
      var strikeJob = capabilities(LIGHTNING).then(function (times) {
        var last = times[times.length - 1], reach = NEAR_MILES * 1609.344 / Math.cos(place.lat * RAD) * 1.03, wide = boxAround(place, reach, reach);
        return Promise.all([picture(LIGHTNING, last, wide, 256, 256), picture(LIGHTNING, last, box, w, h)]).then(function (got) {
          if (mine === run) strikes = { at: last, nearest: nearestStrike(got[0], 256, wide, place), map: got[1] };
        });
      }).catch(function () { if (mine === run) strikes = {}; });
      [radarJob, strikeJob].forEach(function (job) { job.then(function () { if (mine === run) draw(); }); });
      Promise.all([radarJob, strikeJob]).then(function () { if (mine === run) { loading = false; draw(); } });
      loadForecast();
    }

    function stopPlaying() { if (playing) { clearInterval(playing); playing = null; } }
    function play() {
      if (playing) { stopPlaying(); draw(); return; }
      if (!radarOk()) return;
      var mine = run, mineRadar = radar, list = pickFrames(radar.times);
      playButton.disabled = true;
      playButton.textContent = "Loading";
      Promise.all(list.map(function (t) {
        return mineRadar.frames[t] || picture(RADAR, t, mineRadar.box, size.w, size.h).then(function (d) { mineRadar.frames[t] = levels(d); }).catch(function () {});
      })).then(function () {
        if (mine !== run) return;
        list = list.filter(function (t) { return mineRadar.frames[t]; });
        if (list.length < 2) { draw(); part("time").textContent = "The last hour could not load. Try again in a minute."; return; }
        var i = 0;
        shown = list[0];
        playing = setInterval(function () {
          i++;
          if (i >= list.length + 2) i = 0; // hold the newest picture for a moment
          shown = list[Math.min(i, list.length - 1)];
          draw();
        }, 600);
        draw();
      });
    }

    host.addEventListener("click", function (e) {
      var b = e.target.closest("[data-wr]");
      if (!b) return;
      var act = b.dataset.wr;
      if (act === "play") return play();
      if (act === "refresh") { forecastAt = 0; return loadMap(); }
      var next = Math.max(6, Math.min(11, zoom + (act === "in" ? 1 : -1)));
      if (next !== zoom) { zoom = next; radar = null; strikes = null; loadMap(); }
    });

    // The map waits until it is on screen, to save data. The forecast and alerts load at once.
    if (root.IntersectionObserver) {
      new IntersectionObserver(function (entries) {
        visible = entries[entries.length - 1].isIntersecting;
        if (visible && place && Date.now() - loadedAt > REFRESH) loadMap();
        if (!visible && playing) { stopPlaying(); draw(); }
      }, { rootMargin: "150px" }).observe(host);
    } else visible = true;
    setInterval(function () {
      if (document.hidden || !place) return;
      loadForecast(); // only when the last one is 5 minutes old, or failed a minute ago
      if (visible && !playing && Date.now() - loadedAt > REFRESH) loadMap();
      else if (!playing) draw(); // keeps "minutes ago" right, and drops pictures that got too old
    }, 30000);
    root.addEventListener("resize", function () {
      if (place && visible && size.w && Math.round(part("map").clientWidth) !== size.w) loadMap();
    });
    root.addEventListener("online", function () { forecastAt = 0; if (place) { if (visible) loadMap(); else loadForecast(); } });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden || !place) return;
      loadForecast();
      if (visible && Date.now() - loadedAt > REFRESH) loadMap();
      else draw();
    });

    // Call after anything that may have changed the place or the planned time.
    function update() {
      var next = options.place();
      var key = next ? next.lat.toFixed(3) + "," + next.lon.toFixed(3) : "";
      place = next;
      if (key !== placeKey) {
        placeKey = key;
        run++;
        stopPlaying();
        hours = alerts = radar = strikes = null;
        thunderNote = "Getting the forecast.";
        alertNote = "Checking for weather alerts.";
        forecastAt = loadedAt = 0;
        if (place) { if (visible) loadMap(); else loadForecast(); }
      }
      draw();
    }
    return { update: update };
  }

  var BOLT = "M2-9-6 2h5l-2 7 8-11H0Z";
  root.WeatherRadar = {
    create: create, LEVELS: LEVELS, toMeters: toMeters, toLatLon: toLatLon, miles: miles, direction: direction, boxAround: boxAround,
    pixelLevel: pixelLevel, nearestStrike: nearestStrike, timesFrom: timesFrom, pickFrames: pickFrames, thunderHours: thunderHours, chance: chance
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
