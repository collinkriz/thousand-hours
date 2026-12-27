import { getStore } from "@netlify/blobs"
import type { Config } from "@netlify/functions"

// One JSON document per person. Writes are small operations applied with an
// etag check and retry, so two phones saving at once can't erase each other.
const PEOPLE = ["emily", "erin"] // keep in step with PEOPLE in public/index.html
const DAY = /^\d{4}-\d{2}-\d{2}$/
const ID = /^[a-z0-9-]{4,40}$/
const store = () => getStore({ name: "thousand-hours", consistency: "strong" })
const json = (b: unknown, status = 200) => Response.json(b, { status, headers: { "cache-control": "no-store" } })
const blank = () => ({ entries: {} as Record<string, any>, goals: null as number[] | null, target: 1000, timer: null as any })
const int = (v: unknown, lo: number, hi: number) => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null
}

function cleanEntry(e: any) {
  const m = int(e?.m, 1, 1440)
  if (!e || !ID.test(e.id) || !DAY.test(e.d) || m === null) return null
  return {
    id: e.id, d: e.d, m,
    s: /^\d{2}:\d{2}$/.test(e.s) ? e.s : "",
    a: String(e.a ?? "").slice(0, 24),
    n: String(e.n ?? "").slice(0, 280),
    w: e.w ? 1 : 0,
  }
}

function apply(doc: ReturnType<typeof blank>, op: any) {
  switch (op.t) {
    case "put": { const e = cleanEntry(op.e); if (e) doc.entries[e.id] = e; break }
    case "del": if (ID.test(op.id)) delete doc.entries[op.id]; break
    case "start": { const s = int(op.start, 1.7e12, 4e12); if (s && !doc.timer) doc.timer = { start: s, end: 0 }; break }
    // The rest only touch the timer they were made for, so a late offline save can't stop a newer one.
    case "stop": if (doc.timer?.start === op.start) doc.timer.end = int(op.end, 0, 4e12) ?? 0; break
    case "clear": if (doc.timer?.start === op.start) doc.timer = null; break
    case "goals": {
      const g = Array.isArray(op.goals) && op.goals.length === 12 ? op.goals.map((x: unknown) => int(x, 0, 960)) : null
      if (g && g.every((x: number | null) => x !== null)) doc.goals = g as number[]
      doc.target = int(op.target, 1, 8760) ?? doc.target
    }
  }
}

async function update(s: ReturnType<typeof store>, person: string, ops: any[]) {
  for (let i = 0; i < 8; i++) {
    const cur = await s.getWithMetadata(person, { type: "json" })
    const doc = { ...blank(), ...(cur?.data ?? {}) }
    for (const op of ops) apply(doc, op)
    const { modified } = await s.setJSON(person, doc, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true })
    if (modified) return
    await new Promise(r => setTimeout(r, 40 + Math.random() * 120 * (i + 1)))
  }
  throw new Error("could not save " + person)
}

async function read(s: ReturnType<typeof store>) {
  const got = await Promise.all(PEOPLE.map(p => s.getWithMetadata(p, { type: "json" })))
  return {
    v: got.map(g => g?.etag ?? "-").join("|"),
    docs: Object.fromEntries(PEOPLE.map((p, i) => [p, { ...blank(), ...(got[i]?.data ?? {}) }])),
  }
}

export default async (req: Request) => {
  // Optional shared passcode: set HOURS_KEY in Netlify env vars to require it.
  const need = Netlify.env.get("HOURS_KEY")
  if (need && req.headers.get("x-hours-key") !== need) return json({ error: "locked" }, 401)
  const s = store()
  try {
    if (req.method === "GET") {
      const out = await read(s)
      return json(new URL(req.url).searchParams.get("v") === out.v ? { same: true } : out)
    }
    if (req.method === "POST") {
      const body = await req.json().catch(() => null)
      if (!Array.isArray(body?.ops) || body.ops.length > 500) return json({ error: "bad request" }, 400)
      for (const p of PEOPLE) {
        const ops = body.ops.filter((o: any) => o?.p === p)
        if (ops.length) await update(s, p, ops)
      }
      return json(await read(s))
    }
    return json({ error: "method not allowed" }, 405)
  } catch (e) {
    console.error(e)
    return json({ error: "storage error" }, 500)
  }
}

export const config: Config = { path: "/api/hours" }
