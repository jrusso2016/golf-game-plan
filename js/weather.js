/* Golf Game Plan — puts the radar and lightning card (js/radar.js) on the Hole tab, centered on the course. */
(function () {
  "use strict";
  var App = window.GolfApp, Finder = window.GolfFinder;
  var card = document.getElementById("radarCard"), button = document.getElementById("stormBtn");
  var gpsButton = document.getElementById("radarGps"), note = document.getElementById("radarNote");
  var phone = null; // { courseId, lat, lon } once the golfer asks to use their own location

  function place() {
    var c = App.course();
    if (phone && phone.courseId === c.id) return { lat: phone.lat, lon: phone.lon, label: "your location" };
    var town = Finder.townOf(c.id);
    // Built-in courses only have their town's position. A radar map covers far more than that gap.
    if (town) return { lat: town[0], lon: town[1], label: String(c.location || c.name).split(" — ")[0] };
    if (c.lat != null && c.lon != null) return { lat: Number(c.lat), lon: Number(c.lon), label: c.approx && c.location ? c.location : c.name };
    return null;
  }

  var radar = window.WeatherRadar.create({
    host: document.getElementById("radar"), heading: "h2", button: "btn btn-secondary",
    timeZone: function () { return undefined; }, // the phone's own time
    place: place,
    noPlace: "This course has no map position saved. Use your location to see its radar.",
    onSummary: function (text) { button.textContent = text ? text + ". See radar" : "See radar and lightning"; }
  });

  button.addEventListener("click", function () {
    if (App.prefs().tab !== "hole") document.querySelector('.tab[data-tab="hole"]').click();
    card.scrollIntoView({ block: "start" });
  });
  gpsButton.addEventListener("click", function () {
    var id = App.course().id;
    if (!navigator.geolocation) { note.textContent = "This browser can't share a location."; return; }
    note.textContent = "Finding your location.";
    navigator.geolocation.getCurrentPosition(function (p) {
      phone = { courseId: id, lat: Number(p.coords.latitude.toFixed(2)), lon: Number(p.coords.longitude.toFixed(2)) };
      note.textContent = "";
      radar.update();
    }, function (e) {
      note.textContent = e.code === 1 ? "Location is turned off for this site." : "Couldn't get your location.";
    }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 300000 });
  });

  window.GolfWeather = { update: radar.update };
  radar.update();
})();
