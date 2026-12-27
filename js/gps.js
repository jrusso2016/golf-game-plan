/* Golf Game Plan — live GPS yards to the front, middle and back of the green, and marking greens.
 * Your position never leaves the phone. Only a spot you mark on a green is saved for other golfers.
 * Marks are kept on the phone too, so the yards work with no signal.
 */
(function () {
  "use strict";
  var Cloud = window.GolfCloud, App = window.GolfApp, OSM = window.GolfOSM;
  var esc = Cloud.esc;
  var KEY = "golfGamePlan.v1.greens", YARDS_PER_METER = 1.0936133;
  var SPOTS = OSM.GREEN_SPOTS;
  var NAMES = { front: "Front", middle: "Middle", back: "Back" };
  var MAX_SHOWN_ERROR = 50;     // yards. Rougher than this and the numbers would mislead.
  var MAX_AGE = 90000;          // ms. An older reading may be from another part of the hole.
  var FAR = 1000;               // yards
  var HOLD_MS = 6000, GIVE_UP_MS = 15000, REFRESH_MS = 120000;

  var host = document.getElementById("gpsCard");
  if (!host) return;

  var on = false, shown = false, watchId = null, wakeLock = null, ticker = null;
  var fix = null;               // {lat, lon, acc (yards), at}
  var gpsError = "", msg = "", panelOpen = false;
  var marking = null;           // {courseId, hole, spot, samples}
  var fetched = {}, syncing = null, edits = 0;

  /* ---------------- marks: { courseId: { hole: { spot: {lat, lon, acc, pending} } } } ---------------- */
  function loadAll() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } }
  var all = loadAll();
  function saveAll() { try { localStorage.setItem(KEY, JSON.stringify(all)); return true; } catch (e) { return false; } }
  function marksOf(courseId, hole) { return (all[courseId] && all[courseId][hole]) || {}; }
  function setMark(courseId, hole, spot, mark) {
    var course = all[courseId] || (all[courseId] = {});
    var green = course[hole] || (course[hole] = {});
    if (mark) green[spot] = mark; else delete green[spot];
    edits++;
    return saveAll();
  }

  function here() { return { courseId: App.course().id, hole: App.prefs().hole + 1 }; }
  /* Built-in courses and shared scorecards are the same on every phone. A course typed in here is not. */
  function shareable(courseId) { return Cloud.available() && !/^custom-/.test(courseId) && /^[a-z0-9-]{3,80}$/.test(courseId); }

  /* Send marks made without signal or passcode, then get everyone's latest. Never opens the passcode prompt. */
  function sync(courseId) {
    if (!shareable(courseId) || syncing || Date.now() - (fetched[courseId] || 0) < REFRESH_MS) return;
    fetched[courseId] = Date.now();
    syncing = sendPending(courseId).then(function () { return refresh(courseId); })
      .catch(function () { fetched[courseId] = 0; })
      .then(function () {
        syncing = null;
        if (here().courseId !== courseId) sync(here().courseId);
      });
  }

  function pendingOf(courseId) {
    var out = [];
    Object.keys(all[courseId] || {}).forEach(function (hole) {
      SPOTS.forEach(function (spot) { if ((marksOf(courseId, hole)[spot] || {}).pending) out.push({ hole: Number(hole), spot: spot }); });
    });
    return out;
  }

  function sendPending(courseId) {
    if (!Cloud.hasPasscode()) return Promise.resolve();
    return pendingOf(courseId).reduce(function (before, p) {
      return before.then(function () {
        return upload(courseId, p.hole, p.spot, true).catch(function (err) {
          if (err.offline) throw err;
          if (err.rejected && isHere(courseId, p.hole)) { msg = err.message; draw(); }
        });
      });
    }, Promise.resolve());
  }

  /* Send one mark. A mark the site turns down as wrong is taken off this phone too. */
  function upload(courseId, hole, spot, quiet) {
    var mark = marksOf(courseId, hole)[spot];
    if (!mark) return Promise.resolve();
    return Cloud.api("greens/" + encodeURIComponent(courseId) + "/" + hole, {
      method: "PUT", crew: true, quiet: quiet, timeout: 20000,
      json: { spot: spot, lat: mark.lat, lon: mark.lon, accuracyYards: mark.acc }
    }).then(function () {
      if (marksOf(courseId, hole)[spot] === mark) { delete mark.pending; edits++; saveAll(); }
    }, function (err) {
      if (err.status === 400 || err.status === 409) {
        err.rejected = true;
        if (marksOf(courseId, hole)[spot] === mark) setMark(courseId, hole, spot, null);
      }
      throw err;
    });
  }

  function refresh(courseId) {
    var before = edits;
    return Cloud.api("greens/" + encodeURIComponent(courseId), { timeout: 20000 }).then(function (r) {
      if (edits !== before) { fetched[courseId] = 0; return; } // Something was marked meanwhile, so this list is already old.
      var next = {};
      (r.marks || []).forEach(function (m) {
        (next[m.hole] || (next[m.hole] = {}))[m.spot] = { lat: m.lat, lon: m.lon, acc: m.accuracyYards };
      });
      pendingOf(courseId).forEach(function (p) {
        (next[p.hole] || (next[p.hole] = {}))[p.spot] = marksOf(courseId, p.hole)[p.spot];
      });
      all[courseId] = next;
      saveAll();
      if (here().courseId === courseId) draw();
    });
  }

  function isHere(courseId, hole) { var h = here(); return h.courseId === courseId && h.hole === hole; }

  /* ---------------- GPS ---------------- */
  function toFix(pos) {
    return { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: Math.ceil(pos.coords.accuracy * YARDS_PER_METER), at: Date.now() };
  }

  function onFix(pos) {
    fix = toFix(pos);
    gpsError = "";
    if (marking) marking.samples.push(fix);
    tick();
  }

  function onError(err) {
    if (err && err.code === 1) {
      off();
      gpsError = "Location is turned off for this site. Turn it on in your phone's settings, then tap Show my yards again.";
      draw();
    } else {
      gpsError = "Looking for GPS. It works best outside, away from trees and buildings.";
      tick();
    }
  }

  /* GPS and the screen stay on only while the Hole tab is showing. */
  function listen() {
    var want = on && shown && !document.hidden;
    if (want && watchId === null) {
      watchId = navigator.geolocation.watchPosition(onFix, onError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
      ticker = setInterval(tick, 5000);
      keepAwake();
    } else if (!want && watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      clearInterval(ticker);
      watchId = null;
      if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
    }
  }

  function keepAwake() {
    if (!navigator.wakeLock) return;
    navigator.wakeLock.request("screen").then(function (lock) {
      if (watchId === null) lock.release().catch(function () {});
      else wakeLock = lock;
    }).catch(function () {}); // Low Power Mode can refuse. The yards still work.
  }

  function turnOn() {
    if (!navigator.geolocation) { gpsError = "This browser can't share a location."; draw(); return false; }
    on = true; gpsError = "";
    listen();
    draw();
    return true;
  }
  function off() { on = false; fix = null; marking = null; listen(); }

  /* ---------------- marking ---------------- */
  function startMark(spot) {
    if (marking || (!on && !turnOn())) return;
    var h = here();
    var mine = marking = { courseId: h.courseId, hole: h.hole, spot: spot, samples: [] };
    msg = "Hold still. Getting a good reading…";
    draw();
    // Standing still, a phone may not send a new reading by itself, so ask for one.
    navigator.geolocation.getCurrentPosition(function (pos) {
      if (marking === mine) mine.samples.push(toFix(pos));
    }, function () {}, { enableHighAccuracy: true, maximumAge: 0, timeout: GIVE_UP_MS });
    var started = Date.now();
    (function wait() {
      if (marking !== mine) return;
      var age = Date.now() - started;
      if (age < HOLD_MS || (!best(mine.samples) && age < GIVE_UP_MS && !still(mine))) { setTimeout(wait, 500); return; }
      marking = null;
      // A phone that hasn't moved may send nothing new, so its last reading from moments ago still stands.
      if (still(mine)) mine.samples.push(fix);
      finishMark(mine);
    })();
  }

  function still(m) { return !m.samples.length && !!fix && fix.acc <= OSM.MAX_MARK_ACCURACY && Date.now() - fix.at < 30000; }

  /* Average the readings, trusting the sharper ones more. Null if none is sharp enough to save. */
  function best(samples) {
    var good = samples.filter(function (s) { return s.acc <= OSM.MAX_MARK_ACCURACY; });
    if (!good.length) return null;
    var w = 0, lat = 0, lon = 0, acc = Infinity;
    good.forEach(function (s) {
      var k = 1 / Math.pow(Math.max(s.acc, 1), 2);
      w += k; lat += s.lat * k; lon += s.lon * k; acc = Math.min(acc, s.acc);
    });
    return { lat: Number((lat / w).toFixed(6)), lon: Number((lon / w).toFixed(6)), acc: acc };
  }

  function say(m, text) { if (isHere(m.courseId, m.hole)) { msg = text; draw(); } }

  function finishMark(m) {
    var spot = best(m.samples);
    if (!spot) {
      say(m, "The GPS isn't close enough to save a spot yet. Wait a few seconds in the open, then try again.");
      draw();
      return;
    }
    var green = marksOf(m.courseId, m.hole);
    var far = OSM.farFromGreen(spot, SPOTS.filter(function (s) { return s !== m.spot && green[s]; }).map(function (s) { return green[s]; }));
    if (far) { say(m, OSM.farMessage(far, m.hole)); draw(); return; }
    var share = shareable(m.courseId);
    if (share) spot.pending = true;
    var stored = setMark(m.courseId, m.hole, m.spot, spot);
    var name = NAMES[m.spot] + " of hole " + m.hole;
    if (!share) { say(m, stored ? name + " saved on this phone." : name + " marked, but this phone couldn't store it."); draw(); return; }
    say(m, name + " marked. Saving it for everyone…");
    draw();
    upload(m.courseId, m.hole, m.spot, false).then(function () {
      say(m, name + " saved for everyone.");
    }, function (err) {
      say(m, err.rejected ? err.message
        : err.offline ? name + " saved on this phone. It goes out to everyone when you have signal."
        : err.cancelled ? name + " saved on this phone only. Sharing it needs the crew passcode."
        : name + " saved on this phone only. " + err.message);
    });
  }

  function clearMarks() {
    var h = here(), green = marksOf(h.courseId, h.hole);
    var shared = shareable(h.courseId) && SPOTS.some(function (s) { return green[s] && !green[s].pending; });
    var d = Cloud.dialog({
      label: "Clear this green",
      html: '<div class="sm-head"><h2>Clear hole ' + h.hole + '?</h2></div><div class="sm-body"><p>This removes the front, middle and back marks for hole ' + h.hole +
        (shared ? " for every golfer" : " from this phone") + '.</p></div><div class="sm-foot"><div class="btn-row"><button type="button" class="btn btn-primary" data-gps-yes>Clear the marks</button><button type="button" class="btn btn-outline" data-x-close>Keep them</button></div></div>',
      onClose: function (yes) {
        if (!yes) return;
        (shared ? Cloud.api("greens/" + encodeURIComponent(h.courseId) + "/" + h.hole, { method: "DELETE", crew: true, timeout: 20000 }) : Promise.resolve()).then(function () {
          SPOTS.forEach(function (s) { setMark(h.courseId, h.hole, s, null); });
          say(h, "Hole " + h.hole + " cleared.");
        }, function (err) { say(h, err.cancelled ? "" : err.message); });
      }
    });
    d.box.querySelector("[data-gps-yes]").addEventListener("click", function () { d.close(true); });
  }

  /* ---------------- drawing ---------------- */
  function usable() { return !!fix && fix.acc <= MAX_SHOWN_ERROR && Date.now() - fix.at < MAX_AGE; }
  function yardsTo(spot) {
    var h = here(), m = marksOf(h.courseId, h.hole)[spot];
    return on && m && usable() ? Math.round(OSM.yardsBetween(fix.lat, fix.lon, m.lat, m.lon)) : null;
  }

  function statusText() {
    if (gpsError) return gpsError;
    if (!on) return "";
    if (!fix) return "Looking for GPS…";
    var age = Date.now() - fix.at;
    if (age >= MAX_AGE) return "Lost the GPS. Looking for it again…";
    if (fix.acc > 400) return "Your phone is only sharing a rough location. Turn on Precise Location for your browser in the phone's settings.";
    if (fix.acc > MAX_SHOWN_ERROR) return "GPS is still settling, only good to " + fix.acc + " yards. The yards show once it's closer.";
    return "GPS good to about " + fix.acc + " yards" + (age > 20000 ? ", last reading " + Math.round(age / 1000) + " seconds ago" : "") + ".";
  }

  function draw() {
    var h = here(), green = marksOf(h.courseId, h.hole);
    var any = SPOTS.some(function (s) { return green[s]; });
    var waiting = SPOTS.some(function (s) { return green[s] && green[s].pending; });
    host.innerHTML = '<div class="gps-head"><h2>Yards to the green</h2>' +
      (on ? '<button type="button" class="btn btn-ghost btn-sm" data-gps="off">Stop GPS</button>' : "") + "</div>" +
      (any
        ? '<div class="gps-nums">' + SPOTS.map(function (s) {
            return '<div class="gps-num gps-' + s + '"><span>' + NAMES[s] + '</span><strong data-yards="' + s + '">–</strong>' + (green[s] ? "" : '<small class="muted">Not marked</small>') + "</div>";
          }).join("") + "</div>"
        : '<p class="muted small">Nobody has marked this green yet. When you get there, use <strong>Mark this green</strong> below and the yards will show from then on.</p>') +
      (on ? "" : '<button type="button" class="btn btn-primary btn-block" data-gps="on">Show my yards</button>') +
      '<p class="muted small gps-status"></p>' +
      '<button type="button" class="btn btn-secondary btn-block" data-gps="caddie" hidden></button>' +
      '<details class="gps-mark"' + (panelOpen ? " open" : "") + '><summary class="crew-sum">Mark this green</summary>' +
        '<p class="muted small">Stand on the spot on hole ' + h.hole + ", hold still, and tap its button. The front is the edge nearest the fairway. Do any you have time for.</p>" +
        '<div class="gps-btns">' + SPOTS.map(function (s) {
          return '<button type="button" class="btn btn-secondary" data-gps-spot="' + s + '"' + (marking ? " disabled" : "") + ">" + NAMES[s] + "<small>" + (green[s] ? "Mark again" : "Mark") + "</small></button>";
        }).join("") + "</div>" +
        '<p class="msg" role="status">' + esc(msg) + "</p>" +
        (waiting ? '<p class="muted small">Some marks here are only on this phone so far.</p>' + (marking ? "" : '<button type="button" class="btn btn-outline btn-sm" data-gps="send">Share them now</button> ') : "") +
        (any && !marking ? '<button type="button" class="btn btn-ghost btn-sm" data-gps="clear">Clear this green</button>' : "") +
      "</details>";
    host.querySelector("details").addEventListener("toggle", function (e) { panelOpen = e.target.open; });
    tick();
  }

  /* Only the numbers change with each reading, so a button is never replaced under a finger. */
  function tick() {
    var status = host.querySelector(".gps-status");
    if (!status) return;
    var aim = null, close = false;
    SPOTS.forEach(function (s) {
      var y = yardsTo(s), el = host.querySelector('[data-yards="' + s + '"]');
      if (el) el.textContent = y === null ? "–" : y > FAR ? "1000+" : y;
      if (y !== null && y <= FAR) close = true;
      if (y !== null && y >= 1 && y <= 700 && (aim === null || s === "middle")) aim = y;
    });
    var h = here(), any = SPOTS.some(function (s) { return marksOf(h.courseId, h.hole)[s]; });
    status.textContent = statusText() + (on && any && usable() && !close ? " You look far from this green, so check the course and hole." : "");
    var b = host.querySelector('[data-gps="caddie"]');
    b.hidden = aim === null || !window.GolfCrew || !window.GolfCrew.askFrom;
    if (aim !== null) { b.dataset.y = aim; b.textContent = "Ask the caddie from " + aim + " yards"; }
  }

  host.addEventListener("click", function (e) {
    var s = e.target.closest("[data-gps-spot]");
    if (s) { startMark(s.dataset.gpsSpot); return; }
    var b = e.target.closest("[data-gps]");
    if (!b) return;
    var a = b.dataset.gps, h = here();
    if (a === "on") { turnOn(); sync(h.courseId); }
    else if (a === "off") { off(); gpsError = ""; msg = ""; draw(); }
    else if (a === "caddie") window.GolfCrew.askFrom(Number(b.dataset.y));
    else if (a === "clear") clearMarks();
    else if (a === "send") {
      var first = pendingOf(h.courseId)[0];
      if (!first) return;
      b.disabled = true;
      // The first one may ask for the passcode. The rest follow quietly.
      upload(h.courseId, first.hole, first.spot, false).then(function () { return sendPending(h.courseId); })
        .then(function () { say(h, pendingOf(h.courseId).length ? "Some marks couldn't be shared. Try again in a minute." : "Shared with everyone."); },
          function (err) { say(h, err.cancelled ? "" : err.message); draw(); });
    }
  });

  document.addEventListener("visibilitychange", listen);

  var last = "";
  window.GolfGps = {
    /* The Hole tab was drawn, maybe for another hole. */
    render: function () {
      var h = here(), key = h.courseId + ":" + h.hole;
      if (key !== last) { last = key; msg = ""; }
      draw();
      sync(h.courseId);
    },
    /* The Hole tab is showing, or not. */
    show: function (v) { shown = v; listen(); }
  };

  shown = host.offsetParent !== null;
  if (shown) window.GolfGps.render();
})();
