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
  /** What the page sends to mark it, e.g. "booking:MP-1234"; "interest:4,5" for two dates ticked together */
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
    if (entry) {
      entry.links.push(link);
      entry.key += `,${r.id}`;
    } else signups.set(r.same, {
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

/** Where an entry's rows are, by the first part of its key */
const ROWS: Record<string, string> = {
  // every date in the entry by its own id, so it can be marked even if one of them is gone by then
  interest: "interest SET seen_at = $to WHERE instr(',' || $id || ',', ',' || id || ',') > 0",
  booking: "bookings SET seen_at = $to WHERE id = $id",
  inquiry: "inquiries SET seen_at = $to WHERE id = $id",
  subscriber: "subscribers SET seen_at = $to WHERE email = $id AND status = 'active'",
};

/** Moves the given entries (NewsItem.key) from one seen_at to another. One that is gone or has a different seen_at is skipped. */
function setSeen(keys: string[], from: string | null, to: string | null): void {
  const db = getDb();
  tx(db, () => {
    for (const key of keys) {
      const at = key.indexOf(":");
      const rows = Object.hasOwn(ROWS, key.slice(0, at)) ? ROWS[key.slice(0, at)] : undefined;
      if (rows) db.prepare(`UPDATE ${rows} AND seen_at IS $from`).run({ from, to, id: key.slice(at + 1) });
    }
  });
}

/**
 * The form on "Co nowego": `mark` is "all", a group or one entry's key. The page also sends every entry
 * it shows, under its group's name, so marking many never touches what came in after it was opened.
 * Returns the moment the entries were marked at. "Cofnij" sends the same again with that moment in `undo`,
 * so it only takes back what that click marked, not what was read earlier in another window.
 */
export function markSeenFromForm(f: FormData): string {
  const mark = String(f.get("mark") ?? "");
  const shown = (g: NewsGroup) => f.getAll(g).map(String);
  const keys = mark === "all" ? NEWS_GROUPS.flatMap(shown) : NEWS_GROUPS.includes(mark as NewsGroup) ? shown(mark as NewsGroup) : [mark];
  const undo = f.get("undo");
  const at = undo === null ? nowIso() : String(undo);
  if (undo === null) setSeen(keys, null, at);
  else setSeen(keys, at, null);
  return at;
}
