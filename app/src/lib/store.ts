import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { env } from "./env";

export interface EventRec {
  id: string;
  slug: string;
  title: string;
  description: string;
  venue: string;
  city: string;
  startsAt: string; // ISO
  priceNgn: string; // cNGN base units (6 decimals)
  capacity: number;
  perPersonLimit: number;
  minAge: number; // 0 = no age check
  humansOnly: boolean; // require Self-verified human-backed buyers
  organizerName: string;
  payoutAddress: string;
  adminKeyHash: string;
  createdAt: string;
  /** "first-come" (default) or "fair-drop" (verified people enter, a Celo block hash draws the order). */
  mode?: "first-come" | "fair-drop";
  drop?: DropInfo;
  /** VIP door check: at the gate the guest re-proves with Self and the passport must match the buyer's. Needs humansOnly. */
  doorCheck?: boolean;
  /** Organizer's public Instagram or X account, checked by Kovenra's agent through buy. */
  organizerSocial?: { platform: "instagram" | "x"; handle: string };
  organizerCheck?: import("./agentbuy").OrganizerCheck;
  /** OFAC screening of the payout wallet, paid by Kovenra's agent through buy. */
  payoutCheck?: import("./agentbuy").WalletCheck;
  /** Developer sandbox listing: works by direct link, hidden from public lists, never counted in Kovenra's sales. */
  sandbox?: boolean;
}

/** Real events only. Sandbox listings never appear in public lists or totals. */
export const isPublic = (e: { sandbox?: boolean }) => !e.sandbox;

export interface DropInfo {
  /** Entries close at this time (ISO). */
  entryClosesAt: string;
  /** How long winners have to pay, in minutes, before remaining seats open to every entrant. */
  claimMinutes: number;
  /** The draw: the first Celo block at or after entryClosesAt + 60s. */
  drawBlock?: string;
  drawSeed?: string; // that block's hash
  drawAt?: string; // that block's timestamp (ISO); the claim window starts here
}

export interface Entry {
  eventId: string;
  nullifier: string;
  /** Public id for the entry: keccak256("kovenra:<eventId>:<nullifier>"). Lets anyone check the draw without exposing the Self nullifier. */
  entryHash: string;
  agent: string;
  at: string;
}

export type SettleStatus = "pending" | "converting" | "paid" | "direct" | "failed";

export interface TicketRec {
  id: string;
  eventId: string;
  nullifier: string; // Self human id ("0" when humansOnly is off)
  agentId: string;
  buyer: string;
  paidToken: "USDT" | "CNGN";
  paidAmount: string; // base units
  paymentTx: string;
  /** listed = handed back for face-value resale (still counts as a seat); resold = replaced by a new ticket, QR dead. */
  status: "valid" | "used" | "listed" | "resold";
  createdAt: string;
  checkedInAt?: string;
  settleStatus: SettleStatus;
  swapTx?: string;
  payoutTx?: string;
  ngnDelivered?: string;
  settleError?: string;
  /** Set while the ticket is listed for resale. */
  listing?: { seller: string; at: string; holdKey?: string; holdUntil?: number; nullifier?: string };
  /** Set whenever settleStatus moves to "converting", so a crashed settlement can be told apart from a live one and retried. */
  settleStartedAt?: string;
  /** Set on a ticket bought through resale: the seller is paid face value from Kovenra's wallet. */
  resale?: { fromTicket: string; seller: string; sellerPaidTx?: string };
  resoldTo?: string;
  resoldAt?: string;
  /** Set when the buyer paid with their wallet's Send button (see sendpay.ts). */
  sendOrder?: string;
}

export interface Rejection {
  eventId: string;
  reason: string;
  agent: string;
  at: string;
}

export interface Store {
  createEvent(e: EventRec): Promise<void>;
  getEventBySlug(slug: string): Promise<EventRec | null>;
  getEvent(id: string): Promise<EventRec | null>;
  listEvents(limit?: number): Promise<EventRec[]>;
  /** Tickets sold + live holds for this event. */
  seatsTaken(eventId: string, now: number): Promise<number>;
  /** Tickets + live holds for this human at this event. */
  humanCount(eventId: string, nullifier: string, now: number): Promise<number>;
  /** Place or refresh a hold. Returns false if it would exceed capacity or the per-person limit. */
  hold(eventId: string, nullifier: string, holdKey: string, now: number, limits: { capacity: number; perPerson: number }): Promise<boolean>;
  releaseHold(holdKey: string): Promise<void>;
  addTicket(t: TicketRec, holdKey: string): Promise<void>;
  getTicket(id: string): Promise<TicketRec | null>;
  listTickets(eventId: string): Promise<TicketRec[]>;
  ticketByPaymentTx(tx: string): Promise<TicketRec | null>;
  updateTicket(id: string, patch: Partial<TicketRec>): Promise<void>;
  /** Atomically mark a valid ticket used. Returns the ticket if this call checked it in. */
  checkIn(id: string, at: string): Promise<TicketRec | null>;
  /** Tickets ready to (re)settle: pending, failed, or stuck in "converting" past SETTLE_STALE_MS. */
  pendingSettlements(now: number): Promise<TicketRec[]>;
  /** Atomically claim a ticket for settlement (pending/failed/stale-converting -> converting). Returns null if another process already holds a live claim, or it's already settled. */
  claimSettlement(id: string, now: number): Promise<TicketRec | null>;
  logRejection(r: Rejection): Promise<void>;
  rejections(eventId: string): Promise<Rejection[]>;
  allTickets(limit?: number): Promise<TicketRec[]>;
  updateEvent(id: string, patch: Partial<EventRec>): Promise<void>;
  /** Fair drop: one entry per human. Returns false if this human already entered. */
  addEntry(e: Entry): Promise<boolean>;
  listEntries(eventId: string): Promise<Entry[]>;
  /**
   * Resale: reserve the oldest listed ticket for this buyer's hold (or the one it already
   * holds). When nullifier/perPerson are given, the claim is also checked against that human's
   * per-person limit (a listed ticket doesn't count toward it, so this must be re-checked here,
   * atomically with the claim, or two of one human's agents could each claim a different listing).
   */
  claimListing(eventId: string, holdKey: string, now: number, nullifier?: string, perPerson?: number): Promise<TicketRec | null>;
  /** Resale: retire the old ticket and write the buyer's new one, atomically. */
  completeResale(oldId: string, t: TicketRec, holdKey: string): Promise<void>;
}

/** How long a settlement may sit in "converting" before it's treated as crashed and retried. */
export const SETTLE_STALE_MS = 10 * 60_000;

/** Seats count every ticket except ones replaced through resale. */
export const countsAsSeat = (t: TicketRec) => t.status !== "resold";

export const HOLD_MS = 5 * 60 * 1000;

interface Hold {
  key: string;
  eventId: string;
  nullifier: string;
  at: number;
}

interface MemData {
  events: EventRec[];
  tickets: TicketRec[];
  holds: Hold[];
  rejections: Rejection[];
  entries: Entry[];
}

/** In-memory store, optionally persisted to a JSON file for local development. */
export class MemoryStore implements Store {
  private d: MemData = { events: [], tickets: [], holds: [], rejections: [], entries: [] };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private file?: string) {
    if (file && fs.existsSync(file)) this.d = { ...this.d, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  }

  private seats(eventId: string) {
    return this.d.tickets.filter((t) => t.eventId === eventId && countsAsSeat(t));
  }

  async updateEvent(id: string, patch: Partial<EventRec>) {
    await this.lock(() => {
      const e = this.d.events.find((x) => x.id === id);
      if (e) Object.assign(e, patch);
      this.save();
    });
  }
  async addEntry(e: Entry) {
    return this.lock(() => {
      if (this.d.entries.some((x) => x.eventId === e.eventId && x.nullifier === e.nullifier)) return false;
      this.d.entries.push(e);
      this.save();
      return true;
    });
  }
  async listEntries(eventId: string) {
    return this.d.entries.filter((e) => e.eventId === eventId);
  }
  async claimListing(eventId: string, holdKey: string, now: number, nullifier?: string, perPerson?: number) {
    return this.lock(() => {
      const listed = this.d.tickets
        .filter((t) => t.eventId === eventId && t.status === "listed" && t.listing)
        .sort((a, b) => a.listing!.at.localeCompare(b.listing!.at));
      const mine = listed.find((t) => t.listing!.holdKey === holdKey && (t.listing!.holdUntil ?? 0) > now);
      if (mine) return { ...mine };
      if (nullifier && nullifier !== "0" && perPerson != null) {
        const already =
          this.seats(eventId).filter((t) => t.nullifier === nullifier && t.status !== "listed").length +
          this.liveHolds(eventId, now).filter((h) => h.nullifier === nullifier).length +
          listed.filter((t) => t.listing!.nullifier === nullifier && (t.listing!.holdUntil ?? 0) > now).length;
        if (already >= perPerson) return null;
      }
      const pick = listed.find((t) => !t.listing!.holdUntil || t.listing!.holdUntil <= now);
      if (!pick) return null;
      pick.listing = { ...pick.listing!, holdKey, holdUntil: now + HOLD_MS, nullifier };
      this.save();
      return { ...pick };
    });
  }
  async completeResale(oldId: string, t: TicketRec, holdKey: string) {
    await this.lock(() => {
      const old = this.d.tickets.find((x) => x.id === oldId);
      if (!old || old.status !== "listed") throw new Error("listing_gone");
      if (this.d.tickets.some((x) => x.paymentTx === t.paymentTx && t.paymentTx)) throw new Error("duplicate_payment");
      old.status = "resold";
      old.resoldTo = t.id;
      old.resoldAt = t.createdAt;
      old.listing = { ...old.listing!, holdKey: undefined, holdUntil: undefined };
      this.d.holds = this.d.holds.filter((h) => h.key !== holdKey);
      this.d.tickets.push(t);
      this.save();
    });
  }

  private save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.d, null, 2));
  }

  /** Serialize mutations so concurrent requests can't both pass a limit check. */
  private lock<T>(fn: () => T): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private liveHolds(eventId: string, now: number) {
    return this.d.holds.filter((h) => h.eventId === eventId && now - h.at < HOLD_MS);
  }

  async createEvent(e: EventRec) {
    await this.lock(() => {
      if (this.d.events.some((x) => x.slug === e.slug)) throw new Error("slug_taken");
      this.d.events.push(e);
      this.save();
    });
  }
  async getEventBySlug(slug: string) {
    return this.d.events.find((e) => e.slug === slug) ?? null;
  }
  async getEvent(id: string) {
    return this.d.events.find((e) => e.id === id) ?? null;
  }
  async listEvents(limit = 50) {
    return [...this.d.events].sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(0, limit);
  }
  async seatsTaken(eventId: string, now: number) {
    return this.seats(eventId).length + this.liveHolds(eventId, now).length;
  }
  async humanCount(eventId: string, nullifier: string, now: number) {
    return (
      this.seats(eventId).filter((t) => t.nullifier === nullifier && t.status !== "listed").length +
      this.liveHolds(eventId, now).filter((h) => h.nullifier === nullifier).length
    );
  }
  async hold(eventId: string, nullifier: string, key: string, now: number, limits: { capacity: number; perPerson: number }) {
    return this.lock(() => {
      this.d.holds = this.d.holds.filter((h) => now - h.at < HOLD_MS);
      const existing = this.d.holds.find((h) => h.key === key);
      if (existing) {
        existing.at = now;
        this.save();
        return true;
      }
      const seats = this.seats(eventId).length + this.liveHolds(eventId, now).length;
      if (seats >= limits.capacity) return false;
      if (nullifier !== "0") {
        const mine =
          this.seats(eventId).filter((t) => t.nullifier === nullifier && t.status !== "listed").length +
          this.liveHolds(eventId, now).filter((h) => h.nullifier === nullifier).length;
        if (mine >= limits.perPerson) return false;
      }
      this.d.holds.push({ key, eventId, nullifier, at: now });
      this.save();
      return true;
    });
  }
  async releaseHold(key: string) {
    await this.lock(() => {
      this.d.holds = this.d.holds.filter((h) => h.key !== key);
      this.save();
    });
  }
  async addTicket(t: TicketRec, holdKey: string) {
    await this.lock(() => {
      if (this.d.tickets.some((x) => x.paymentTx === t.paymentTx && t.paymentTx)) throw new Error("duplicate_payment");
      this.d.holds = this.d.holds.filter((h) => h.key !== holdKey);
      this.d.tickets.push(t);
      this.save();
    });
  }
  async getTicket(id: string) {
    return this.d.tickets.find((t) => t.id === id) ?? null;
  }
  async listTickets(eventId: string) {
    return this.d.tickets.filter((t) => t.eventId === eventId);
  }
  async ticketByPaymentTx(tx: string) {
    return this.d.tickets.find((t) => t.paymentTx === tx) ?? null;
  }
  async updateTicket(id: string, patch: Partial<TicketRec>) {
    await this.lock(() => {
      const t = this.d.tickets.find((x) => x.id === id);
      if (t) Object.assign(t, patch);
      this.save();
    });
  }
  async checkIn(id: string, at: string) {
    return this.lock(() => {
      const t = this.d.tickets.find((x) => x.id === id);
      if (!t || t.status !== "valid") return null;
      t.status = "used";
      t.checkedInAt = at;
      this.save();
      return { ...t };
    });
  }
  async pendingSettlements(now: number) {
    return this.d.tickets.filter(
      (t) =>
        t.settleStatus === "pending" ||
        t.settleStatus === "failed" ||
        (t.settleStatus === "converting" && (!t.settleStartedAt || now - new Date(t.settleStartedAt).getTime() > SETTLE_STALE_MS)),
    );
  }
  async claimSettlement(id: string, now: number) {
    return this.lock(() => {
      const t = this.d.tickets.find((x) => x.id === id);
      if (!t) return null;
      const stale = t.settleStatus === "converting" && (!t.settleStartedAt || now - new Date(t.settleStartedAt).getTime() > SETTLE_STALE_MS);
      if (t.settleStatus !== "pending" && t.settleStatus !== "failed" && !stale) return null;
      t.settleStatus = "converting";
      t.settleStartedAt = new Date(now).toISOString();
      t.settleError = undefined;
      this.save();
      return { ...t };
    });
  }
  async logRejection(r: Rejection) {
    await this.lock(() => {
      this.d.rejections.push(r);
      if (this.d.rejections.length > 5000) this.d.rejections.shift();
      this.save();
    });
  }
  async rejections(eventId: string) {
    return this.d.rejections.filter((r) => r.eventId === eventId);
  }
  async allTickets(limit = 200) {
    return [...this.d.tickets].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
}

/** Postgres store for production (Neon / Vercel Postgres). */
export class PgStore implements Store {
  private sql: postgres.Sql;
  private ready: Promise<void>;

  constructor(url: string) {
    this.sql = postgres(url, { ssl: "require", max: 3, idle_timeout: 20 });
    this.ready = this.migrate();
  }

  private async migrate() {
    const s = this.sql;
    await s`create table if not exists events (
      id text primary key, slug text unique not null, data jsonb not null, starts_at text not null)`;
    await s`create table if not exists tickets (
      id text primary key, event_id text not null, nullifier text not null, payment_tx text,
      settle_status text not null, created_at text not null, data jsonb not null)`;
    await s`create unique index if not exists tickets_payment_tx on tickets(payment_tx) where payment_tx <> ''`;
    await s`create index if not exists tickets_event on tickets(event_id)`;
    await s`create table if not exists holds (
      key text primary key, event_id text not null, nullifier text not null, at bigint not null)`;
    await s`create table if not exists rejections (
      id bigserial primary key, event_id text not null, data jsonb not null)`;
    await s`create table if not exists entries (
      event_id text not null, nullifier text not null, data jsonb not null, primary key (event_id, nullifier))`;
  }

  async updateEvent(id: string, patch: Partial<EventRec>) {
    const s = await this.q();
    await s`update events set data = data || ${s.json(patch as never)} where id = ${id}`;
  }
  async addEntry(e: Entry) {
    const s = await this.q();
    const r = await s`insert into entries (event_id, nullifier, data) values (${e.eventId}, ${e.nullifier}, ${s.json(e as never)})
      on conflict do nothing returning event_id`;
    return r.length > 0;
  }
  async listEntries(eventId: string) {
    const s = await this.q();
    const r = await s`select data from entries where event_id = ${eventId}`;
    return r.map((x) => x.data as Entry);
  }
  async claimListing(eventId: string, holdKey: string, now: number, nullifier?: string, perPerson?: number) {
    const s = await this.q();
    return s.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${"resale:" + eventId}))`;
      const r = await tx`select data from tickets where event_id = ${eventId} and data->>'status' = 'listed'
        order by data->'listing'->>'at' asc`;
      const listed = r.map((x) => x.data as TicketRec);
      const mine = listed.find((t) => t.listing?.holdKey === holdKey && (t.listing?.holdUntil ?? 0) > now);
      if (mine) return mine;
      if (nullifier && nullifier !== "0" && perPerson != null) {
        const already = await tx`select
          (select count(*) from tickets where event_id = ${eventId} and nullifier = ${nullifier} and data->>'status' not in ('resold','listed')) +
          (select count(*) from holds where event_id = ${eventId} and nullifier = ${nullifier}) as n`;
        const claimedListings = listed.filter((t) => t.listing?.nullifier === nullifier && (t.listing?.holdUntil ?? 0) > now).length;
        if (Number(already[0].n) + claimedListings >= perPerson) return null;
      }
      const pick = listed.find((t) => !t.listing?.holdUntil || t.listing.holdUntil <= now);
      if (!pick) return null;
      const listing = { ...pick.listing!, holdKey, holdUntil: now + HOLD_MS, nullifier };
      await tx`update tickets set data = data || ${tx.json({ listing } as never)} where id = ${pick.id}`;
      return { ...pick, listing };
    }) as Promise<TicketRec | null>;
  }
  async completeResale(oldId: string, t: TicketRec, holdKey: string) {
    const s = await this.q();
    await s.begin(async (tx) => {
      const done = await tx`update tickets set data = data || ${tx.json({ status: "resold", resoldTo: t.id, resoldAt: t.createdAt } as never)}
        where id = ${oldId} and data->>'status' = 'listed' returning id`;
      if (!done.length) throw new Error("listing_gone");
      await tx`insert into tickets (id, event_id, nullifier, payment_tx, settle_status, created_at, data)
        values (${t.id}, ${t.eventId}, ${t.nullifier}, ${t.paymentTx}, ${t.settleStatus}, ${t.createdAt}, ${tx.json(t as never)})`;
      await tx`delete from holds where key = ${holdKey}`;
    });
  }

  private async q() {
    await this.ready;
    return this.sql;
  }

  async createEvent(e: EventRec) {
    const s = await this.q();
    await s`insert into events (id, slug, data, starts_at) values (${e.id}, ${e.slug}, ${s.json(e as never)}, ${e.startsAt})`;
  }
  async getEventBySlug(slug: string) {
    const s = await this.q();
    const r = await s`select data from events where slug = ${slug}`;
    return (r[0]?.data as EventRec) ?? null;
  }
  async getEvent(id: string) {
    const s = await this.q();
    const r = await s`select data from events where id = ${id}`;
    return (r[0]?.data as EventRec) ?? null;
  }
  async listEvents(limit = 50) {
    const s = await this.q();
    const r = await s`select data from events order by starts_at asc limit ${limit}`;
    return r.map((x) => x.data as EventRec);
  }
  async seatsTaken(eventId: string, now: number) {
    const s = await this.q();
    const r = await s`select
      (select count(*) from tickets where event_id = ${eventId} and data->>'status' <> 'resold') +
      (select count(*) from holds where event_id = ${eventId} and at > ${now - HOLD_MS}) as n`;
    return Number(r[0].n);
  }
  async humanCount(eventId: string, nullifier: string, now: number) {
    const s = await this.q();
    const r = await s`select
      (select count(*) from tickets where event_id = ${eventId} and nullifier = ${nullifier} and data->>'status' not in ('resold','listed')) +
      (select count(*) from holds where event_id = ${eventId} and nullifier = ${nullifier} and at > ${now - HOLD_MS}) as n`;
    return Number(r[0].n);
  }
  async hold(eventId: string, nullifier: string, key: string, now: number, limits: { capacity: number; perPerson: number }) {
    const s = await this.q();
    return s.begin(async (tx) => {
      // Serialize holds per event so two buyers can't both take the last seat.
      await tx`select pg_advisory_xact_lock(hashtext(${eventId}))`;
      await tx`delete from holds where at <= ${now - HOLD_MS}`;
      const ex = await tx`update holds set at = ${now} where key = ${key} returning key`;
      if (ex.length) return true;
      const seats = await tx`select
        (select count(*) from tickets where event_id = ${eventId} and data->>'status' <> 'resold') +
        (select count(*) from holds where event_id = ${eventId}) as n`;
      if (Number(seats[0].n) >= limits.capacity) return false;
      if (nullifier !== "0") {
        const mine = await tx`select
          (select count(*) from tickets where event_id = ${eventId} and nullifier = ${nullifier} and data->>'status' not in ('resold','listed')) +
          (select count(*) from holds where event_id = ${eventId} and nullifier = ${nullifier}) as n`;
        if (Number(mine[0].n) >= limits.perPerson) return false;
      }
      await tx`insert into holds (key, event_id, nullifier, at) values (${key}, ${eventId}, ${nullifier}, ${now})`;
      return true;
    }) as Promise<boolean>;
  }
  async releaseHold(key: string) {
    const s = await this.q();
    await s`delete from holds where key = ${key}`;
  }
  async addTicket(t: TicketRec, holdKey: string) {
    const s = await this.q();
    await s.begin(async (tx) => {
      await tx`insert into tickets (id, event_id, nullifier, payment_tx, settle_status, created_at, data)
        values (${t.id}, ${t.eventId}, ${t.nullifier}, ${t.paymentTx}, ${t.settleStatus}, ${t.createdAt}, ${tx.json(t as never)})`;
      await tx`delete from holds where key = ${holdKey}`;
    });
  }
  async getTicket(id: string) {
    const s = await this.q();
    const r = await s`select data from tickets where id = ${id}`;
    return (r[0]?.data as TicketRec) ?? null;
  }
  async listTickets(eventId: string) {
    const s = await this.q();
    const r = await s`select data from tickets where event_id = ${eventId} order by created_at`;
    return r.map((x) => x.data as TicketRec);
  }
  async ticketByPaymentTx(tx: string) {
    const s = await this.q();
    const r = await s`select data from tickets where payment_tx = ${tx}`;
    return (r[0]?.data as TicketRec) ?? null;
  }
  async updateTicket(id: string, patch: Partial<TicketRec>) {
    const s = await this.q();
    await s`update tickets set data = data || ${s.json(patch as never)},
      settle_status = coalesce(${patch.settleStatus ?? null}, settle_status) where id = ${id}`;
  }
  async checkIn(id: string, at: string) {
    const s = await this.q();
    const r = await s`update tickets set data = data || ${s.json({ status: "used", checkedInAt: at } as never)}
      where id = ${id} and data->>'status' = 'valid' returning data`;
    return (r[0]?.data as TicketRec) ?? null;
  }
  async pendingSettlements(now: number) {
    const s = await this.q();
    const staleBefore = new Date(now - SETTLE_STALE_MS).toISOString();
    const r = await s`select data from tickets where
      settle_status in ('pending','failed')
      or (settle_status = 'converting' and (data->>'settleStartedAt' is null or data->>'settleStartedAt' < ${staleBefore}))
      order by created_at limit 50`;
    return r.map((x) => x.data as TicketRec);
  }
  async claimSettlement(id: string, now: number) {
    const s = await this.q();
    const staleBefore = new Date(now - SETTLE_STALE_MS).toISOString();
    const patch = { settleStatus: "converting" as const, settleStartedAt: new Date(now).toISOString(), settleError: undefined };
    const r = await s`update tickets set data = data || ${s.json(patch as never)}, settle_status = 'converting'
      where id = ${id}
        and (
          data->>'settleStatus' in ('pending','failed')
          or (data->>'settleStatus' = 'converting' and (data->>'settleStartedAt' is null or data->>'settleStartedAt' < ${staleBefore}))
        )
      returning data`;
    return (r[0]?.data as TicketRec) ?? null;
  }
  async logRejection(r: Rejection) {
    const s = await this.q();
    await s`insert into rejections (event_id, data) values (${r.eventId}, ${s.json(r as never)})`;
  }
  async rejections(eventId: string) {
    const s = await this.q();
    const r = await s`select data from rejections where event_id = ${eventId} order by id desc limit 500`;
    return r.map((x) => x.data as Rejection);
  }
  async allTickets(limit = 200) {
    const s = await this.q();
    const r = await s`select data from tickets order by created_at desc limit ${limit}`;
    return r.map((x) => x.data as TicketRec);
  }
}

let singleton: Store | null = null;
export function getStore(): Store {
  if (!singleton) {
    singleton = env.databaseUrl
      ? new PgStore(env.databaseUrl)
      : new MemoryStore(
          // Vercel's file system is read-only except /tmp. Without a database, data there is temporary.
          process.env.VERCEL ? path.join("/tmp", "kovenra.json") : path.join(process.cwd(), ".data", "kovenra.json"),
        );
  }
  return singleton;
}
export function setStoreForTests(s: Store) {
  singleton = s;
}
