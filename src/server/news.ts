/**
 * "Co nowego" in the panel: sign-ups, inquiries and confirmed newsletter addresses that came in since
 * Dominika last clicked "Oznacz jako przeczytane". One point in time (app_state) says what she has seen.
 * Opening a page never moves it: the panel has one shared password, so someone else's visit, or a
 * reload, must not clear what she hasn't read.
 */
import { termDate } from "@/lib/format";
import type { BookingStatus, InquiryKind } from "@/lib/types";
import { getDb, nowIso } from "./db";
import { inquiryKindLabel } from "./inquiries";

/** Written by the migration that added this, so what came before it isn't announced as new. */
const KEY = "news_seen_until";

export interface NewsItem {
  at: string;
  who: string;
  /** Before the links, e.g. "pasuje" */
  what?: string;
  links: { href: string; label: string }[];
}

export interface News {
  signups: NewsItem[];
  inquiries: NewsItem[];
  subscribers: NewsItem[];
  /** The newest entry above ("" when there is none): marking as read goes up to here, so later ones stay new */
  until: string;
}

const seenUntil = () => (getDb().prepare("SELECT value FROM app_state WHERE key = ?").get(KEY) as { value: string } | undefined)?.value ?? "";

/** For the "nowe" pills on the lists: is this time after what she has marked as read? */
export function newCheck(): (at: string | null) => boolean {
  const seen = seenUntil();
  return (at) => !!at && at > seen;
}

/** No-break spaces, so a date or "2 os." never splits at a line end on a phone */
const glue = (s: string) => s.replace(/ /g, "\u00a0");

interface SignupRow { key: string; at: string; name: string; people: number; status: BookingStatus | null; term_id: string; title: string; starts_at: string }

export function panelNews(): News {
  const db = getDb();
  const seen = seenUntil();

  // a date pick is one entry however many dates were ticked together (they share the token);
  // bookings she typed in herself are no news to her
  const rows = db.prepare(`
    SELECT i.token AS key, i.created_at AS at, i.name, i.people, NULL AS status, t.id AS term_id, t.title, t.starts_at
      FROM interest i JOIN terms t ON t.id = i.term_id WHERE i.withdrawn_at IS NULL AND i.created_at > $seen
    UNION ALL
    SELECT b.id, b.created_at, b.name, b.people, b.status, t.id, t.title, t.starts_at
      FROM bookings b JOIN terms t ON t.id = b.term_id WHERE b.status != 'cancelled' AND b.by_panel = 0 AND b.created_at > $seen
    ORDER BY at DESC, starts_at`).all({ seen }) as unknown as SignupRow[];
  const byKey = new Map<string, NewsItem>();
  for (const r of rows) {
    const link = { href: `/panel/termin/${r.term_id}`, label: `${r.title}, ${glue(termDate(r.starts_at))}` };
    const entry = byKey.get(r.key);
    if (entry) entry.links.push(link);
    else byKey.set(r.key, { at: r.at, who: `${r.name}, ${glue(`${r.people} os.`)}`, what: !r.status ? "pasuje" : r.status === "waitlist" ? "lista rezerwowa" : "rezerwacja", links: [link] });
  }
  const signups = [...byKey.values()];

  const inquiries = (db.prepare("SELECT kind, name, created_at FROM inquiries WHERE hidden_at IS NULL AND created_at > ? ORDER BY created_at DESC")
    .all(seen) as unknown as { kind: InquiryKind; name: string; created_at: string }[])
    .map((r): NewsItem => ({ at: r.created_at, who: r.name, links: [{ href: "/panel/zapytania", label: inquiryKindLabel[r.kind] ?? r.kind }] }));

  // an address is on the list once its owner confirms it, so that is when it is new
  const subscribers = (db.prepare("SELECT email, confirmed_at FROM subscribers WHERE status = 'active' AND confirmed_at > ? ORDER BY confirmed_at DESC")
    .all(seen) as unknown as { email: string; confirmed_at: string }[])
    .map((r): NewsItem => ({ at: r.confirmed_at, who: r.email, links: [] }));

  const until = [signups, inquiries, subscribers].map((l) => l[0]?.at ?? "").reduce((a, b) => (a > b ? a : b));
  return { signups, inquiries, subscribers, until };
}

/** Marks everything up to `until` (News.until of the page she was looking at) as read. False when it isn't a time. */
export function markNewsSeen(until: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(until)) return false;
  // never into the future, and never back when the click comes from a page opened earlier
  const now = nowIso();
  getDb().prepare("INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = MAX(value, excluded.value)").run(KEY, until < now ? until : now);
  return true;
}
