/**
 * "Klienci" in the panel: Dominika's own record of companies and private clients, their contact people,
 * cases (one inquiry or order each, with a status and a next step) and a dated history.
 * Everything here is typed in by hand or taken from a form inquiry with "Do klientów"; nothing is sent.
 * A client goes 3 years after its last change (tick.ts cleanup, privacy policy section 5).
 */
import { z } from "astro/zod";
import type { InquiryKind } from "@/lib/types";
import { getDb, nowIso, tx } from "./db";
import { fields, UserError } from "./http";
import { setInquiryHidden } from "./inquiries";
import { normalizeEmail } from "./util";

/* ---------- vocabularies ---------- */

export const CLIENT_KINDS = ["firma", "osoba"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];
export const clientKindLabel: Record<ClientKind, string> = { firma: "Firma", osoba: "Osoba prywatna" };

export const SOURCES = ["strona", "polecenie", "instagram", "od-nich", "ode-mnie", "inne"] as const;
export type Source = (typeof SOURCES)[number];
export const sourceLabel: Record<Source, string> = {
  strona: "Formularz na stronie", polecenie: "Polecenie", instagram: "Instagram", "od-nich": "Sami napisali lub zadzwonili", "ode-mnie": "Sama się odezwałam", inne: "Inne",
};

export const CASE_KINDS = ["pierniki", "warsztaty", "vouchery", "inne"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];
export const caseKindLabel: Record<CaseKind, string> = { pierniki: "Pierniki na zamówienie", warsztaty: "Warsztaty", vouchery: "Vouchery", inne: "Inne" };

export const CASE_STATUSES = ["nowa", "rozmowa", "oferta", "potwierdzona", "zrealizowana", "odpadla"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
export const caseStatusLabel: Record<CaseStatus, string> = {
  nowa: "Nowa", rozmowa: "W rozmowie", oferta: "Oferta wysłana", potwierdzona: "Potwierdzona", zrealizowana: "Zrealizowana", odpadla: "Odpadła",
};
/** Cases still under way: their next steps count as things to do */
export const isOpen = (s: CaseStatus) => s !== "zrealizowana" && s !== "odpadla";

/** Entry kinds offered in the forms; "zapytanie" and "status" are written by the app */
export const ENTRY_KINDS = ["telefon", "mail", "spotkanie", "notatka"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number] | "zapytanie" | "status";
export const entryKindLabel: Record<EntryKind, string> = {
  telefon: "Telefon", mail: "Mail", spotkanie: "Spotkanie", notatka: "Notatka", zapytanie: "Zapytanie ze strony", status: "Zmiana statusu",
};

/** What a client is, from its cases: something under way, done before, or neither */
export const CLIENT_FILTERS = ["wszyscy", "w-toku", "klienci", "pozostali"] as const;
export type ClientFilter = (typeof CLIENT_FILTERS)[number];
export const clientFilterLabel: Record<ClientFilter, string> = { wszyscy: "Wszyscy", "w-toku": "W toku", klienci: "Po realizacji", pozostali: "Pozostali" };
type ClientState = Exclude<ClientFilter, "wszyscy">;

/* ---------- rows ---------- */

export interface ClientRow {
  id: number; kind: ClientKind; name: string; city: string | null; website: string | null; nip: string | null; address: string | null;
  source: Source; notes: string | null; created_at: string; touched_at: string;
}
export interface PersonRow { id: number; client_id: number; name: string; role: string | null; email: string | null; phone: string | null; notes: string | null; created_at: string }
export interface CaseRow {
  id: number; client_id: number; title: string; kind: CaseKind; status: CaseStatus; amount: number | null; due_on: string | null; deposit_on: string | null;
  details: string | null; next_step: string | null; next_step_on: string | null; created_at: string; updated_at: string;
}
export interface EntryRow {
  id: number; client_id: number; case_id: number | null; on_day: string; kind: EntryKind; text: string; inquiry_id: number | null; created_at: string;
  /** the linked inquiry's message while it is still kept */
  inquiry_message: string | null;
}

/* ---------- days ---------- */

/** Today in Warsaw, as YYYY-MM-DD */
export const today = (now = new Date()) => now.toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
/** "2026-12-12" → "12.12.2026" */
export const dayLabel = (d: string) => d.split("-").reverse().join(".");
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T12:00:00Z`).getTime()) && new Date(`${v}T12:00:00Z`).toISOString().startsWith(v);

/** For search: lower case without Polish marks, so "lodz" and "łódź" both find "Łódź" */
export const fold = (s: string) => s.toLocaleLowerCase("pl").replace(/ł/g, "l").normalize("NFD").replace(/\p{M}/gu, "");

/** A website as a link: an address typed without http(s) gets https:// */
export const websiteHref = (w: string) => (/^https?:\/\//i.test(w) ? w : `https://${w}`);

/* ---------- forms ---------- */

const text = (max: number, what: string) => z.string().trim().max(max, `${what}: najwyżej ${max} znaków.`).transform((v) => v || null);
const day = (what: string) => z.string().trim().refine((v) => v === "" || isDay(v), `${what}: podaj poprawną datę.`).transform((v) => v || null);

const clientSchema = z.object({
  kind: z.enum(CLIENT_KINDS, "Wybierz: firma czy osoba prywatna."),
  name: text(160, "Nazwa"),
  city: text(80, "Miasto"),
  // a scheme other than http(s) is refused ("javascript:"); "firma.pl:8080" is a port, not a scheme
  website: text(200, "Strona www").refine((v) => !v || (!/\s/.test(v) && (/^https?:\/\//i.test(v) || !/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(v))), "Strona www: wpisz sam adres, np. firma.pl."),
  nip: text(20, "NIP").refine((v) => !v || /^[0-9A-Za-z \-]+$/.test(v), "NIP: same cyfry (dla firm zagranicznych także litery)."),
  address: text(300, "Adres"),
  source: z.enum(SOURCES, "Wybierz, skąd jest klient."),
  notes: text(4000, "Notatka"),
});
export type ClientInput = z.infer<typeof clientSchema>;

const personSchema = z.object({
  name: z.string().trim().min(2, "Wpisz imię i nazwisko osoby kontaktowej.").max(120, "Imię i nazwisko: najwyżej 120 znaków."),
  role: text(120, "Stanowisko"),
  email: z.string().trim().max(200).refine((v) => v === "" || fields.email.safeParse(v).success, "Wpisz poprawny adres e-mail osoby kontaktowej.")
    .transform((v) => (v ? normalizeEmail(v) : null)),
  phone: z.string().trim().refine((v) => v === "" || fields.phone.safeParse(v).success, "Wpisz poprawny numer telefonu osoby kontaktowej.").transform((v) => v || null),
  notes: text(1000, "Notatka o osobie"),
});
export type PersonInput = z.infer<typeof personSchema>;

const caseSchema = z.object({
  title: z.string().trim().min(2, "Wpisz, czego dotyczy sprawa (tytuł).").max(160, "Tytuł sprawy: najwyżej 160 znaków."),
  kind: z.enum(CASE_KINDS, "Wybierz rodzaj sprawy."),
  status: z.enum(CASE_STATUSES, "Wybierz status sprawy."),
  amount: z.string().transform((v) => v.replace(/[\s\u00a0]|zł/gi, "")).refine((v) => v === "" || /^\d{1,7}$/.test(v), "Kwota: pełne złote, bez groszy.")
    .transform((v) => (v === "" ? null : Number(v))),
  due_on: day("Termin realizacji"),
  deposit_on: day("Zadatek wpłacony"),
  details: text(4000, "Szczegóły"),
  next_step: text(300, "Następny krok"),
  next_step_on: day("Data następnego kroku"),
}).refine((c) => !c.next_step_on || !!c.next_step, "Wpisz, co jest następnym krokiem, albo usuń jego datę.");
export type CaseInput = z.infer<typeof caseSchema>;

const entrySchema = z.object({
  on_day: z.string().trim().refine(isDay, "Podaj datę wpisu."),
  kind: z.enum(ENTRY_KINDS, "Wybierz rodzaj wpisu."),
  case_id: z.string().trim().refine((v) => v === "" || /^\d+$/.test(v)).transform((v) => (v === "" ? null : Number(v))),
  text: z.string().trim().min(1, "Wpisz treść wpisu.").max(4000, "Wpis: najwyżej 4000 znaków."),
});
export type EntryInput = z.infer<typeof entrySchema>;

/** Reads `keys` (with a prefix, e.g. "p_name") from a form and checks them with `schema` */
function read<S extends z.ZodType>(schema: S, keys: readonly string[], f: FormData, prefix = ""): z.infer<S> {
  const raw = Object.fromEntries(keys.map((k) => [k, String(f.get(prefix + k) ?? "")]));
  const parsed = schema.safeParse(raw, { error: () => "Sprawdź pola formularza i spróbuj ponownie." });
  if (!parsed.success) throw new UserError(parsed.error.issues[0]?.message ?? "Sprawdź pola formularza i spróbuj ponownie.");
  return parsed.data;
}

export const clientFromForm = (f: FormData): ClientInput => read(clientSchema, ["kind", "name", "city", "website", "nip", "address", "source", "notes"], f);
export const personFromForm = (f: FormData): PersonInput => read(personSchema, ["name", "role", "email", "phone", "notes"], f, "p_");
export const caseFromForm = (f: FormData): CaseInput =>
  read(caseSchema, ["title", "kind", "status", "amount", "due_on", "deposit_on", "details", "next_step", "next_step_on"], f, "c_");
export const entryFromForm = (f: FormData): EntryInput => read(entrySchema, ["on_day", "kind", "case_id", "text"], f, "e_");
/** The person block of the "new client" form is optional: all of it empty means no person */
export const hasPerson = (f: FormData) => ["name", "role", "email", "phone", "notes"].some((k) => String(f.get(`p_${k}`) ?? "").trim());
/** Likewise the first case (kind and status always have a value, so they don't count) */
export const hasCase = (f: FormData) => ["title", "amount", "due_on", "deposit_on", "details", "next_step", "next_step_on"].some((k) => String(f.get(`c_${k}`) ?? "").trim());
/** A private client's contact block typed without a name gets the client's name, so it isn't typed twice */
export function personForNew(f: FormData): PersonInput | null {
  if (!hasPerson(f)) return null;
  if (f.get("kind") === "osoba" && !String(f.get("p_name") ?? "").trim()) f.set("p_name", String(f.get("name") ?? ""));
  return personFromForm(f);
}

/* ---------- reading ---------- */

export interface ClientListItem extends ClientRow {
  people: PersonRow[];
  open: CaseRow[];
  state: ClientState;
  /** the latest history entry's day */
  lastEntry: { on_day: string; kind: EntryKind } | null;
}

function stateOf(cases: CaseRow[]): ClientState {
  if (cases.some((c) => isOpen(c.status))) return "w-toku";
  if (cases.some((c) => c.status === "zrealizowana")) return "klienci";
  return "pozostali";
}

/** All clients, most recently changed first; `q` matches the name, city, NIP, people, addresses and phones */
export function clientList(filter: ClientFilter = "wszyscy", q = ""): { rows: ClientListItem[]; counts: Record<ClientFilter, number> } {
  const db = getDb();
  const clients = db.prepare("SELECT * FROM clients ORDER BY touched_at DESC, id DESC").all() as unknown as ClientRow[];
  const people = db.prepare("SELECT * FROM client_people ORDER BY id").all() as unknown as PersonRow[];
  const cases = db.prepare("SELECT * FROM cases ORDER BY id").all() as unknown as CaseRow[];
  const last = db.prepare(`SELECT client_id, on_day, kind FROM client_entries e
    WHERE id = (SELECT id FROM client_entries x WHERE x.client_id = e.client_id ORDER BY on_day DESC, id DESC LIMIT 1)`).all() as unknown as
    { client_id: number; on_day: string; kind: EntryKind }[];
  const lastBy = new Map(last.map((r) => [r.client_id, { on_day: r.on_day, kind: r.kind }]));
  const counts: Record<ClientFilter, number> = { wszyscy: 0, "w-toku": 0, klienci: 0, pozostali: 0 };
  const needle = fold(q.trim());
  const digits = q.replace(/\D/g, "");
  const rows: ClientListItem[] = [];
  for (const c of clients) {
    const own = cases.filter((k) => k.client_id === c.id);
    const item: ClientListItem = { ...c, people: people.filter((p) => p.client_id === c.id), open: own.filter((k) => isOpen(k.status)), state: stateOf(own), lastEntry: lastBy.get(c.id) ?? null };
    if (needle) {
      const hay = fold([c.name, c.city, c.website, c.nip, ...item.people.flatMap((p) => [p.name, p.email])].filter(Boolean).join(" "));
      const phones = [c.nip, ...item.people.map((p) => p.phone)].filter(Boolean).map((p) => p!.replace(/\D/g, ""));
      if (!hay.includes(needle) && !(digits.length >= 3 && phones.some((p) => p.includes(digits)))) continue;
    }
    counts.wszyscy++;
    counts[item.state]++;
    if (filter === "wszyscy" || filter === item.state) rows.push(item);
  }
  return { rows, counts };
}

export interface TodoItem { caseId: number; clientId: number; client: string; title: string; step: string; on: string }

/** Next steps of cases under way that have a date, soonest first */
export function todoList(): TodoItem[] {
  const rows = getDb().prepare(`SELECT k.id, k.client_id, c.name, k.title, k.status, k.next_step, k.next_step_on FROM cases k JOIN clients c ON c.id = k.client_id
    WHERE k.next_step_on IS NOT NULL AND k.next_step IS NOT NULL ORDER BY k.next_step_on, k.id`).all() as unknown as
    { id: number; client_id: number; name: string; title: string; status: CaseStatus; next_step: string; next_step_on: string }[];
  return rows.filter((r) => isOpen(r.status)).map((r) => ({ caseId: r.id, clientId: r.client_id, client: r.name, title: r.title, step: r.next_step, on: r.next_step_on }));
}

/** Next steps due today or earlier: the number next to the "Klienci" tab */
export const dueCount = (now = new Date()) => todoList().filter((t) => t.on <= today(now)).length;

export function getClient(id: number): { client: ClientRow; people: PersonRow[]; cases: CaseRow[]; entries: EntryRow[] } | undefined {
  const db = getDb();
  const client = db.prepare("SELECT * FROM clients WHERE id = ?").get(id) as unknown as ClientRow | undefined;
  if (!client) return undefined;
  return {
    client,
    people: db.prepare("SELECT * FROM client_people WHERE client_id = ? ORDER BY id").all(id) as unknown as PersonRow[],
    // under way first, then the rest; the newest first within each
    cases: (db.prepare("SELECT * FROM cases WHERE client_id = ? ORDER BY id DESC").all(id) as unknown as CaseRow[])
      .sort((a, b) => Number(isOpen(b.status)) - Number(isOpen(a.status))),
    entries: db.prepare(`SELECT e.*, i.message AS inquiry_message FROM client_entries e LEFT JOIN inquiries i ON i.id = e.inquiry_id
      WHERE e.client_id = ? ORDER BY e.on_day DESC, e.id DESC`).all(id) as unknown as EntryRow[],
  };
}

/* ---------- writing ---------- */

/** Any change under a client restarts its 3 years */
const touch = (clientId: number) => getDb().prepare("UPDATE clients SET touched_at = ? WHERE id = ?").run(nowIso(), clientId);

function mustExist(clientId: number): void {
  if (!getDb().prepare("SELECT 1 FROM clients WHERE id = ?").get(clientId)) throw new UserError("Nie ma takiego klienta (mógł zostać usunięty).", 404);
}

/** A private client without a name is called by its contact person's name */
function clientName(c: ClientInput, person: PersonInput | null): string {
  const name = c.name ?? (c.kind === "osoba" ? person?.name : null);
  if (!name || name.length < 2) throw new UserError(c.kind === "firma" ? "Wpisz nazwę firmy." : "Wpisz imię i nazwisko klienta.");
  return name;
}

function insertPerson(clientId: number, p: PersonInput): void {
  getDb().prepare("INSERT INTO client_people (client_id, name, role, email, phone, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(clientId, p.name, p.role, p.email, p.phone, p.notes, nowIso());
}

function insertCase(clientId: number, k: CaseInput): number {
  const now = nowIso();
  return Number(getDb().prepare(`INSERT INTO cases (client_id, title, kind, status, amount, due_on, deposit_on, details, next_step, next_step_on, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(clientId, k.title, k.kind, k.status, k.amount, k.due_on, k.deposit_on, k.details, k.next_step, k.next_step_on, now, now).lastInsertRowid);
}

function insertEntry(clientId: number, e: { on_day: string; kind: EntryKind; case_id: number | null; text: string; inquiry_id?: number | null }): void {
  getDb().prepare("INSERT INTO client_entries (client_id, case_id, on_day, kind, text, inquiry_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(clientId, e.case_id, e.on_day, e.kind, e.text, e.inquiry_id ?? null, nowIso());
}

/** A new client, optionally with its first contact person, first case and the inquiry it came from. Returns its id. */
export function createClient(c: ClientInput, person: PersonInput | null, kase: CaseInput | null, inquiryId?: number): number {
  const db = getDb();
  return tx(db, () => {
    const now = nowIso();
    const id = Number(db.prepare("INSERT INTO clients (kind, name, city, website, nip, address, source, notes, created_at, touched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.kind, clientName(c, person), c.city, c.website, c.nip, c.address, c.source, c.notes, now, now).lastInsertRowid);
    if (person) insertPerson(id, person);
    const caseId = kase ? insertCase(id, kase) : null;
    if (inquiryId !== undefined) attachInquiry(id, inquiryId, caseId);
    return id;
  });
}

export function updateClient(id: number, c: ClientInput): void {
  const db = getDb();
  tx(db, () => {
    mustExist(id);
    const first = db.prepare("SELECT name FROM client_people WHERE client_id = ? ORDER BY id LIMIT 1").get(id) as { name: string } | undefined;
    const name = clientName(c, first ? ({ name: first.name } as PersonInput) : null);
    db.prepare("UPDATE clients SET kind = ?, name = ?, city = ?, website = ?, nip = ?, address = ?, source = ?, notes = ?, touched_at = ? WHERE id = ?")
      .run(c.kind, name, c.city, c.website, c.nip, c.address, c.source, c.notes, nowIso(), id);
  });
}

/**
 * Deletes the client with its people, cases and history, and the form inquiries added to it, so a request
 * to erase someone's data is done in one step (mail in the mailbox and bookings are separate).
 */
export function deleteClient(id: number): boolean {
  const db = getDb();
  return tx(db, () => {
    db.prepare("DELETE FROM inquiries WHERE id IN (SELECT inquiry_id FROM client_entries WHERE client_id = ? AND inquiry_id IS NOT NULL)").run(id);
    return db.prepare("DELETE FROM clients WHERE id = ?").run(id).changes > 0;
  });
}

/** Stops unless the row belongs to this client: the panel addresses rows through the client's page */
function owned(table: "client_people" | "cases" | "client_entries", clientId: number, rowId: number, what: string): void {
  if (!Number.isInteger(rowId) || !getDb().prepare(`SELECT 1 FROM ${table} WHERE id = ? AND client_id = ?`).get(rowId, clientId)) {
    throw new UserError(`Nie znalazłam tego (${what}). Może zostało usunięte w innym oknie: odśwież stronę.`);
  }
}

export function addPerson(clientId: number, p: PersonInput): void {
  tx(getDb(), () => { mustExist(clientId); insertPerson(clientId, p); touch(clientId); });
}
export function updatePerson(clientId: number, personId: number, p: PersonInput): void {
  tx(getDb(), () => {
    owned("client_people", clientId, personId, "osoba");
    getDb().prepare("UPDATE client_people SET name = ?, role = ?, email = ?, phone = ?, notes = ? WHERE id = ?").run(p.name, p.role, p.email, p.phone, p.notes, personId);
    touch(clientId);
  });
}
export function deletePerson(clientId: number, personId: number): void {
  tx(getDb(), () => {
    owned("client_people", clientId, personId, "osoba");
    getDb().prepare("DELETE FROM client_people WHERE id = ?").run(personId);
    touch(clientId);
  });
}

export function addCase(clientId: number, k: CaseInput): void {
  tx(getDb(), () => { mustExist(clientId); insertCase(clientId, k); touch(clientId); });
}

/** Saves the "Popraw" form of a case; a changed status goes into the history */
export function updateCase(clientId: number, caseId: number, k: CaseInput): void {
  const db = getDb();
  tx(db, () => {
    owned("cases", clientId, caseId, "sprawa");
    logStatus(clientId, caseId, k.status);
    db.prepare(`UPDATE cases SET title = ?, kind = ?, status = ?, amount = ?, due_on = ?, deposit_on = ?, details = ?, next_step = ?, next_step_on = ?, updated_at = ? WHERE id = ?`)
      .run(k.title, k.kind, k.status, k.amount, k.due_on, k.deposit_on, k.details, k.next_step, k.next_step_on, nowIso(), caseId);
    touch(clientId);
  });
}

export function setCaseStatus(clientId: number, caseId: number, status: string): void {
  if (!CASE_STATUSES.includes(status as CaseStatus)) throw new UserError("Wybierz status sprawy.");
  const db = getDb();
  tx(db, () => {
    owned("cases", clientId, caseId, "sprawa");
    logStatus(clientId, caseId, status as CaseStatus);
    db.prepare("UPDATE cases SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), caseId);
    touch(clientId);
  });
}

function logStatus(clientId: number, caseId: number, to: CaseStatus): void {
  const was = (getDb().prepare("SELECT status FROM cases WHERE id = ?").get(caseId) as { status: CaseStatus }).status;
  if (was !== to) insertEntry(clientId, { on_day: today(), kind: "status", case_id: caseId, text: `${caseStatusLabel[was]} → ${caseStatusLabel[to]}` });
}

/** Its history entries stay, without the case */
export function deleteCase(clientId: number, caseId: number): void {
  tx(getDb(), () => {
    owned("cases", clientId, caseId, "sprawa");
    getDb().prepare("DELETE FROM cases WHERE id = ?").run(caseId);
    touch(clientId);
  });
}

/**
 * "Zrobione" at a case's next step: what was done goes into the history (if anything is written) and
 * the next step is replaced by the new one, or cleared.
 */
/** Returns whether an entry went into the history (only when "Co zrobiłaś" was filled in) */
export function stepDone(clientId: number, caseId: number, f: FormData): boolean {
  const done = read(z.object({ text: text(4000, "Co zrobiłaś"), kind: z.enum(ENTRY_KINDS, "Wybierz rodzaj wpisu.") }), ["text", "kind"], f, "d_");
  const next = read(z.object({ next_step: text(300, "Następny krok"), next_step_on: day("Data następnego kroku") })
    .refine((n) => !n.next_step_on || !!n.next_step, "Wpisz, co jest następnym krokiem, albo usuń jego datę."), ["next_step", "next_step_on"], f, "d_");
  const db = getDb();
  tx(db, () => {
    owned("cases", clientId, caseId, "sprawa");
    if (done.text) insertEntry(clientId, { on_day: today(), kind: done.kind, case_id: caseId, text: done.text });
    db.prepare("UPDATE cases SET next_step = ?, next_step_on = ?, updated_at = ? WHERE id = ?").run(next.next_step, next.next_step_on, nowIso(), caseId);
    touch(clientId);
  });
  return !!done.text;
}

function checkEntryCase(clientId: number, e: EntryInput): void {
  if (e.case_id !== null) owned("cases", clientId, e.case_id, "sprawa");
}

export function addEntry(clientId: number, e: EntryInput): void {
  tx(getDb(), () => { mustExist(clientId); checkEntryCase(clientId, e); insertEntry(clientId, e); touch(clientId); });
}

/** Entries the app wrote (an inquiry, a status change) keep their kind; only the text, day and case change */
export function updateEntry(clientId: number, entryId: number, e: EntryInput): void {
  const db = getDb();
  tx(db, () => {
    owned("client_entries", clientId, entryId, "wpis");
    checkEntryCase(clientId, e);
    db.prepare(`UPDATE client_entries SET on_day = ?, case_id = ?, text = ?, kind = CASE WHEN kind IN ('zapytanie', 'status') THEN kind ELSE ? END WHERE id = ?`)
      .run(e.on_day, e.case_id, e.text, e.kind, entryId);
    touch(clientId);
  });
}

export function deleteEntry(clientId: number, entryId: number): void {
  tx(getDb(), () => {
    owned("client_entries", clientId, entryId, "wpis");
    getDb().prepare("DELETE FROM client_entries WHERE id = ?").run(entryId);
    touch(clientId);
  });
}

/* ---------- from a form inquiry ---------- */

interface InquiryRow { id: number; kind: InquiryKind; name: string; email: string; phone: string | null; message: string; details: string; created_at: string }

const getInquiry = (id: number) => getDb().prepare("SELECT id, kind, name, email, phone, message, details, created_at FROM inquiries WHERE id = ?").get(id) as unknown as InquiryRow | undefined;

/** The client an inquiry was already added to */
export function inquiryClient(inquiryId: number): { id: number; name: string } | undefined {
  return getDb().prepare("SELECT c.id, c.name FROM client_entries e JOIN clients c ON c.id = e.client_id WHERE e.inquiry_id = ?").get(inquiryId) as { id: number; name: string } | undefined;
}

/** For the "Zapytania" list: inquiry id → its client */
export function inquiryClients(): Map<number, { id: number; name: string }> {
  const rows = getDb().prepare("SELECT e.inquiry_id, c.id, c.name FROM client_entries e JOIN clients c ON c.id = e.client_id WHERE e.inquiry_id IS NOT NULL").all() as
    { inquiry_id: number; id: number; name: string }[];
  return new Map(rows.map((r) => [r.inquiry_id, { id: r.id, name: r.name }]));
}

const CASE_FROM_INQUIRY: Record<InquiryKind, CaseKind> = { zamowienie: "pierniki", "warsztaty-zamkniete": "warsztaty", voucher: "vouchery", kontakt: "inne" };

/** Mail providers whose domain says nothing about the company */
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "wp.pl", "o2.pl", "onet.pl", "onet.eu", "op.pl", "interia.pl", "interia.eu", "poczta.fm", "vp.pl", "tlen.pl", "gazeta.pl",
  "poczta.onet.pl", "wp.eu", "go2.pl", "tlen.pl", "op.pl", "yahoo.com", "yahoo.pl", "outlook.com", "outlook.pl", "hotmail.com", "hotmail.pl", "live.com", "live.pl", "msn.com",
  "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com", "pm.me", "aol.com", "gmx.com", "gmx.de", "gmx.net", "int.pl", "spoko.pl", "autograf.pl", "buziaczek.pl", "zoho.com", "mail.com",
]);
const domainOf = (email: string) => email.split("@")[1]?.toLowerCase() ?? "";
const companyDomain = (email: string) => { const d = domainOf(email); return d && !FREE_MAIL.has(d) ? d : ""; };
const siteDomain = (w: string) => { try { return new URL(websiteHref(w)).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };

/** Clients this inquiry may belong to: a person with the same address, or a company with the same mail or web domain */
export function matchingClients(email: string): { id: number; name: string; why: string }[] {
  const db = getDb();
  const addr = normalizeEmail(email);
  const domain = companyDomain(addr);
  const out = new Map<number, { id: number; name: string; why: string }>();
  for (const r of db.prepare("SELECT c.id, c.name FROM client_people p JOIN clients c ON c.id = p.client_id WHERE p.email = ?").all(addr) as { id: number; name: string }[]) {
    out.set(r.id, { ...r, why: "ten sam adres e-mail" });
  }
  if (domain) {
    const people = db.prepare("SELECT c.id, c.name, p.email FROM client_people p JOIN clients c ON c.id = p.client_id WHERE p.email IS NOT NULL").all() as { id: number; name: string; email: string }[];
    for (const r of people) if (!out.has(r.id) && domainOf(r.email) === domain) out.set(r.id, { id: r.id, name: r.name, why: `adres w domenie ${domain}` });
    const sites = db.prepare("SELECT id, name, website FROM clients WHERE website IS NOT NULL").all() as { id: number; name: string; website: string }[];
    for (const r of sites) if (!out.has(r.id) && siteDomain(r.website) === domain) out.set(r.id, { id: r.id, name: r.name, why: `strona ${domain}` });
  }
  return [...out.values()];
}

/** The form details of an inquiry, as lines ("liczba sztuk: 200"), dates as on the rest of the page */
const detailLines = (r: InquiryRow) =>
  Object.entries(JSON.parse(r.details || "{}") as Record<string, string>).map(([k, v]) => `${k.replace(/_/g, " ")}: ${isDay(v) ? dayLabel(v) : v}`).join("\n");

/**
 * The public form takes any phone text ("600 700 800 po 16"); a person keeps it only if it is a number the
 * panel accepts, otherwise it goes into the person's note, so correcting that person later doesn't fail on it
 */
function inquiryPhone(r: InquiryRow): { phone: string | null; note: string | null } {
  const raw = r.phone?.trim() ?? "";
  if (!raw) return { phone: null, note: null };
  return fields.phone.safeParse(raw).success ? { phone: raw, note: null } : { phone: null, note: `telefon z formularza: ${raw}`.slice(0, 1000) };
}

/** What the "new client" form starts with when it comes from an inquiry */
export function inquiryPrefill(inquiryId: number): { inquiry: InquiryRow; values: Record<string, string> } | undefined {
  const r = getInquiry(inquiryId);
  if (!r) return undefined;
  const details = JSON.parse(r.details || "{}") as Record<string, string>;
  const domain = companyDomain(r.email);
  const kind = r.kind === "warsztaty-zamkniete" || domain ? "firma" : "osoba";
  const due = [details.data_odbioru, details.termin].find((v) => v && isDay(v)) ?? "";
  return {
    inquiry: r,
    values: {
      kind, name: kind === "osoba" ? r.name : "", website: domain, source: "strona",
      p_name: r.name, p_email: r.email, p_phone: inquiryPhone(r).phone ?? "", p_notes: inquiryPhone(r).note ?? "",
      c_title: caseTitle(r), c_kind: CASE_FROM_INQUIRY[r.kind] ?? "inne", c_status: "nowa", c_details: detailLines(r), c_due_on: due,
    },
  };
}

function caseTitle(r: InquiryRow): string {
  const month = new Date(r.created_at).toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw", month: "long", year: "numeric" });
  return `${caseKindLabel[CASE_FROM_INQUIRY[r.kind] ?? "inne"]} – ${month}`;
}

/**
 * Records the inquiry in a client's history (a link to it, not a copy: it still goes after 12 months)
 * and hides it in "Zapytania" as dealt with. Inside the caller's transaction.
 */
function attachInquiry(clientId: number, inquiryId: number, caseId: number | null): void {
  const r = getInquiry(inquiryId);
  if (!r) throw new UserError("Nie ma już tego zapytania (zapytania znikają po 12 miesiącach).");
  const linked = inquiryClient(inquiryId);
  if (linked) throw new UserError(`To zapytanie jest już u klienta: ${linked.name}.`);
  const on = new Date(r.created_at).toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
  insertEntry(clientId, { on_day: on, kind: "zapytanie", case_id: caseId, text: `Zapytanie z formularza (${caseKindLabel[CASE_FROM_INQUIRY[r.kind] ?? "inne"].toLowerCase()}) od: ${r.name}`, inquiry_id: inquiryId });
  setInquiryHidden(inquiryId, true);
}

/**
 * "Dodaj do <klient>": the inquiry becomes a new case of an existing client, and its sender one of the
 * client's people unless the address is already there.
 */
export function addInquiryToClient(clientId: number, inquiryId: number): void {
  const db = getDb();
  tx(db, () => {
    mustExist(clientId);
    const pre = inquiryPrefill(inquiryId);
    if (!pre) throw new UserError("Nie ma już tego zapytania (zapytania znikają po 12 miesiącach).");
    const v = pre.values;
    const known = db.prepare("SELECT 1 FROM client_people WHERE client_id = ? AND email = ?").get(clientId, normalizeEmail(pre.inquiry.email));
    if (!known) {
      const { phone, note } = inquiryPhone(pre.inquiry);
      insertPerson(clientId, { name: pre.inquiry.name, role: null, email: normalizeEmail(pre.inquiry.email), phone, notes: note });
    }
    const caseId = insertCase(clientId, {
      title: v.c_title, kind: v.c_kind as CaseKind, status: "nowa", amount: null, due_on: v.c_due_on || null, deposit_on: null,
      details: v.c_details || null, next_step: null, next_step_on: null,
    });
    attachInquiry(clientId, inquiryId, caseId);
    touch(clientId);
  });
}

/* ---------- export ---------- */

/** One row per contact person (a client without people gets one row), for the CSV in eksport.ts */
export function clientsCsvRows(): (string | number | null)[][] {
  const { rows } = clientList();
  const head = ["klient", "rodzaj", "miasto", "NIP", "adres", "www", "źródło", "sprawy w toku", "osoba", "stanowisko", "e-mail", "telefon", "ostatnia zmiana"];
  const body = rows.flatMap((c) => {
    const base = [c.name, clientKindLabel[c.kind], c.city, c.nip, c.address, c.website, sourceLabel[c.source], c.open.map((k) => `${k.title} (${caseStatusLabel[k.status]})`).join(", ")];
    const changed = today(new Date(c.touched_at));
    return (c.people.length ? c.people : [null]).map((p) => [...base, p?.name ?? null, p?.role ?? null, p?.email ?? null, p?.phone ?? null, changed]);
  });
  return [head, ...body];
}
