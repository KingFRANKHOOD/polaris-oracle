import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StellarService } from './stellar.service';
import { OracleService } from './oracle.service';
import { MarketRepository } from './market.repository';
import { MarketEvents } from './market-events';
import { AdminActivityRepository } from './admin-activity.repository';
import { fetchHermesPriceCents } from './pyth-price';
import type { WatchedMarket } from './market.types';
import type { FeedCatalogEntry } from './market-factory.service';

const SETTLE_TIMEOUT_MS = 30_000;
const RECONCILE_READ_ATTEMPTS = 3;
const RECONCILE_READ_RETRY_DELAY_MS = 750;
/**
 * `settle()` failing once used to go straight to `scheduleCancelFallback`
 * with no retry at all — fine when every failure mode was essentially
 * permanent (bad payload, wrong feed), but the on-chain Reflector
 * cross-check (see `polaris-contracts/README.md`) adds one that plausibly
 * isn't: a single missed 5-minute Reflector update cycle landing badly is
 * likely self-healing within a couple of minutes, and treating it
 * identically to a genuine permanent divergence means refunding a market
 * that would have resolved fine shortly after. A few retries, spaced out,
 * costs little (a real market's grace period is comfortably longer than
 * this whole retry budget) and gives a transient blip room to clear before
 * falling through to the cancel fallback.
 */
const SETTLE_RETRY_ATTEMPTS = 3;
const SETTLE_RETRY_DELAY_MS = 75_000;
/**
 * Confirmed live, twice, this session: a timer scheduled to fire exactly at
 * `expiry`/`grace_period_secs` (computed from this process's wall clock)
 * can beat the chain to it — the contract checks `now >= ...` against the
 * *last-closed ledger's* timestamp, which can lag real wall-clock time by
 * roughly one ledger-close interval (Stellar targets ~5s). A settle/cancel
 * fired right at that boundary gets a spurious `ExpiryNotReached`/
 * `GracePeriodNotElapsed` even though the deadline has "already" passed
 * locally — it self-heals on the next real-world second, but shows up as a
 * market stuck reporting `pending` with a confusing error until something
 * retries it. This buffer only affects *scheduled* fires right at the
 * boundary, not the "already clearly overdue" immediate-fire branches in
 * `arm()`, which don't need it.
 */
const LEDGER_LAG_BUFFER_MS = 8_000;

/**
 * Owns the in-memory timer state that drives settlement automation. The
 * contract itself is the source of truth for whether a market is actually
 * resolved — this is best-effort automation on top of it, not a second
 * source of truth. See the module doc below for the invariant that matters.
 *
 * Every failure path in `trySettle` falls through to a scheduled `cancel`
 * (never a silent stop) — the contract's permissionless `cancel` is the
 * backstop; this service just triggers it automatically so a bettor never
 * has to notice the oracle was down and call it themselves.
 */
@Injectable()
export class MarketService implements OnModuleInit {
  private readonly logger = new Logger(MarketService.name);
  private readonly settleTimers = new Map<string, NodeJS.Timeout>();
  private readonly cancelTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly repo: MarketRepository,
    private readonly stellar: StellarService,
    private readonly oracle: OracleService,
    private readonly config: ConfigService,
    private readonly events: MarketEvents,
    private readonly activity: AdminActivityRepository,
  ) {}

  onModuleInit(): void {
    for (const m of this.repo.getAll()) {
      if (m.status === 'watching' || m.status === 'pending') {
        this.arm(m);
      }
    }
  }

  list(feedId?: number): WatchedMarket[] {
    return feedId === undefined ? this.repo.getAll() : this.repo.getByFeedId(feedId);
  }

  get(contractId: string): WatchedMarket | undefined {
    return this.repo.getById(contractId);
  }

  watch(m: Omit<WatchedMarket, 'status' | 'createdAt' | 'updatedAt'>): WatchedMarket {
    const now = Date.now();
    const watched: WatchedMarket = { ...m, status: 'watching', createdAt: now, updatedAt: now };
    this.repo.upsert(watched);
    this.arm(watched);
    return watched;
  }

  /** Admin manual retry — used when auto-settlement failed and an operator wants to force another attempt. */
  async triggerSettle(contractId: string): Promise<void> {
    const m = this.repo.getById(contractId);
    if (!m) throw new Error(`unknown market ${contractId}`);
    await this.trySettle(m);
  }

  async triggerCancel(contractId: string): Promise<void> {
    const m = this.repo.getById(contractId);
    if (!m) throw new Error(`unknown market ${contractId}`);
    await this.tryCancel(m);
  }

  private arm(m: WatchedMarket): void {
    const now = Date.now();
    const expiryMs = m.expiry * 1000;
    const graceEndMs = expiryMs + m.gracePeriodSecs * 1000;

    this.clearTimers(m.contractId);

    if (now < expiryMs) {
      const timer = setTimeout(() => void this.trySettle(m), expiryMs - now + LEDGER_LAG_BUFFER_MS);
      this.settleTimers.set(m.contractId, timer);
    } else if (now < graceEndMs) {
      void this.trySettle(m);
    } else {
      void this.tryCancel(m);
    }
  }

  private scheduleCancelFallback(m: WatchedMarket): void {
    const graceEndMs = m.expiry * 1000 + m.gracePeriodSecs * 1000;
    const delay = Math.max(0, graceEndMs + LEDGER_LAG_BUFFER_MS - Date.now());
    const existing = this.cancelTimers.get(m.contractId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => void this.tryCancel(m), delay);
    this.cancelTimers.set(m.contractId, timer);
    this.logger.log(`scheduled cancel fallback for ${m.contractId} in ${Math.round(delay / 1000)}s`);
  }

  private isTerminal(status: WatchedMarket['status']): boolean {
    return status === 'settled' || status === 'cancelled';
  }

  private async trySettle(m: WatchedMarket): Promise<void> {
    if (this.isTerminal(m.status)) return;

    if (!this.oracle.isAvailable) {
      // No Lazer payload to settle with at all (no PYTH_LAZER_TOKEN
      // configured) — try the contract's Reflector-only settlement path
      // before giving up to the cancel fallback. This is a genuine second
      // settlement route, not a weaker one dressed up as equivalent: it
      // still fails closed on a stale/unavailable/disagreeing oracle, the
      // same discipline the Lazer path holds itself to. See
      // StellarService.settleViaReflector's doc comment for why this can
      // itself fail outright on an older market (deployed before this
      // function existed on the contract) — that's an expected, handled
      // case here, not a bug.
      try {
        const txHash = await this.stellar.settleViaReflector(m.contractId);
        this.persist(m, { status: 'settled', settleTxHash: txHash, lastError: undefined });
        this.logger.log(`settled ${m.contractId} via Reflector (no Lazer token configured) in tx ${txHash}`);
        return;
      } catch (err) {
        const message = (err as Error).message;
        if (await this.reconcileWithChain(m)) return;
        this.logger.warn(`Reflector-only settle failed for ${m.contractId}, falling back to cancel: ${message}`);
        this.scheduleCancelFallback(m);
        return;
      }
    }

    for (let attempt = 1; attempt <= SETTLE_RETRY_ATTEMPTS; attempt++) {
      try {
        const { payload, priceCents: lazerPriceCents } = await this.oracle.waitForUpdate(m.feedId, SETTLE_TIMEOUT_MS);
        await this.crossCheckAgainstHermes(m, lazerPriceCents);
        const txHash = await this.stellar.settle(m.contractId, payload);
        this.persist(m, { status: 'settled', settleTxHash: txHash, lastError: undefined });
        this.logger.log(`settled ${m.contractId} in tx ${txHash}`);
        return;
      } catch (err) {
        const message = (err as Error).message;
        if (await this.reconcileWithChain(m)) return;
        if (attempt < SETTLE_RETRY_ATTEMPTS) {
          this.logger.warn(
            `settle attempt ${attempt}/${SETTLE_RETRY_ATTEMPTS} failed for ${m.contractId}, retrying in ${SETTLE_RETRY_DELAY_MS / 1000}s: ${message}`,
          );
          await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_DELAY_MS));
          continue;
        }
        this.logger.error(`settle failed for ${m.contractId} after ${SETTLE_RETRY_ATTEMPTS} attempts: ${message}`);
        this.persist(m, { status: 'pending', lastError: message });
        this.scheduleCancelFallback(m);
      }
    }
  }

  private async tryCancel(m: WatchedMarket): Promise<void> {
    const current = this.repo.getById(m.contractId) ?? m;
    if (this.isTerminal(current.status)) return;

    try {
      const txHash = await this.stellar.cancel(m.contractId);
      this.persist(m, { status: 'cancelled', settleTxHash: txHash, lastError: undefined });
      this.logger.log(`cancelled ${m.contractId} in tx ${txHash}`);
    } catch (err) {
      const message = (err as Error).message;
      if (await this.reconcileWithChain(m)) return;
      // Cancel is permissionless and idempotent-safe on-chain (a second
      // call after it's already Cancelled/Resolved just errors) — that case
      // is exactly what reconcileWithChain catches above. Anything else,
      // log and leave status as-is; an admin can retry via /markets/:id/cancel.
      this.logger.error(`cancel failed for ${m.contractId}: ${message}`);
      this.persist(m, { status: 'pending', lastError: message });
    }
  }

  /**
   * Defense-in-depth on top of the on-chain signature verification, not a
   * replacement for it: before trusting the Lazer-signed price enough to
   * submit it, cross-check it against Hermes' independently-fetched
   * current price for the same feed (see `settleOracleToleranceBps`'s doc
   * comment in `configuration.ts` for what this does and doesn't catch).
   *
   * Throwing here is deliberately just an ordinary settle failure as far
   * as the caller's existing catch block is concerned — nothing was
   * submitted yet, so `reconcileWithChain`'s fresh on-chain read correctly
   * finds the market still `Open` and falls through to
   * `persist(pending) + scheduleCancelFallback`, the same backstop path
   * every other settle failure already takes. No special-casing needed.
   *
   * Never blocks settlement on its own unavailability: a feed missing from
   * the catalog, no parsed Lazer price, or a failed/timed-out Hermes fetch
   * all just skip the check and let settlement proceed on the signature
   * alone — this must never become a new way for a healthy settlement to
   * silently stall.
   */
  private async crossCheckAgainstHermes(m: WatchedMarket, lazerPriceCents: bigint | undefined): Promise<void> {
    if (lazerPriceCents === undefined) {
      this.recordCheck(m.contractId, { outcome: 'skipped', reason: 'no parsed Lazer price' });
      return;
    }
    const catalog = this.config.get<FeedCatalogEntry[]>('feedCatalog') ?? [];
    const entry = catalog.find((e) => e.feedId === m.feedId);
    if (!entry) {
      this.recordCheck(m.contractId, { outcome: 'skipped', reason: 'feed not in catalog' });
      return;
    }

    let hermesPriceCents: bigint;
    try {
      hermesPriceCents = await fetchHermesPriceCents(this.config.get<string>('pythHermesUrl')!, entry.hermesFeedId);
    } catch (err) {
      const message = (err as Error).message;
      this.logger.warn(`oracle cross-check skipped for ${m.contractId} (Hermes lookup failed): ${message}`);
      this.recordCheck(m.contractId, { outcome: 'skipped', reason: `Hermes lookup failed: ${message}` });
      return;
    }

    const diff = lazerPriceCents > hermesPriceCents ? lazerPriceCents - hermesPriceCents : hermesPriceCents - lazerPriceCents;
    // A real Hermes price of exactly 0 cents is invalid data, not a valid
    // comparison point — treat it as maximal divergence rather than divide
    // by zero.
    const bps = hermesPriceCents === 0n ? 10_000n : (diff * 10_000n) / hermesPriceCents;
    const toleranceBps = BigInt(this.config.get<number>('settleOracleToleranceBps')!);
    const divergenceBps = Number(bps);

    if (bps > toleranceBps) {
      this.recordCheck(m.contractId, {
        outcome: 'failed',
        lazerPriceCents,
        hermesPriceCents,
        divergenceBps,
        reason: `diverge ${bps}bps > tolerance ${toleranceBps}bps`,
      });
      throw new Error(
        `oracle cross-check failed: Lazer ${lazerPriceCents}c vs Hermes ${hermesPriceCents}c diverge ${bps}bps > tolerance ${toleranceBps}bps`,
      );
    }
    this.recordCheck(m.contractId, { outcome: 'ok', lazerPriceCents, hermesPriceCents, divergenceBps });
    this.logger.log(
      `oracle cross-check ok for ${m.contractId}: Lazer ${lazerPriceCents}c vs Hermes ${hermesPriceCents}c (${bps}bps)`,
    );
  }

  /** Best-effort admin-dashboard logging for the cross-check above — see AdminActivityRepository's doc comment: a read-side cache, never allowed to affect the actual settle path. */
  private recordCheck(
    marketContractId: string,
    check: {
      outcome: 'ok' | 'skipped' | 'failed';
      lazerPriceCents?: bigint;
      hermesPriceCents?: bigint;
      divergenceBps?: number;
      reason?: string;
    },
  ): void {
    try {
      this.activity.recordSettlementCheck({
        marketContractId,
        lazerPriceCents: check.lazerPriceCents,
        hermesPriceCents: check.hermesPriceCents,
        divergenceBps: check.divergenceBps,
        outcome: check.outcome,
        reason: check.reason,
      });
    } catch (err) {
      this.logger.warn(`failed to record admin-activity settlement_check for ${marketContractId}: ${(err as Error).message}`);
    }
  }

  /**
   * A `settle`/`cancel` call can fail locally (crash, network blip) *after*
   * the on-chain transaction already succeeded — the call that later
   * re-attempts it then fails too, but with a misleading "AlreadyFinalized"
   * error, and without this check that failure would get persisted as
   * `status: 'pending'` forever. This is purely a tracking-DB correctness
   * fix, not a funds-safety one: the contract itself was never at risk
   * either way, only what this service *reports* about it. Before
   * recording a failure as real, check whether the market is actually
   * already finalized on-chain and, if so, sync local status to match
   * instead. Returns true if it reconciled (caller should stop, not persist
   * a failure).
   *
   * The read itself gets a few retries: confirmed live against testnet that
   * a single transient RPC hiccup on this read alone was enough to make a
   * *correctly finalized* market get stuck reporting `pending` with a stale
   * error forever — `tryCancel`/`trySettle` never auto-retry, so this read
   * silently failing was the only thing standing between "already handled"
   * and "permanently looks broken." A few retries costs at most ~1.5s on the
   * rare path where the first read fails; it doesn't touch the fast path.
   */
  private async reconcileWithChain(m: WatchedMarket): Promise<boolean> {
    let state;
    let lastReadError: unknown;
    for (let attempt = 1; attempt <= RECONCILE_READ_ATTEMPTS; attempt++) {
      try {
        state = await this.stellar.getMarketState(m.contractId);
        break;
      } catch (err) {
        lastReadError = err;
        if (attempt < RECONCILE_READ_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, RECONCILE_READ_RETRY_DELAY_MS));
        }
      }
    }
    if (!state) {
      this.logger.warn(
        `reconcileWithChain: couldn't read ${m.contractId}'s on-chain state after ${RECONCILE_READ_ATTEMPTS} attempts (${(lastReadError as Error)?.message}) — can't tell if it's already finalized`,
      );
      return false; // can't tell — fall through to the normal failure path
    }
    if (state.status === 'ResolvedYes' || state.status === 'ResolvedNo') {
      this.persist(m, { status: 'settled', lastError: undefined });
      this.logger.warn(`${m.contractId} was already settled on-chain — reconciled local status`);
      return true;
    }
    if (state.status === 'Cancelled') {
      this.persist(m, { status: 'cancelled', lastError: undefined });
      this.logger.warn(`${m.contractId} was already cancelled on-chain — reconciled local status`);
      return true;
    }
    return false;
  }

  private persist(m: WatchedMarket, patch: Partial<WatchedMarket>): void {
    const wasTerminal = this.isTerminal(m.status);
    const updated: WatchedMarket = { ...m, ...patch, updatedAt: Date.now() };
    this.repo.upsert(updated);
    Object.assign(m, updated);
    // Only on the actual transition into a terminal state — not on every
    // persist() touching an already-terminal market — so MarketFactoryService
    // (listening for this to roll a successor) doesn't attempt one twice.
    if (!wasTerminal && this.isTerminal(updated.status)) {
      this.events.emit('finalized', updated);
    }
  }

  private clearTimers(contractId: string): void {
    const s = this.settleTimers.get(contractId);
    if (s) clearTimeout(s);
    const c = this.cancelTimers.get(contractId);
    if (c) clearTimeout(c);
  }
}
