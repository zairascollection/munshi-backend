// Team board: meetings, important tasks and news. Owner and manager post;
// everyone reads what is meant for them and taps "Samajh gaya" so the
// poster can see who has seen it.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove } = require("../utils/permissions");

const router = express.Router();
router.use(requireAuth);

const KINDS = ["meeting", "task", "news"];
const AUDIENCES = ["all", "worker", "staff", "manager"];
const clip = (v, n) => String(v || "").trim().slice(0, n);

// Posts this person may see: their audience, or a task given to them;
// owner and manager see everything.
function visibleClause(user, params) {
  if (isManagerOrAbove(user)) return "TRUE";
  params.push(user.role, user.id);
  const r = params.length - 1, u = params.length;
  return `(audience = 'all' OR audience = $${r} OR assignee_id = $${u})`;
}

// GET /board — newest first. Each post says whether I have acknowledged it;
// owner/manager also get the list of people who have.
router.get("/", async (req, res) => {
  try {
    const params = [];
    const where = visibleClause(req.user, params);
    const { rows } = await pool.query(
      `SELECT * FROM board_posts WHERE ${where}
        ORDER BY (status = 'open') DESC, COALESCE(event_at, due_date::timestamptz, created_at) DESC
        LIMIT 200`, params);
    const ids = rows.map((r) => r.id);
    const { rows: acks } = ids.length
      ? await pool.query("SELECT post_id, user_id, user_name, acked_at FROM board_acks WHERE post_id = ANY($1::uuid[])", [ids])
      : { rows: [] };
    const boss = isManagerOrAbove(req.user);
    res.json(rows.map((p) => {
      const mine = acks.some((a) => a.post_id === p.id && String(a.user_id) === String(req.user.id));
      return {
        ...p,
        due_date: p.due_date ? String(p.due_date).slice(0, 10) : null,
        acked: mine,
        ack_count: acks.filter((a) => a.post_id === p.id).length,
        acked_by: boss ? acks.filter((a) => a.post_id === p.id).map((a) => a.user_name) : undefined,
      };
    }));
  } catch (err) {
    console.error("Board load failed:", err);
    res.status(500).json({ error: "Board load nahi hua", detail: err.message });
  }
});

// GET /board/people — who a task can be given to (owner and manager).
router.get("/people", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf owner ya manager" });
  const { rows } = await pool.query("SELECT id, name, role FROM users WHERE role <> 'owner' ORDER BY name");
  res.json(rows);
});

// GET /board/unread — how many posts I have not acknowledged yet (nav badge).
router.get("/unread", async (req, res) => {
  try {
    const params = [req.user.id];
    const where = visibleClause(req.user, params);
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS c FROM board_posts p
        WHERE ${where} AND p.status = 'open'
          AND NOT EXISTS (SELECT 1 FROM board_acks a WHERE a.post_id = p.id AND a.user_id = $1)`, params);
    res.json({ unread: rows[0].c });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function cleanBody(b) {
  const kind = KINDS.includes(b.kind) ? b.kind : null;
  const audience = AUDIENCES.includes(b.audience) ? b.audience : "all";
  return {
    kind, audience,
    title: clip(b.title, 200), body: clip(b.body, 4000),
    important: Boolean(b.important),
    event_at: b.event_at ? new Date(b.event_at) : null,
    due_date: /^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date || "")) ? b.due_date : null,
    assignee_id: b.assignee_id || null,
  };
}

// POST /board — owner or manager.
router.post("/", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf owner ya manager post kar sakta hai" });
  const v = cleanBody(req.body || {});
  if (!v.kind) return res.status(400).json({ error: "Meeting, task ya news chunein" });
  if (!v.title) return res.status(400).json({ error: "Title likhein" });
  if (v.kind === "meeting" && (!v.event_at || Number.isNaN(v.event_at.getTime()))) return res.status(400).json({ error: "Meeting ka waqt chunein" });
  try {
    let assigneeName = null;
    if (v.assignee_id) {
      const { rows: u } = await pool.query("SELECT name FROM users WHERE id = $1", [v.assignee_id]);
      if (!u[0]) return res.status(400).json({ error: "Wo banda nahi mila" });
      assigneeName = u[0].name;
    }
    const { rows } = await pool.query(
      `INSERT INTO board_posts (kind, title, body, important, event_at, due_date, audience, assignee_id, assignee_name, created_by_id, created_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [v.kind, v.title, v.body || null, v.important, v.event_at, v.due_date, v.audience, v.assignee_id, assigneeName, req.user.id, req.user.name]
    );
    try { require("../services/push").notifyBoardPost(rows[0], req.user.id); } catch (e) { console.error("push:", e.message); }
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error("Board post failed:", err);
    res.status(500).json({ error: "Post nahi hua", detail: err.message });
  }
});

// PUT /board/:id — owner or manager edits.
router.put("/:id", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf owner ya manager badal sakta hai" });
  const v = cleanBody(req.body || {});
  if (!v.kind || !v.title) return res.status(400).json({ error: "Type aur title zaroori hain" });
  try {
    let assigneeName = null;
    if (v.assignee_id) {
      const { rows: u } = await pool.query("SELECT name FROM users WHERE id = $1", [v.assignee_id]);
      assigneeName = u[0] ? u[0].name : null;
    }
    const { rows } = await pool.query(
      `UPDATE board_posts SET kind=$1, title=$2, body=$3, important=$4, event_at=$5, due_date=$6,
              audience=$7, assignee_id=$8, assignee_name=$9, updated_at=now()
        WHERE id = $10 RETURNING *`,
      [v.kind, v.title, v.body || null, v.important, v.event_at, v.due_date, v.audience, v.assignee_id, assigneeName, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Post nahi mili" });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: "Save nahi hua", detail: err.message });
  }
});

// DELETE /board/:id — owner or manager.
router.delete("/:id", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf owner ya manager delete kar sakta hai" });
  await pool.query("DELETE FROM board_posts WHERE id = $1", [req.params.id]);
  res.json({ ok: true });
});

// POST /board/:id/ack — "Samajh gaya". Anyone who can see the post.
router.post("/:id/ack", async (req, res) => {
  try {
    const params = [req.params.id];
    const where = visibleClause(req.user, params);
    const { rows } = await pool.query(`SELECT id FROM board_posts WHERE id = $1 AND ${where}`, params);
    if (!rows[0]) return res.status(404).json({ error: "Post nahi mili" });
    await pool.query(
      `INSERT INTO board_acks (post_id, user_id, user_name) VALUES ($1,$2,$3)
       ON CONFLICT (post_id, user_id) DO NOTHING`, [req.params.id, req.user.id, req.user.name]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /board/:id/done  { done: true|false } — a task's assignee, or owner/manager.
router.post("/:id/done", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM board_posts WHERE id = $1", [req.params.id]);
    const p = rows[0];
    if (!p || p.kind !== "task") return res.status(404).json({ error: "Task nahi mili" });
    const mine = p.assignee_id && String(p.assignee_id) === String(req.user.id);
    const everyone = !p.assignee_id && (p.audience === "all" || p.audience === req.user.role);
    if (!isManagerOrAbove(req.user) && !mine && !everyone) return res.status(403).json({ error: "Ye task aap ka nahi" });
    const status = req.body && req.body.done === false ? "open" : "done";
    await pool.query("UPDATE board_posts SET status = $1, updated_at = now() WHERE id = $2", [status, req.params.id]);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /board/notifications — what needs this person's attention right now.
router.get("/notifications", async (req, res) => {
  try {
    const out = [];
    const params = [req.user.id];
    const where = visibleClause(req.user, params);
    const { rows: unseen } = await pool.query(
      `SELECT p.id, p.kind, p.title, p.important, p.event_at, p.due_date, p.created_by_name, p.created_at FROM board_posts p
        WHERE ${where} AND p.status = 'open'
          AND NOT EXISTS (SELECT 1 FROM board_acks a WHERE a.post_id = p.id AND a.user_id = $1)
        ORDER BY p.important DESC, p.created_at DESC LIMIT 20`, params);
    unseen.forEach((p) => out.push({
      key: `post:${p.id}`, kind: p.kind, important: p.important, postId: p.id,
      title: `${p.kind === "meeting" ? "Meeting" : p.kind === "task" ? "Task" : "News"}: ${p.title}`,
      detail: `${p.created_by_name || ""}${p.event_at ? " · " + new Date(p.event_at).toLocaleString("en-GB", { timeZone: "Asia/Karachi", dateStyle: "medium", timeStyle: "short" }) : ""}`,
      at: p.created_at,
    }));
    const p2 = [req.user.id];
    const w2 = visibleClause(req.user, p2);
    const { rows: soon } = await pool.query(
      `SELECT id, title, event_at FROM board_posts p
        WHERE ${w2} AND p.kind = 'meeting' AND p.status = 'open'
          AND p.event_at BETWEEN now() - interval '15 minutes' AND now() + interval '60 minutes'
        ORDER BY p.event_at LIMIT 5`, p2);
    soon.forEach((m) => out.unshift({
      key: `soon:${m.id}`, kind: "meeting", important: true, postId: m.id,
      title: `Meeting jaldi: ${m.title}`,
      detail: new Date(m.event_at).toLocaleTimeString("en-GB", { timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit" }), at: m.event_at,
    }));
    const p3 = [req.user.id];
    const w3 = visibleClause(req.user, p3);
    const { rows: due } = await pool.query(
      `SELECT id, title, due_date FROM board_posts p
        WHERE ${w3} AND p.kind = 'task' AND p.status = 'open' AND p.due_date IS NOT NULL
          AND p.due_date <= (now() AT TIME ZONE 'Asia/Karachi')::date + 1
          AND (p.assignee_id = $1 OR p.assignee_id IS NULL) LIMIT 5`, p3);
    due.forEach((t) => out.push({ key: `due:${t.id}`, kind: "task", important: true, postId: t.id, title: `Task ka waqt qareeb: ${t.title}`, detail: `Aakhri tareekh ${String(t.due_date).slice(0, 10)}`, at: t.due_date }));

    if (req.user.role !== "owner") {
      const { day, hour } = require("../services/backupMail").karachiNow();
      if (hour >= 18) {
        const { rows: r } = await pool.query("SELECT 1 FROM daily_reports WHERE user_id = $1 AND day = $2", [req.user.id, day]).catch(() => ({ rows: [{}] }));
        if (!r.length) out.push({ key: `report:${day}`, kind: "report", important: true, title: "Aaj ki daily report abhi nahi likhi", detail: "Kya kiya aur kal kya karna hai likh dein", at: new Date().toISOString() });
      }
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Meeting chat: anyone who can see the post can read and write.
async function canSee(req, id) {
  const params = [id];
  const where = visibleClause(req.user, params);
  const { rows } = await pool.query(`SELECT id FROM board_posts WHERE id = $1 AND ${where}`, params);
  return Boolean(rows[0]);
}
router.get("/:id/messages", async (req, res) => {
  try {
    if (!(await canSee(req, req.params.id))) return res.status(404).json({ error: "Post nahi mili" });
    const after = Number(req.query.after) || 0;
    const { rows } = await pool.query(
      "SELECT id, user_id, user_name, body, created_at FROM board_messages WHERE post_id = $1 AND id > $2 ORDER BY id LIMIT 200", [req.params.id, after]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.post("/:id/messages", async (req, res) => {
  try {
    if (!(await canSee(req, req.params.id))) return res.status(404).json({ error: "Post nahi mili" });
    const body = clip(req.body && req.body.body, 1000);
    if (!body) return res.status(400).json({ error: "Message likhein" });
    const { rows } = await pool.query(
      "INSERT INTO board_messages (post_id, user_id, user_name, body) VALUES ($1,$2,$3,$4) RETURNING id, user_id, user_name, body, created_at",
      [req.params.id, req.user.id, req.user.name, body]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
