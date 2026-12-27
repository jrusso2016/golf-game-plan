/**
 * Green locations: where golfers stood when they marked the front, middle and back of a green.
 *
 *   GET    /api/greens/:courseId              (public)
 *   PUT    /api/greens/:courseId/:hole        (crew passcode)  {spot, lat, lon, accuracyYards}
 *   DELETE /api/greens/:courseId/:hole        (crew passcode)
 *
 * Every spot is one a golfer marked on the course. Nothing here guesses a missing one.
 */
import OSM from "../js/osm.js";

// Made on the first save, so an existing database needs no extra setup. Also in schema.sql.
const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS green_marks (
  course_id TEXT NOT NULL,
  hole INTEGER NOT NULL,
  spot TEXT NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  accuracy_yards INTEGER,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, hole, spot)
)`;

const noTable = (err) => /no such table/i.test(String(err && err.message));

/** Built-in courses and shared scorecards. A course typed in on one phone stays on that phone. */
function courseId(value, h) {
  const id = String(value || "");
  if (!/^[a-z0-9-]{3,80}$/.test(id) || id.startsWith("custom-")) throw h.httpError(400, "That course can't be shared.");
  return id;
}

function holeNumber(value, h) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 18) throw h.httpError(400, "The hole must be 1 to 18.");
  return n;
}

export async function getGreens(env, course, h) {
  h.requireDb(env);
  const id = courseId(course, h);
  let rows = [];
  try {
    const found = await env.DB.prepare(
      "SELECT hole, spot, lat, lon, accuracy_yards FROM green_marks WHERE course_id = ? LIMIT 54"
    ).bind(id).all();
    rows = found.results || [];
  } catch (err) {
    if (!noTable(err)) throw err; // No table yet means nobody has marked a green.
  }
  return h.json({
    ok: true,
    marks: rows.map((r) => ({ hole: r.hole, spot: r.spot, lat: r.lat, lon: r.lon, accuracyYards: r.accuracy_yards })),
  });
}

export async function markGreen(request, env, course, holeText, h) {
  h.requireDb(env);
  const id = courseId(course, h);
  const hole = holeNumber(holeText, h);
  const body = await h.readJson(request, 2_000);
  if (!body || !OSM.GREEN_SPOTS.includes(body.spot)) throw h.httpError(400, "The spot must be front, middle or back.");
  const { spot, lat, lon } = body;
  if (typeof lat !== "number" || typeof lon !== "number" || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) {
    throw h.httpError(400, "That location isn't valid.");
  }
  const accuracy = Math.round(Number(body.accuracyYards));
  if (!(accuracy >= 0 && accuracy <= OSM.MAX_MARK_ACCURACY)) throw h.httpError(400, "The GPS reading wasn't close enough to save.");

  await env.DB.prepare(CREATE_TABLE).run();
  const { results } = await env.DB.prepare(
    "SELECT spot, lat, lon FROM green_marks WHERE course_id = ? AND hole = ? AND spot <> ?"
  ).bind(id, hole, spot).all();
  const far = OSM.farFromGreen({ lat, lon }, results || []);
  if (far) throw h.httpError(409, OSM.farMessage(far, hole));

  await env.DB.prepare(
    `INSERT INTO green_marks (course_id, hole, spot, lat, lon, accuracy_yards) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (course_id, hole, spot) DO UPDATE SET lat = excluded.lat, lon = excluded.lon,
       accuracy_yards = excluded.accuracy_yards, updated_at = CURRENT_TIMESTAMP`
  ).bind(id, hole, spot, lat, lon, accuracy).run();
  return h.json({ ok: true });
}

export async function clearGreen(env, course, holeText, h) {
  h.requireDb(env);
  const id = courseId(course, h);
  const hole = holeNumber(holeText, h);
  try {
    await env.DB.prepare("DELETE FROM green_marks WHERE course_id = ? AND hole = ?").bind(id, hole).run();
  } catch (err) {
    if (!noTable(err)) throw err;
  }
  return h.json({ ok: true });
}
