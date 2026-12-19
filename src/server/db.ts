/**
 * SQLite through Node's built-in driver: one file, one process, no service to run.
 * Migrations are appended to the list below and applied in order on start.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config";
import { emailHash } from "./util";

/** SQL, or a function for a step SQLite can't do alone; each runs once, in order, in its own transaction. */
const migrations: (string | ((conn: DatabaseSync) => void))[] = [
  `
  CREATE TABLE terms (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('draft','proposed','open','cancelled')),
    type TEXT NOT NULL CHECK (type IN ('dorosli','dzieci','wieczor')),
    title TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    venue_id TEXT NOT NULL DEFAULT 'pracownia',
    price INTEGER NOT NULL,
    price_unit TEXT NOT NULL CHECK (price_unit IN ('osoba','dziecko')),
    capacity INTEGER NOT NULL,
    cookies TEXT NOT NULL DEFAULT '6–8',
    photo TEXT NOT NULL,
    photo_alt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX terms_starts ON terms (starts_at);

  -- one row per (submission, term); a submission shares its token across the terms ticked together
  CREATE TABLE interest (
    id INTEGER PRIMARY KEY,
    token TEXT NOT NULL,
    term_id TEXT NOT NULL REFERENCES terms (id),
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT,
    people INTEGER NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL,
    notified_at TEXT,
    withdrawn_at TEXT,
    UNIQUE (term_id, email)
  );
  CREATE INDEX interest_token ON interest (token);

  CREATE TABLE bookings (
    id TEXT PRIMARY KEY,
    term_id TEXT NOT NULL REFERENCES terms (id),
    status TEXT NOT NULL CHECK (status IN ('awaiting_payment','confirmed','waitlist','cancelled')),
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    people INTEGER NOT NULL,
    guardians INTEGER,
    notes TEXT,
    payment TEXT NOT NULL CHECK (payment IN ('przelew','voucher')),
    voucher_code TEXT,
    total INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    -- transfers are due 3 days after the booking, or after a waitlist place is offered
    payment_due_at TEXT,
    paid_at TEXT,
    cancelled_at TEXT,
    reminded_at TEXT
  );
  CREATE INDEX bookings_term ON bookings (term_id, status);

  CREATE TABLE subscribers (
    email TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending','active','unsubscribed')),
    created_at TEXT NOT NULL,
    confirmed_at TEXT,
    unsubscribed_at TEXT
  );

  CREATE TABLE inquiries (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT,
    message TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL
  );

  -- every e-mail goes through here, so a mail server hiccup only delays it
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    reply_to TEXT,
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    html TEXT NOT NULL,
    headers TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    send_after TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX outbox_pending ON outbox (status, send_after);
  `,
  `
  -- Dominika gets one e-mail when an unpaid transfer booking passes its deadline
  ALTER TABLE bookings ADD COLUMN overdue_notified_at TEXT;
  `,
  `
  -- proof of the newsletter consent: keyed by a hash of the address, so it can outlive the subscriber row
  CREATE TABLE consent_log (
    id INTEGER PRIMARY KEY,
    email_hash TEXT NOT NULL,
    consent_version TEXT NOT NULL,
    subscribed_at TEXT,
    confirmed_at TEXT,
    unsubscribed_at TEXT
  );
  CREATE INDEX consent_log_email ON consent_log (email_hash);
  `,
  // subscribers who confirmed before consent_log existed get their row too (sha256 needs JS)
  (conn) => {
    const rows = conn.prepare("SELECT email, created_at, confirmed_at FROM subscribers WHERE status = 'active'").all() as unknown as
      { email: string; created_at: string; confirmed_at: string | null }[];
    const add = conn.prepare("INSERT INTO consent_log (email_hash, consent_version, subscribed_at, confirmed_at) VALUES (?, 'przed-2026-11-21', ?, ?)");
    for (const r of rows) add.run(emailHash(r.email), r.created_at, r.confirmed_at);
  },
  `
  -- visit statistics (src/server/stats.ts): daily sums only, no IP addresses, no visitor identifiers
  CREATE TABLE stats_views (
    day TEXT NOT NULL,
    path TEXT NOT NULL,
    -- '' for a step between our own pages, otherwise where the visit came from
    source TEXT NOT NULL,
    utm_source TEXT NOT NULL,
    utm_medium TEXT NOT NULL,
    utm_campaign TEXT NOT NULL,
    device TEXT NOT NULL CHECK (device IN ('telefon','komputer')),
    views INTEGER NOT NULL DEFAULT 0,
    entries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, path, source, utm_source, utm_medium, utm_campaign, device)
  ) WITHOUT ROWID;
  CREATE TABLE stats_hours (
    day TEXT NOT NULL,
    hour INTEGER NOT NULL,
    views INTEGER NOT NULL DEFAULT 0,
    entries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, hour)
  ) WITHOUT ROWID;
  CREATE TABLE stats_forms (
    day TEXT NOT NULL,
    form TEXT NOT NULL,
    page TEXT NOT NULL,
    utm_source TEXT NOT NULL,
    outcome TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, form, page, utm_source, outcome)
  ) WITHOUT ROWID;
  CREATE TABLE stats_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- per-term totals (src/server/term-stats.ts); frozen before the clean-up deletes the sign-ups behind them
  CREATE TABLE term_stats (
    term_id TEXT PRIMARY KEY,
    interest_entries INTEGER NOT NULL,
    interest_people INTEGER NOT NULL,
    booked_people INTEGER NOT NULL,
    paid_people INTEGER NOT NULL,
    revenue INTEGER NOT NULL,
    waitlist_people INTEGER NOT NULL,
    cancelled_people INTEGER NOT NULL,
    frozen INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  `,
  // inquiries handled in the panel are hidden from the default list (still deleted after 12 months)
  `
  ALTER TABLE inquiries ADD COLUMN hidden_at TEXT;
  `,
  `
  -- small facts the app keeps between runs (e.g. which backup problem was already e-mailed)
  CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- one-time links that confirm a restore from the panel (src/server/restore.ts); only a hash is kept
  CREATE TABLE restore_links (
    token_hash TEXT PRIMARY KEY,
    copy TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  `,
  // "Co nowego" in the panel (src/server/news.ts) lists rows without seen_at; it starts from this
  // upgrade, so what is already there isn't announced as new
  `
  ALTER TABLE interest ADD COLUMN seen_at TEXT;
  ALTER TABLE bookings ADD COLUMN seen_at TEXT;
  ALTER TABLE inquiries ADD COLUMN seen_at TEXT;
  ALTER TABLE subscribers ADD COLUMN seen_at TEXT;
  UPDATE interest SET seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
  UPDATE bookings SET seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
  UPDATE inquiries SET seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
  UPDATE subscribers SET seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'active';
  `,
  `
  -- "Klienci" in the panel (src/server/crm.ts): a company or a private person, typed in by Dominika.
  -- AUTOINCREMENT: an id is never given again, so a form left open on a deleted client, case, person or
  -- entry can't change a newer one that would otherwise get the same id
  -- touched_at moves with every change to the client or anything under it; the clean-up deletes a
  -- client 3 years after it (privacy policy), and the rows below go with it (ON DELETE CASCADE)
  CREATE TABLE clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('firma','osoba')),
    name TEXT NOT NULL,
    city TEXT,
    website TEXT,
    nip TEXT,
    address TEXT,
    source TEXT NOT NULL CHECK (source IN ('strona','polecenie','instagram','od-nich','ode-mnie','inne')),
    notes TEXT,
    created_at TEXT NOT NULL,
    touched_at TEXT NOT NULL
  );
  CREATE TABLE client_people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    role TEXT,
    email TEXT,
    phone TEXT,
    notes TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX client_people_client ON client_people (client_id);
  -- one inquiry or order; days are Warsaw calendar days (YYYY-MM-DD), amounts whole złoty
  CREATE TABLE cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pierniki','warsztaty','vouchery','inne')),
    status TEXT NOT NULL CHECK (status IN ('nowa','rozmowa','oferta','potwierdzona','zrealizowana','odpadla')),
    amount INTEGER,
    due_on TEXT,
    deposit_on TEXT,
    details TEXT,
    next_step TEXT,
    next_step_on TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX cases_client ON cases (client_id);
  -- the history; an entry made from a form inquiry points to it until the inquiry's own clean-up (12 months)
  CREATE TABLE client_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
    case_id INTEGER REFERENCES cases (id) ON DELETE SET NULL,
    on_day TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('telefon','mail','spotkanie','notatka','zapytanie','status')),
    text TEXT NOT NULL,
    inquiry_id INTEGER UNIQUE REFERENCES inquiries (id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX client_entries_client ON client_entries (client_id);
  CREATE INDEX client_entries_case ON client_entries (case_id);
  `,
];

/** The schema version this code expects (PRAGMA user_version after all migrations). */
export const SCHEMA_VERSION = migrations.length;

/** Brings any connection up to the current schema: the live database on start, or a copy before a restore. */
export function migrate(conn: DatabaseSync): void {
  const { user_version } = conn.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < migrations.length; v++) {
    tx(conn, () => {
      // several processes start together after a deploy: another one may have run this step while
      // this one waited for the write lock
      if ((conn.prepare("PRAGMA user_version").get() as { user_version: number }).user_version > v) return;
      const m = migrations[v];
      if (typeof m === "string") conn.exec(m);
      else m(conn);
      conn.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

let db: DatabaseSync | undefined;

export function getDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(dirname(config.databasePath), { recursive: true });
  const conn = new DatabaseSync(config.databasePath);
  conn.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
  migrate(conn);
  db = conn;
  return conn;
}

/** BEGIN IMMEDIATE takes the write lock up front, so two bookings can't both see the last seat. */
export function tx<T>(conn: DatabaseSync, fn: () => T): T {
  conn.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    conn.exec("COMMIT");
    return out;
  } catch (e) {
    conn.exec("ROLLBACK");
    throw e;
  }
}

export const nowIso = () => new Date().toISOString();
