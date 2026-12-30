/**
 * api/keepalive.js — Vercel serverless, called daily by the cron in vercel.json.
 *
 * Supabase's free plan pauses a project after ~7 days without activity, and the
 * app only talks to Supabase while someone has it open. One tiny database read
 * a day keeps the project awake. Runs on Vercel's servers — no device involved,
 * no AI call. With RLS the anon read returns no rows, but it still hits Postgres.
 */
export default async function handler(req, res) {
  // Vercel sends this header on cron calls when CRON_SECRET is set.
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false })
  }

  const url = process.env.VITE_SUPABASE_URL
  const key = process.env.VITE_SUPABASE_ANON_KEY
  if (!url || !key) return res.status(500).json({ ok: false, error: 'Supabase env vars missing' })

  try {
    const r = await fetch(`${url}/rest/v1/user_data?select=key&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    })
    if (!r.ok) console.warn('[keepalive] supabase responded', r.status)
    return res.status(200).json({ ok: r.ok, status: r.status })
  } catch (e) {
    console.warn('[keepalive] supabase unreachable', e?.message)
    return res.status(200).json({ ok: false, error: e?.message || 'unreachable' })
  }
}
