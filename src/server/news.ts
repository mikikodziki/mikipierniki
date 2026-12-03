/**
 * "Co nowego", the panel's first page: sign-ups, inquiries and confirmed newsletter addresses that
 * Dominika hasn't marked as read (seen_at is empty). Opening a page never marks anything: the panel has
 * one shared password, so someone else's visit, or a reload, must not clear what she hasn't read.
 */
import { termDate } from "@/lib/format";
import type { BookingStatus, InquiryKind } from "@/lib/types";
import { getDb, nowIso, tx } from "./db";
import { inquiryKindLabel } from "./inquiries";

export interface NewsItem {
  /** What markSeen takes, e.g. "booking:MP-1234" */
  key: string;
  at: string;
  who: string;
  /** Before the links, e.g. "pasuje" */
  what?: string;
  links: { href: string; label: string }[];
  /** An inquiry's message */
  text?: string;
}

export const NEWS_GROUPS = ["signups", "inquiries", "subscribers"] as const;
export type NewsGroup = (typeof NEWS_GROUPS)[number];
export type News = Record<NewsGroup, NewsItem[]>;

/** No-break spaces, so a date or "2 os." never splits at a line end on a phone */
const glue = (s: string) => s.replace(/ /g, " ");

interface SignupRow { kind: "interest" | "booking"; id: string | number; same: string; at: string; name: string; people: number; status: BookingStatus | null; term_id: string; title: string; starts_at: string }

/** Everything unread, newest first. */
export function panelNews(): News {
  const db = getDb();

  // a date pick is one entry however many dates were ticked together (they share the token)
  const rows = db.prepare(`
    SELECT 'interest' AS kind, i.id, i.token AS same, i.created_at AS at, i.name, i.people, NULL AS status, t.id AS term_id, t.title, t.starts_at
      FROM interest i JOIN terms t ON t.id = i.term_id WHERE i.withdrawn_at IS NULL AND i.seen_at IS NULL
    UNION ALL
    SELECT 'booking', b.id, b.id, b.created_at, b.name, b.people, b.status, t.id, t.title, t.starts_at
      FROM bookings b JOIN terms t ON t.id = b.term_id WHERE b.status != 'cancelled' AND b.seen_at IS NULL
    ORDER BY at DESC, starts_at`).all() as unknown as SignupRow[];
  const signups = new Map<string, NewsItem>();
  for (const r of rows) {
    const link = { href: `/panel/termin/${r.term_id}`, label: `${r.title}, ${glue(termDate(r.starts_at))}` };
    const entry = signups.get(r.same);
    if (entry) entry.links.push(link);
    else signups.set(r.same, {
      key: `${r.kind}:${r.id}`, at: r.at, who: `${r.name}, ${glue(`${r.people} os.`)}`,
      what: !r.status ? "pasuje" : r.status === "waitlist" ? "lista rezerwowa" : "rezerwacja", links: [link],
    });
  }

  const inquiries = (db.prepare("SELECT id, kind, name, message, created_at FROM inquiries WHERE hidden_at IS NULL AND seen_at IS NULL ORDER BY created_at DESC")
    .all() as unknown as { id: number; kind: InquiryKind; name: string; message: string; created_at: string }[])
    .map((r): NewsItem => ({ key: `inquiry:${r.id}`, at: r.created_at, who: r.name, links: [{ href: `/panel/zapytania#z${r.id}`, label: inquiryKindLabel[r.kind] ?? r.kind }], text: r.message }));

  // an address is on the list once its owner confirms it, so that is when it is new
  const subscribers = (db.prepare("SELECT email, confirmed_at FROM subscribers WHERE status = 'active' AND seen_at IS NULL ORDER BY confirmed_at DESC")
    .all() as unknown as { email: string; confirmed_at: string }[])
    .map((r): NewsItem => ({ key: `subscriber:${r.email}`, at: r.confirmed_at, who: r.email, links: [] }));

  return { signups: [...signups.values()], inquiries, subscribers };
}

export const newsCount = (n: News) => NEWS_GROUPS.reduce((sum, g) => sum + n[g].length, 0);

const MARK: Record<string, string> = {
  // all the dates ticked together, since they are one entry
  interest: "UPDATE interest SET seen_at = $now WHERE token = (SELECT token FROM interest WHERE id = $id) AND seen_at IS NULL",
  booking: "UPDATE bookings SET seen_at = $now WHERE id = $id AND seen_at IS NULL",
  inquiry: "UPDATE inquiries SET seen_at = $now WHERE id = $id AND seen_at IS NULL",
  subscriber: "UPDATE subscribers SET seen_at = $now WHERE email = $id AND status = 'active' AND seen_at IS NULL",
};

/** Marks the given entries (NewsItem.key) as read. One that is gone or already read is simply skipped. */
export function markSeen(keys: string[]): void {
  const db = getDb();
  const now = nowIso();
  tx(db, () => {
    for (const key of keys) {
      const at = key.indexOf(":");
      const sql = Object.hasOwn(MARK, key.slice(0, at)) ? MARK[key.slice(0, at)] : undefined;
      if (sql) db.prepare(sql).run({ now, id: key.slice(at + 1) });
    }
  });
}

/**
 * The form on "Co nowego": `mark` is "all", a group or one entry's key. The page also sends every entry
 * it shows, under its group's name, so marking many never touches what came in after it was opened.
 */
export function markSeenFromForm(f: FormData): void {
  const mark = String(f.get("mark") ?? "");
  const shown = (g: NewsGroup) => f.getAll(g).map(String);
  markSeen(mark === "all" ? NEWS_GROUPS.flatMap(shown) : NEWS_GROUPS.includes(mark as NewsGroup) ? shown(mark as NewsGroup) : [mark]);
}
