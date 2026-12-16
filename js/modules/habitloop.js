/* HabitLoop business module: local-first habit tracking + BYOK AI streak insights.
   Flow: define habits (name, icon, color, frequency, goal) -> daily check-in -> streak and
   completion stats -> AI weekly insights (summary, at-risk habits, suggestions).
   Free: unlimited habits, check-ins and stats, up to ~20 AI insights per month (soft limit).
   Pro: unlimited AI insights + CSV export. HabitLoop is a habit tracking tool, not a medical,
   therapeutic, or professional advice service. v1 excludes social sharing, leaderboards, health
   app or smartwatch sync, gamified badges, bulk import, and a mobile native app.
   Factory module contract: MODULE = { id, title, order, init(ctx), render(el) }. */
import { makeLimit } from './limit.js';

export const MODULE = {
  id: 'habitloop',
  title: 'Habits',
  order: 70,
  async init(ctx) {
    const api = makeHabitloop(ctx.config, ctx);
    ctx.habitloop = api;
    return api;
  },
  render(el) { el.__api.render(el); }
};

/* Soft monthly counter for AI insights (localStorage), resettable by clearing storage. */
function makeMonthLimit(prefix, max) {
  function monthKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  function getUsage() {
    try { return parseInt(window.localStorage.getItem(prefix + monthKey()) || '0', 10) || 0; }
    catch (e) { return 0; }
  }
  function remaining() { return Math.max(0, max - getUsage()); }
  function recordUsage() { try { window.localStorage.setItem(prefix + monthKey(), String(getUsage() + 1)); } catch (e) {} }
  return { max, getUsage, remaining, recordUsage };
}

export function makeHabitloop(config, ctx) {
  const cfg = config || {};
  const aiLimit = (ctx && ctx.limit) || makeLimit({ prefix: 'habitloop_ai_', max: 20 });
  const isPro = () => Boolean(ctx && ctx.pro && ctx.pro.isPro && ctx.pro.isPro());
  const ICONS = ['fire', 'drop', 'run', 'book', 'meditate', 'pill', 'write', 'target'];
  const COLORS = ['#0d9488', '#0ea5e9', '#7c3aed', '#e11d48', '#f59e0b', '#16a34a'];
  const DAY = 86400000;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function isoDay(d) { const x = d ? new Date(d) : new Date(); return x.toISOString().slice(0, 10); }
  function dayOffset(n) { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + n); return d; }
  function lastDays(n) {
    const out = [];
    for (let i = n - 1; i >= 0; i--) out.push(isoDay(dayOffset(-i)));
    return out;
  }
  function glyph(icon) { return icon ? String(icon) : 'target'; }
  function freqLabel(h) { return h.frequency === 'weekly' ? ('weekly ' + (h.weeklyCount || 3)) : 'daily'; }
  function colorDot(h) { return '<span class="dot" style="background:' + esc(h.color || '#0d9488') + '"></span>'; }

  /* ---------- data ---------- */

  async function listHabits() {
    return (await ctx.db.getAll('habits')).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  async function addHabit(rec) {
    const name = String(rec.name || '').trim();
    if (!name) return { ok: false, error: 'Enter a habit name.' };
    const frequency = rec.frequency === 'weekly' ? 'weekly' : 'daily';
    const weeklyCount = Math.min(7, Math.max(1, parseInt(rec.weeklyCount, 10) || 3));
    const id = await ctx.db.add('habits', {
      name,
      icon: ICONS.includes(rec.icon) ? rec.icon : 'fire',
      color: COLORS.includes(rec.color) ? rec.color : COLORS[0],
      frequency,
      weeklyCount,
      goal: String(rec.goal || '').trim(),
      createdAt: new Date().toISOString()
    });
    return { ok: true, id };
  }

  async function removeHabit(id) {
    await ctx.db.del('habits', id);
    const all = await ctx.db.getAll('checkins');
    await Promise.all(all.filter((c) => String(c.habitId) === String(id)).map((c) => ctx.db.del('checkins', c.id)));
    return { ok: true };
  }

  async function allCheckins() { return ctx.db.getAll('checkins'); }

  async function habitCheckins(habitId) {
    return (await allCheckins()).filter((c) => String(c.habitId) === String(habitId));
  }

  async function toggleCheckin(habitId, dateISO) {
    const all = await allCheckins();
    const found = all.find((c) => String(c.habitId) === String(habitId) && c.dateISO === dateISO);
    if (found) { await ctx.db.del('checkins', found.id); return { ok: true, done: false }; }
    const id = await ctx.db.add('checkins', {
      habitId: String(habitId),
      dateISO,
      done: true,
      createdAt: new Date().toISOString()
    });
    return { ok: true, done: true, id };
  }

  /* ---------- stats ---------- */

  async function streak(habitId) {
    const done = new Set((await habitCheckins(habitId)).filter((c) => c.done).map((c) => c.dateISO));
    const longest = longestStreak(done);
    let cur = 0;
    const start = dayOffset(done.has(isoDay(dayOffset(0))) ? 0 : -1);
    for (let d = start; d >= -4000; d--) {
      const iso = isoDay(dayOffset(d));
      if (done.has(iso)) { cur++; continue; }
      if (d === -1) continue; /* today not checked yet does not break the streak */
      break;
    }
    return { current: cur, longest: longest.streak, longestStart: longest.start || '', days: done.size };
  }

  function longestStreak(done) {
    const days = Array.from(done).sort();
    let best = 0, bestStart = '', run = 0, runStart = '';
    for (let i = 0; i < days.length; i++) {
      if (run === 0) { run = 1; runStart = days[i]; }
      else if (Date.parse(days[i]) === Date.parse(days[i - 1]) + DAY) run++;
      else { run = 1; runStart = days[i]; }
      if (run > best) { best = run; bestStart = runStart; }
    }
    return { streak: best, start: bestStart };
  }

  async function completion(habitId, n) {
    const done = new Set((await habitCheckins(habitId)).filter((c) => c.done).map((c) => c.dateISO));
    const days = lastDays(n);
    let cnt = 0;
    for (let i = 0; i < days.length; i++) { if (done.has(days[i])) cnt++; }
    return { days: n, done: cnt, pct: n > 0 ? Math.round((cnt / n) * 100) : 0 };
  }

  async function statsAll() {
    const habits = await listHabits();
    const rows = [];
    for (const h of habits) {
      const s = await streak(h.id);
      const w = await completion(h.id, 7);
      const m = await completion(h.id, 30);
      rows.push({ habit: h, streak: s, week: w, month: m });
    }
    return rows;
  }

  /* ---------- AI insights (BYOK, no proxy) ---------- */

  function recentText(habits, checkins) {
    const days = lastDays(30);
    const byDay = {};
    for (const c of checkins) { if (c.done) byDay[c.dateISO] = (byDay[c.dateISO] || '') + ' ' + String(c.habitId); }
    const lines = habits.map((h) => {
      const marks = days.map((d) => (byDay[d] && byDay[d].includes(' ' + h.id) ? 'x' : '-')).join('');
      const s = streakText(h.id, byDay);
      return h.name + ' | frequency: ' + freqLabel(h) + (h.goal ? ' | goal: ' + h.goal : '') +
        ' | last 30 days old to new: ' + marks + ' | current streak about ' + s;
    });
    return 'Habits and check-ins (last 30 days):\n' + (lines.join('\n') || 'no habits yet');
  }

  function streakText(habitId, byDay) {
    let cur = 0;
    for (let d = 0; d >= -400; d--) {
      const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() + d);
      const iso = day.toISOString().slice(0, 10);
      if (byDay[iso] && byDay[iso].includes(' ' + habitId)) cur++;
      else if (d === -1) continue;
      else break;
    }
    return String(cur);
  }

  async function generateInsights(opts) {
    opts = opts || {};
    if (!isPro() && aiLimit.remaining() === 0) {
      return { ok: false, error: 'Free plan AI insights are used up this month (up to ~' + aiLimit.max + '). Pro removes the limit.' };
    }
    const habits = await listHabits();
    const checkins = await allCheckins();
    const byId = {};
    habits.forEach((h) => { byId[h.id] = h; byId[String(h.id)] = h; });
    const input = recentText(byId, checkins);
    const apiKey = (ctx.settings && ctx.settings.getKey()) || '';
    const r = await ctx.gemini.extract(input, { mock: !!opts.mock, apiKey, provider: 'gemini' });
    if (!r.ok) return { ok: false, error: r.error || 'AI request failed.' };
    if (!isPro()) aiLimit.recordUsage();
    return { ok: true, data: r.data };
  }

  /* ---------- CSV export (Pro) ---------- */

  async function csvExport() {
    const habits = await listHabits();
    const checkins = await allCheckins();
    const lines = ['habit,day,done'];
    const nameOf = {};
    habits.forEach((h) => { nameOf[String(h.id)] = h.name; });
    for (const c of checkins.slice().sort((a, b) => String(a.dateISO).localeCompare(String(b.dateISO)))) {
      lines.push([nameOf[String(c.habitId)] || String(c.habitId), c.dateISO, c.done ? 'yes' : 'no'].map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'habitloop-checkins.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return { ok: true, count: checkins.length, file: 'habitloop-checkins.csv' };
  }

  /* ---------- UI ---------- */

  async function render(el) {
    const habits = await listHabits();
    const all = await allCheckins();
    const today = isoDay(dayOffset(0));
    const ids = habits.map((h) => String(h.id)).join(',');
    const todayDone = new Set(all.filter((c) => c.dateISO === today && c.done).map((c) => String(c.habitId)));
    const monthUsage = aiLimit.remaining();
    const stripDays = lastDays(7);
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const sel = habits.length
      ? habits.map((h) => '<option value="' + esc(h.id) + '">' + esc(h.name) + '</option>').join('')
      : '<option value="">No habits yet</option>';

    el.innerHTML =
      '<div class="panel"><h2>Habits</h2>' +
      '<div class="grid">' +
      '<label><span>Name</span><input data-x="name" maxlength="60" placeholder="Drink water" /></label>' +
      '<label><span>Icon</span><select data-x="icon">' + ICONS.map((i) => '<option value="' + i + '">' + i + '</option>').join('') + '</select></label>' +
      '<label><span>Color</span><select data-x="color">' + COLORS.map((c) => '<option value="' + c + '">' + c + '</option>').join('') + '</select></label>' +
      '<label><span>Frequency</span><select data-x="freq"><option value="daily">daily</option><option value="weekly">weekly</option></select></label>' +
      '<label><span>Times per week</span><input data-x="weeklyCount" type="number" min="1" max="7" value="3" /></label>' +
      '<label><span>Goal (optional)</span><input data-x="goal" maxlength="80" placeholder="8 glasses a day" /></label>' +
      '</div>' +
      '<div class="row"><button class="primary" data-x="add">Add habit</button>' +
      '<button class="ghost" data-x="exp">Export CSV (Pro)</button></div>' +
      '<p class="muted small" data-x="notice"></p>' +
      '</div>' +
      '<div class="panel"><h2>Your habits</h2>' +
      '<div class="list" data-x="habits"></div>' +
      '<p class="muted small">Free plan: unlimited habits, check-ins and stats, plus up to ~' + aiLimit.max + ' AI insights per month. Pro removes the AI limit and adds CSV export.</p>' +
      '</div>' +
      '<div class="panel"><h2>Last 7 days</h2>' +
      '<div class="strip"><div>' + stripDays.map((d) => '<div class="daycell"><span class="dow">' + dow[new Date(d + 'T00:00:00').getDay()] + '</span><span class="dn">' + d.slice(5) + '</span></div>').join('') + '<div></div></div>' +
      '<div class="list" data-x="strip"></div>' +
      '</div>' +
      '<div class="panel"><h2>Streak and completion</h2>' +
      '<label><span>Habit</span><select data-x="sel">' + sel + '</select></label>' +
      '<div class="grid" data-x="stats"></div>' +
      '<p class="muted small">Completion counts checked-in days in the last 7 and 30 days. HabitLoop tracks your own habits; it is not medical, therapeutic, or professional advice.</p>' +
      '</div>' +
      '<div class="panel"><h2>AI weekly insights</h2>' +
      '<p class="muted small">Uses your own Gemini key, sent directly from your browser to the provider. We are not in the middle. ' + (isPro() ? 'Pro: unlimited insights.' : 'Free: up to ~' + aiLimit.max + ' per month, ' + monthUsage + ' left.') + '</p>' +
      '<div class="row"><button class="ghost" data-x="insights">Generate insights</button>' +
      '<button class="ghost" data-x="insmock">Preview (offline demo)</button></div>' +
      '<div data-x="insout" class="small"></div>' +
      '</div>';

    function q(s) { return el.querySelector(s); }

    async function renderHabits() {
      const list = await listHabits();
      const box = q('[data-x="habits"]');
      if (!list.length) { box.innerHTML = '<p class="muted">No habits yet. Add one above to start checking in.</p>'; return; }
      const items = [];
      for (const h of list) {
        const s = await streak(h.id);
        const doneToday = todayDone.has(String(h.id));
        items.push('<div class="item">' + colorDot(h) + '<b>' + esc(h.name) + '</b> <span class="muted small">(' + esc(freqLabel(h)) + (h.goal ? ' - ' + esc(h.goal) : '') + ')</span>' +
          '<span class="badge">streak ' + s.current + (s.longest > s.current ? ' / best ' + s.longest : '') + '</span>' +
          '<span class="grow"></span>' +
          '<button class="' + (doneToday ? 'ghost' : 'primary') + '" data-tk="' + esc(h.id) + '">' + (doneToday ? 'Checked in today' : 'Check in today') + '</button>' +
          '<button class="ghost" data-del="' + esc(h.id) + '">Delete</button></div>');
      }
      box.innerHTML = items.join('');
      box.querySelectorAll('[data-tk]').forEach((b) => {
        b.addEventListener('click', async () => { await api.toggleCheckin(b.dataset.tk, today); await render(el); });
      });
      box.querySelectorAll('[data-del]').forEach((b) => {
        b.addEventListener('click', async () => {
          const h = (await listHabits()).find((x) => String(x.id) === String(b.dataset.del));
          if (h && window.confirm('Delete the habit "' + h.name + '" and all of its check-ins?')) {
            await api.removeHabit(h.id);
            await render(el);
          }
        });
      });
    }

    async function renderStrip() {
      const list = await listHabits();
      const box = q('[data-x="strip"]');
      if (!list.length) { box.innerHTML = '<p class="muted">Add a habit to see its check-in strip.</p>'; return; }
      const rows = [];
      for (const h of list) {
        const mine = (await allCheckins()).filter((c) => String(c.habitId) === String(h.id) && c.done).map((c) => c.dateISO);
        const set = new Set(mine);
        rows.push('<div class="item">' + colorDot(h) + '<b>' + esc(h.name) + '</b>' +
          stripDays.map((d) => '<span class="cell ' + (set.has(d) ? 'on' : 'off') + '" title="' + d + (set.has(d) ? ' done' : '') + '"></span>').join('') +
          '</div>');
      }
      box.innerHTML = rows.join('');
    }

    async function renderStats() {
      const rows = await statsAll();
      const box = q('[data-x="stats"]');
      const selEl = q('[data-x="sel"]');
      if (!rows.length) { box.innerHTML = '<p class="muted">Add a habit to see streak and completion stats.</p>'; return; }
      const cur = selEl.value;
      const pick = rows.find((r) => String(r.habit.id) === String(cur)) || rows[0];
      box.innerHTML =
        '<div class="metric"><b>' + pick.streak.current + '</b><span>current streak (days)</span></div>' +
        '<div class="metric"><b>' + pick.streak.longest + '</b><span>longest streak (days)</span></div>' +
        '<div class="metric"><b>' + pick.week.pct + '%</b><span>last 7 days (' + pick.week.done + '/' + pick.week.days + ')</span></div>' +
        '<div class="metric"><b>' + pick.month.pct + '%</b><span>last 30 days (' + pick.month.done + '/' + pick.month.days + ')</span></div>' +
        '<div class="metric"><b>' + pick.streak.days + '</b><span>total check-ins</span></div>';
    }

    function renderInsights(data) {
      q('[data-x="insout"]').innerHTML =
        '<p><b>' + esc(data.summary || '') + '</b></p>' +
        (data.atRisk && data.atRisk.length ? '<p><b>At risk of breaking:</b></p><ul>' + data.atRisk.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
        (data.suggestions && data.suggestions.length ? '<p><b>Suggestions:</b></p><ul>' + data.suggestions.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
        '<p class="muted small">Informational only - not medical, therapeutic, or professional advice.</p>';
    }

    q('[data-x="add"]').addEventListener('click', async () => {
      const r = await api.addHabit({ name: q('[data-x="name"]').value, icon: q('[data-x="icon"]').value, color: q('[data-x="color"]').value, frequency: q('[data-x="freq"]').value, weeklyCount: q('[data-x="weeklyCount"]').value, goal: q('[data-x="goal"]').value });
      q('[data-x="notice"]').textContent = r.ok ? 'Habit added.' : r.error;
      if (r.ok) { q('[data-x="name"]').value = ''; q('[data-x="goal"]').value = ''; }
    });

    q('[data-x="insights"]').addEventListener('click', async () => {
      const r = await api.generateInsights({});
      if (r.ok) renderInsights(r.data);
      else q('[data-x="insout"]').innerHTML = '<p class="muted small">' + esc(r.error || 'Insights failed.') + '</p>';
    });

    q('[data-x="insmock"]').addEventListener('click', async () => {
      const r = await api.generateInsights({ mock: true });
      if (r.ok) renderInsights(r.data);
      else q('[data-x="insout"]').innerHTML = '<p class="muted small">' + esc(r.error || 'Insights failed.') + '</p>';
    });

    q('[data-x="exp"]').addEventListener('click', async () => {
      const r = await api.csvExport();
      q('[data-x="notice"]').textContent = 'Exported ' + r.count + ' check-ins to ' + r.file + '.';
    });

    await renderHabits();
    await renderStrip();
    await renderStats();
  }

  return {
    listHabits, addHabit, removeHabit, habitCheckins, allCheckins, toggleCheckin,
    streak, longestStreak, completion, statsAll, recentText, generateInsights, csvExport, render
  };
}
