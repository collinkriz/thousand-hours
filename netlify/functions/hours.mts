import { getStore } from "@netlify/blobs"
import type { Config } from "@netlify/functions"
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"

// Two documents per person: "a/<id>" (sign-in) and "u/<id>" (their hours).
// Your own document only ever goes to you. Friends get the small card built in friendCard().
// Every write is an etag-checked update with retry, so simultaneous saves can't erase each other.
const DAY = /^\d{4}-\d{2}-\d{2}$/
const ID = /^[a-z0-9-]{4,60}$/
const store = () => getStore({ name: "thousand-hours", consistency: "strong" })
type Store = ReturnType<typeof store>
const json = (b: unknown, status = 200) => Response.json(b, { status, headers: { "cache-control": "no-store" } })
class Oops extends Error { status: number; constructor(m: string, status = 400) { super(m); this.status = status } }

const DEFAULTS_SHARE: { now: boolean; today: boolean; week: boolean; tree: boolean; ring?: boolean } = { now: true, today: true, week: true, tree: true }
const blank = () => ({
  name: "", entries: {} as Record<string, any>, goals: null as number[] | null, target: 1000, timer: null as any,
  share: { ...DEFAULTS_SHARE },
  // shareV 0: made before "week" and "tree" were on by default, and not moved over yet. shareNote 1: tell them it changed.
  shareV: 0, shareNote: 0,
  friends: {} as Record<string, number>, reqIn: {} as Record<string, string>,
  reqOut: {} as Record<string, string>, inbox: {} as Record<string, any>, waves: {} as Record<string, string>,
  look: {} as { pal?: string; mode?: string },
  // Daily step counts sent by an iPhone Shortcut. stepKey only allows adding steps, nothing else.
  steps: {} as Record<string, number>, stepKey: "", stepsAt: 0, tz: "",
})
type Doc = ReturnType<typeof blank>

const int = (v: unknown, lo: number, hi: number) => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null
}
const toId = (name: unknown) => String(name ?? "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "")
const tidy = (name: unknown) => String(name ?? "").trim().replace(/\s+/g, " ")
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const hashPin = (pin: string, salt: string) => scryptSync(pin, salt, 32).toString("hex")
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const checkPin = (pin: unknown) => {
  const p = String(pin ?? "")
  if (p.length < 4 || p.length > 60) throw new Oops("Use a PIN with at least 4 digits.")
  return p
}

const dayIn = (tz: string) => {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "America/Detroit", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()) }
  catch { return "" }
}
// Shortcuts may send 8432, "8,432", "8432.5 count" or one number per line. Returns null if there's no number at all.
function readSteps(v: unknown): number | null {
  const nums = (Array.isArray(v) ? v : String(v ?? "").split("\n"))
    .map(x => String(x).replace(/,/g, "").match(/^\s*(\d+(?:\.\d+)?)/)?.[1]).filter(Boolean).map(Number)
  return nums.length ? int(nums.reduce((a, b) => a + b, 0), 0, 200000) : null
}

async function update<T>(s: Store, key: string, make: (() => any) | null, fn: (d: any) => T): Promise<T | undefined> {
  for (let i = 0; i < 8; i++) {
    const cur = await s.getWithMetadata(key, { type: "json" })
    if (!cur && !make) return undefined
    const doc = make ? { ...make(), ...(cur?.data ?? {}) } : cur!.data
    const out = fn(doc)
    const { modified } = await s.setJSON(key, doc, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true })
    if (modified) return out
    await new Promise(r => setTimeout(r, 40 + Math.random() * 120 * (i + 1)))
  }
  throw new Error("could not save " + key)
}
// Never creates a document: a deleted account stays deleted.
const edit = <T,>(s: Store, id: string, fn: (d: Doc) => T) =>
  update(s, "u/" + id, null, (d: any) => { for (const [k, v] of Object.entries(blank())) d[k] ??= v; return fn(d) })
const load = async (s: Store, id: string): Promise<Doc | null> => {
  const d = await s.get("u/" + id, { type: "json" })
  return d ? { ...blank(), ...d } : null
}

function cleanEntry(e: any) {
  const m = int(e?.m, 1, 1440)
  if (!e || !ID.test(e.id) || !DAY.test(e.d) || m === null) return null
  return {
    id: e.id, d: e.d, m,
    s: /^\d{2}:\d{2}$/.test(e.s) ? e.s : "",
    a: String(e.a ?? "").slice(0, 24),
    n: String(e.n ?? "").slice(0, 280),
    w: String(e.w ?? "").slice(0, 80),
  }
}

function apply(doc: Doc, op: any) {
  switch (op.t) {
    case "put": { const e = cleanEntry(op.e); if (e) doc.entries[e.id] = e; break }
    case "del": if (ID.test(op.id)) delete doc.entries[op.id]; break
    case "start": { const s = int(op.start, 1.7e12, 4e12); if (s && !doc.timer) doc.timer = { start: s, end: 0 }; break }
    // These only touch the timer they were made for, so a late offline save can't stop a newer one.
    case "stop": if (doc.timer?.start === op.start) doc.timer.end = int(op.end, 0, 4e12) ?? 0; break
    // The whole pause list arrives each time, so replaying it is harmless.
    case "pause": {
      const g = Array.isArray(op.gaps) && op.gaps.length <= 500 ? op.gaps.map((x: any) => [int(x?.[0], 1.7e12, 4e12), int(x?.[1], 1.7e12, 4e12)]) : null
      if (doc.timer?.start === op.start && g?.every(([a, b]: any) => a && b && b >= a)) { doc.timer.p = int(op.p, 0, 4e12) ?? 0; doc.timer.gaps = g }
      break
    }
    case "clear": if (doc.timer?.start === op.start) doc.timer = null; break
    case "goals": {
      const g = Array.isArray(op.goals) && op.goals.length === 12 ? op.goals.map((x: unknown) => int(x, 0, 960)) : null
      if (g && g.every((x: number | null) => x !== null)) doc.goals = g as number[]
      doc.target = int(op.target, 1, 8760) ?? doc.target
      break
    }
    case "share": {
      // A phone running an older copy of the page doesn't know about "ring", so leave it as it was.
      const ring = op.share?.ring === undefined ? doc.share.ring : !!op.share.ring
      doc.share = { now: !!op.share?.now, today: !!op.share?.today, week: !!op.share?.week, tree: !!op.share?.tree, ...(ring === undefined ? {} : { ring }) }
      doc.shareV = 1
      break
    }
    // Sent once by the page that can show the note, so nobody starts sharing more without being told.
    // Only accounts still on the old starting switches change; any other combination was somebody's choice.
    case "newshare":
      if (doc.shareV) break
      if (doc.share.now && doc.share.today && !doc.share.week && !doc.share.tree) { doc.share = { ...doc.share, week: true, tree: true }; doc.shareNote = 1 }
      doc.shareV = 1
      break
    case "noted": doc.shareNote = 0; break
    case "look": if (/^[a-z]{2,20}$/.test(op.look?.pal) && ["dark", "light", "auto"].includes(op.look?.mode)) doc.look = { pal: op.look.pal, mode: op.look.mode }; break
    case "tz": { const z = String(op.tz ?? "").slice(0, 60); if (z && dayIn(z)) doc.tz = z; break }
    case "drop": if (ID.test(op.id)) delete doc.inbox[op.id]; break
    case "seen": if (own(doc.waves, String(op.from))) delete doc.waves[op.from]
  }
}

// Things that land in a friend's document. Both people have to be friends.
async function toFriend(s: Store, me: string, name: string, op: any) {
  const to = toId(op.to)
  if (!to) return
  await edit(s, to, d => {
    if (!own(d.friends, me)) return
    if (op.t === "wave" && DAY.test(op.d)) d.waves[me] = op.d
    if (op.t === "invite" && ID.test(op.id) && Array.isArray(op.parts) && Object.keys(d.inbox).length < 40) {
      const parts = op.parts.slice(0, 3).map((x: any) => cleanEntry({ ...x, id: "part" })).filter(Boolean)
        .map((x: any) => ({ d: x.d, m: x.m, s: x.s }))
      if (parts.length) d.inbox[op.id] = { id: op.id, from: me, name, parts, a: String(op.a ?? "").slice(0, 24) }
    }
  })
}

// Everything a friend can see. No hours, goals, notes or calendar, and only what that person switched on.
function friendCard(id: string, d: Doc, me: string, day: string) {
  const out: any = { id, name: d.name, waved: d.waves[me] === day }
  if (d.share.now && d.timer && !d.timer.end && !d.timer.p) out.now = true
  if (d.share.today && Object.values(d.entries).some(e => e.d === day)) out.today = true
  if (d.share.week) {
    // Which days this week had any time at all, Sunday to today. Never how much.
    const days = new Set(Object.values(d.entries).map(e => e.d)), n = new Date(day + "T12:00Z").getUTCDay()
    out.week = Array.from({ length: n + 1 }, (_, i) =>
      days.has(new Date(Date.parse(day + "T12:00Z") - (n - i) * 864e5).toISOString().slice(0, 10)) ? 1 : 0)
  }
  if (d.share.tree) {
    const wk: Record<number, number> = {}, year = day < "2028" ? "2027" : day.slice(0, 4)
    for (const e of Object.values(d.entries)) if (e.d.startsWith(year)) {
      const n = Math.floor((Date.parse(e.d) / 864e5 + 4) / 7)
      wk[n] = (wk[n] || 0) + e.m
    }
    // Scaled to fill the picture, so it never shows how close anyone is to their target.
    const all = Object.values(wk).reduce((a, b) => a + b, 0)
    let sum = 0
    const ns = Object.keys(wk).map(Number).sort((a, b) => a - b)
    out.rings = ns.map(n => Math.round(Math.sqrt((sum += wk[n]) / all) * 1000) / 1000)
    // 0 winter to 3 fall, by each week's Wednesday. Same dates as seasonOf() in index.html.
    out.seasons = ns.map(n => { const d = new Date((n * 7 - 1) * 864e5).toISOString().slice(5, 10); return d < "03-20" || d >= "12-21" ? 0 : d < "06-21" ? 1 : d < "09-22" ? 2 : 3 })
  }
  return out
}

async function state(s: Store, id: string, day: string) {
  let doc = await load(s, id)
  if (!doc) throw new Oops("signed out", 401)
  // Two people who each asked the other have both said yes, even if the requests crossed.
  const crossed = Object.keys(doc.reqIn).filter(k => own(doc!.reqOut, k))
  if (crossed.length) {
    for (const k of crossed) await befriend(s, id, k)
    doc = (await load(s, id)) ?? doc
  }
  const friends = (await Promise.all(Object.keys(doc.friends).map(async f => {
    const d = await load(s, f)
    return d && own(d.friends, id) ? friendCard(f, d, id, day) : null
  }))).filter(Boolean)
  const list = (o: Record<string, string>) => Object.entries(o).filter(([k]) => !own(doc!.friends, k)).map(([k, name]) => ({ id: k, name }))
  const { entries, goals, target, timer, share, shareV, shareNote, inbox, waves, look, steps, stepKey, stepsAt, tz, name } = doc
  const tickets: any[] = ((await s.get("feedback", { type: "json" })) ?? noFeedback()).items
  const out = { id, name, doc: { entries, goals, target, timer, share, shareV, shareNote, inbox, waves, look, steps, stepKey, stepsAt, tz }, friends, reqIn: list(doc.reqIn), reqOut: list(doc.reqOut),
    ...(id === OWNER ? { fb: tickets.filter((m: any) => !m.done).length } : {}),
    fbNew: tickets.filter((m: any) => fresh(m, id)).length }
  return { v: sha(JSON.stringify(out)).slice(0, 24), ...out }
}

// The family frame on the wall: one ring each for the two people below, today and this month only.
// No sign-in, because the frame asks for it from another site. So: totals and goals, never entries, notes or days.
// Collin is on unless he turns it off. Emily is off until she turns on "ring" herself. An earlier switch, "frame",
// only ever agreed to a combined total, so it doesn't count here.
const FRAME = ["collin", "emily"]
const PLAN = [1, 1, 2, 3, 4, 5, 5, 4, 3, 2, 2, 1].map(h => h * 60) // same as DEFAULTS in index.html
async function frame(s: Store) {
  const day = dayIn("America/Detroit"), [y, m] = day.split("-").map(Number), people: any[] = []
  for (const id of FRAME) {
    const d = await load(s, id)
    if (!d) continue
    if (!(d.share.ring ?? id === OWNER)) { people.push({ name: d.name, off: true }); continue }
    const goal = (d.goals ?? PLAN)[m - 1], es = Object.values(d.entries)
    const sum = (k: string) => es.reduce((a, e) => a + (e.d.startsWith(k) ? e.m : 0), 0)
    people.push({ name: d.name, today: { done: sum(day), goal }, month: { done: sum(day.slice(0, 7)), goal: goal * new Date(Date.UTC(y, m, 0)).getUTCDate() } })
  }
  return { day, people }
}

// Everyone with an account, for the Friends page. Names only, and only for people who are signed in.
async function people(s: Store, id: string) {
  const { blobs } = await s.list({ prefix: "u/" })
  const all = await Promise.all(blobs.map(async b => ({ id: b.key.slice(2), name: (await load(s, b.key.slice(2)))?.name })))
  return all.filter(p => p.name && p.id !== id).sort((a, b) => a.name!.localeCompare(b.name!))
}

// One message board for everyone with an account, and one list of requests and bug reports.
// Everyone can read both. A request is a small thread between the person who sent it and OWNER. Only OWNER can mark one
// done or delete it. Done ones stay on the list, and a reply from the sender opens one again.
const OWNER = "collin"
const text = (v: unknown, max: number) => {
  const t = String(v ?? "").trim().replace(/\n{3,}/g, "\n\n").slice(0, max)
  if (!t) throw new Oops("Write a few words first.")
  return t
}
// A request's replies. Before v3.22 there was a single answer, "re", which becomes the first reply.
const thread = (m: any): any[] => m.th ?? (m.re ? [{ id: "re", own: 1, name: "Collin", at: 0, x: m.re }] : [])
// Is there a reply this person hasn't opened? newFor is "sender" or "owner".
const fresh = (m: any, id: string) => m.newFor === "owner" ? id === OWNER : m.newFor === "sender" && m.by === id
const noBoard = () => ({ msgs: [] as any[] }), noFeedback = () => ({ items: [] as any[] })
async function shared(s: Store, id: string, body: any) {
  const stamp = async () => {
    const me = await load(s, id)
    if (!me) throw new Oops("signed out", 401)
    return { id: randomBytes(8).toString("hex"), by: id, name: me.name, at: Date.now() }
  }
  const gone = (list: any[]) => list.filter(m => !(m.id === body.id && (m.by === id || id === OWNER)))
  const feedback = async () => ({ owner: id === OWNER, items: ((await s.get("feedback", { type: "json" })) ?? noFeedback()).items
    .map((m: any) => ({ id: m.id, k: m.k, name: m.name, at: m.at, x: m.x, done: m.done ?? 0, mine: m.by === id, fresh: fresh(m, id),
      re: thread(m).filter(r => r.own).at(-1)?.x ?? "", // for phones still on an older page
      th: thread(m).map(r => ({ id: r.id, own: !!r.own, name: r.name, at: r.at, x: r.x, mine: id === OWNER || (!r.own && m.by === id) })) })) })
  const answer = async (fn: (m: any) => void) => {
    if (id !== OWNER) throw new Oops("Only Collin can do that.", 403)
    await update(s, "feedback", noFeedback, d => { const m = d.items.find((m: any) => m.id === body.id); if (m) fn(m) })
    return feedback()
  }
  switch (body.action) {
    case "post": { const m = { ...(await stamp()), x: text(body.text, 200) }; await update(s, "board", noBoard, d => { d.msgs = [m, ...d.msgs].slice(0, 200) }); break }
    case "unpost": await update(s, "board", noBoard, d => { d.msgs = gone(d.msgs) }); break
    case "feedback": {
      const m = { ...(await stamp()), k: body.kind === "bug" ? "bug" : "idea", x: text(body.text, 1000) }
      await update(s, "feedback", noFeedback, d => { d.items = [m, ...d.items].slice(0, 500) })
      return feedback()
    }
    case "feedbackdone": return answer(m => { m.done = body.done === false ? 0 : m.done || Date.now() })
    case "feedbackreply": {
      const { by, ...r } = { ...(await stamp()), own: id === OWNER ? 1 : 0, x: text(body.text, 1000) }
      await update(s, "feedback", noFeedback, d => {
        const m = d.items.find((m: any) => m.id === body.id)
        if (!m) throw new Oops("That request was deleted.", 404)
        if (by !== OWNER && by !== m.by) throw new Oops("Only Collin and the person who sent this can reply.", 403)
        const th = thread(m)
        if (th.length >= 100) throw new Oops("This conversation is full. Send a new request.")
        m.th = [...th, r]; delete m.re
        m.newFor = m.by === OWNER ? "" : by === OWNER ? "sender" : "owner"
        if (by !== OWNER) m.done = 0
      })
      return feedback()
    }
    case "feedbackunreply":
      await update(s, "feedback", noFeedback, d => {
        const m = d.items.find((m: any) => m.id === body.id), th = m ? thread(m) : [], r = th.find(r => r.id === body.reply)
        if (!r || !(id === OWNER || (!r.own && m.by === id))) return
        if (r === th.at(-1) && m.newFor === (r.own ? "sender" : "owner")) m.newFor = ""
        m.th = th.filter(x => x !== r); delete m.re
      })
      return feedback()
    case "feedbackdelete":
      if (id !== OWNER) throw new Oops("Only Collin can do that.", 403)
      await update(s, "feedback", noFeedback, d => { d.items = gone(d.items) })
      return feedback()
    case "feedbacklist": {
      const list = await feedback() // still says what's new, once
      if (body.seen === true && list.items.some((m: any) => m.fresh))
        await update(s, "feedback", noFeedback, d => { for (const m of d.items) if (fresh(m, id)) m.newFor = "" })
      return list
    }
  }
  const { msgs } = (await s.get("board", { type: "json" })) ?? noBoard()
  return { msgs: msgs.slice(0, 100).map((m: any) => ({ id: m.id, name: m.name, at: m.at, x: m.x, mine: m.by === id || id === OWNER })) }
}
const SHARED = ["board", "post", "unpost", "feedback", "feedbackdone", "feedbackreply", "feedbackunreply", "feedbackdelete", "feedbacklist"]

async function newToken(s: Store, id: string) {
  const secret = randomBytes(24).toString("hex")
  await update(s, "a/" + id, null, a => { a.tokens = [...(a.tokens ?? []), sha(secret)].slice(-12); a.fails = 0; a.until = 0 })
  return id + "." + secret
}

async function signup(s: Store, body: any) {
  const name = tidy(body.name), id = toId(name), pin = checkPin(body.pin)
  if (id.length < 2 || name.length > 24) throw new Oops("Pick a name with 2 to 24 letters or numbers.")
  const salt = randomBytes(12).toString("hex")
  const { modified } = await s.setJSON("a/" + id, { salt, hash: hashPin(pin, salt), tokens: [], fails: 0, until: 0 }, { onlyIfNew: true })
  if (!modified) throw new Oops("That name is taken. Try another, or sign in if it's yours.", 409)
  // Version 1 kept Emily's and Erin's hours under their bare names. Carry those over.
  const old: any = ["emily", "erin"].includes(id) ? await s.get(id, { type: "json" }) : null
  const keep = old ? { entries: old.entries ?? {}, goals: old.goals ?? null, target: old.target ?? 1000, timer: old.timer ?? null } : {}
  await update(s, "u/" + id, blank, d => { Object.assign(d, keep, { name, shareV: 1 }) })
  if (old) await s.delete(id)
  return id
}

async function login(s: Store, body: any) {
  const id = toId(body.name), bad = new Oops("That name and PIN don't match.", 403)
  const a: any = id ? await s.get("a/" + id, { type: "json" }) : null
  if (!a) throw bad
  if (a.until > Date.now()) throw new Oops("Too many tries. Wait 10 minutes and try again.", 429)
  if (same(hashPin(String(body.pin ?? "").slice(0, 60), a.salt), a.hash)) return id
  await update(s, "a/" + id, null, x => { x.fails = (x.fails || 0) + 1; if (x.fails >= 8) { x.fails = 0; x.until = Date.now() + 6e5 } })
  throw bad
}

async function who(s: Store, req: Request) {
  const [id, secret] = (req.headers.get("x-hours-token") ?? "").split(".")
  if (!id || !secret || toId(id) !== id) throw new Oops("signed out", 401)
  const a: any = await s.get("a/" + id, { type: "json" })
  if (!a?.tokens?.includes(sha(secret))) throw new Oops("signed out", 401)
  return { id, secret }
}

async function addSteps(s: Store, req: Request, link: string) {
  if (req.method !== "POST") throw new Oops("This link is for the iPhone Shortcut. Set its method to POST.", 405)
  const [id, key] = link.split(".")
  const d = id && key && toId(id) === id ? await load(s, id) : null
  if (!d?.stepKey || !same(sha(key), sha(d.stepKey))) throw new Oops("This link isn't active. Copy a new one from Settings.", 403)
  const text = (await req.text()).slice(0, 20000)
  let v: any = text
  try { const j = JSON.parse(text); v = j && typeof j === "object" && !Array.isArray(j) ? j.steps : j } catch {}
  const n = readSteps(v)
  if (n === null) throw new Oops("No step number arrived. Check that the steps field holds the Sum, and that Shortcuts may read Steps in Health.")
  await edit(s, id, x => { if (x.stepKey !== key) return; x.steps[dayIn(x.tz)] = n; x.stepsAt = Date.now() })
  return { ok: true, steps: n }
}

async function unfriend(s: Store, a: string, b: string) {
  for (const [x, y] of [[a, b], [b, a]]) await edit(s, x, d => {
    delete d.friends[y]; delete d.reqIn[y]; delete d.reqOut[y]; delete d.waves[y]
    for (const i of Object.values(d.inbox)) if (i.from === y) delete d.inbox[i.id]
  })
}
async function befriend(s: Store, a: string, b: string) {
  for (const [x, y] of [[b, a], [a, b]]) await edit(s, x, d => { d.friends[y] = 1; delete d.reqIn[y]; delete d.reqOut[y] })
}

async function act(s: Store, id: string, secret: string, body: any) {
  const me = await load(s, id)
  if (!me) throw new Oops("signed out", 401)
  const other = toId(body.who)
  switch (body.action) {
    case "add": {
      if (other === id) throw new Oops("That's you. Add someone else's name.")
      const them = other ? await load(s, other) : null
      if (!them) throw new Oops("No one here goes by that name. Check the spelling with them.", 404)
      if (own(me.friends, other)) throw new Oops(`You and ${them.name} are already friends.`)
      if (own(me.reqIn, other)) return befriend(s, id, other)
      await edit(s, other, d => { if (!own(d.friends, id)) d.reqIn[id] = me.name })
      await edit(s, id, d => { if (!own(d.friends, other)) d.reqOut[other] = them.name })
      return
    }
    case "accept": if (own(me.reqIn, other)) await befriend(s, id, other); return
    case "remove": if (other) await unfriend(s, id, other); return
    case "pin": {
      const pin = checkPin(body.pin), salt = randomBytes(12).toString("hex")
      await update(s, "a/" + id, null, a => { a.salt = salt; a.hash = hashPin(pin, salt); a.tokens = [sha(secret)] })
      return
    }
    case "stepson":
      await edit(s, id, d => { d.stepKey ||= randomBytes(12).toString("hex"); apply(d, { t: "tz", tz: body.tz }) }); return
    case "stepsoff": await edit(s, id, d => { d.stepKey = ""; d.steps = {}; d.stepsAt = 0 }); return
    case "logout": await update(s, "a/" + id, null, a => { a.tokens = a.tokens.filter((t: string) => t !== sha(secret)) }); return
    case "delete":
      for (const f of new Set([...Object.keys(me.friends), ...Object.keys(me.reqIn), ...Object.keys(me.reqOut)])) await unfriend(s, id, f)
      await update(s, "board", noBoard, d => { d.msgs = d.msgs.filter((m: any) => m.by !== id) })
      await update(s, "feedback", noFeedback, d => { d.items = d.items.filter((m: any) => m.by !== id) })
      await s.delete("u/" + id); await s.delete("a/" + id); return
    default: throw new Oops("bad request")
  }
}

export default async (req: Request) => {
  const s = store(), url = new URL(req.url)
  try {
    if (url.pathname.startsWith("/api/steps/")) return json(await addSteps(s, req, url.pathname.slice(11)))
    if (url.pathname === "/api/frame") {
      if (req.method !== "GET") throw new Oops("method not allowed", 405)
      const r = json(await frame(s))
      r.headers.set("access-control-allow-origin", "*")
      return r
    }
    if (req.method !== "GET" && req.method !== "POST") throw new Oops("method not allowed", 405)
    const body: any = req.method === "POST" ? await req.json().catch(() => null) : {}
    if (!body) throw new Oops("bad request")
    const q = String(body.d ?? url.searchParams.get("d") ?? ""), day = DAY.test(q) ? q : new Date().toISOString().slice(0, 10)

    if (body.action === "signup" || body.action === "login") {
      const id = await (body.action === "signup" ? signup : login)(s, body)
      return json({ token: await newToken(s, id), ...(await state(s, id, day)) })
    }
    const { id, secret } = await who(s, req)
    if (body.action === "people") return json({ people: await people(s, id) })
    if (SHARED.includes(body.action)) return json(await shared(s, id, body))
    if (body.action) {
      await act(s, id, secret, body)
      return json(body.action === "logout" || body.action === "delete" ? { ok: true } : await state(s, id, day))
    }
    if (Array.isArray(body.ops) && body.ops.length <= 500) {
      const mine = body.ops.filter((o: any) => o && o.t !== "invite" && o.t !== "wave")
      if (mine.length) await edit(s, id, d => { for (const o of mine) apply(d, o) })
      const out = body.ops.filter((o: any) => o?.t === "invite" || o?.t === "wave").slice(0, 40)
      if (out.length) { const me = await load(s, id); for (const o of out) await toFriend(s, id, me?.name ?? id, o) }
    } else if (req.method === "POST") throw new Oops("bad request")
    const st = await state(s, id, day)
    return json(url.searchParams.get("v") === st.v ? { same: true } : st)
  } catch (e) {
    if (e instanceof Oops) return json({ error: e.message }, e.status)
    console.error(e)
    return json({ error: "Something went wrong saving that. Try again in a minute." }, 500)
  }
}

export const config: Config = { path: ["/api/hours", "/api/steps/*", "/api/frame"] }
