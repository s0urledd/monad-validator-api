// src/staking-routes.js - Staking & Delegation API Routes (Cosmos-inspired)
import { Router } from "express";
import { ethers } from "ethers";
import {
  getValidatorOnChain,
  getDelegatorInfo,
  getAllDelegations,
  getDelegatorsPage,
  getEpochInfo,
  getLivePool,
  getProposer,
} from "./staking.js";
import { getSetInfo } from "./status-sync.js";
import {
  getValidatorById,
  getAllValidators,
  getValidatorCount,
  getMeasuredBlockTime,
  getStakingEvents,
  getValidatorEpochRewards,
  getIndexerStats,
  getStakeFlowRows,
  getEpochBlockRewards,
  getBlocksProposedTotals,
  getBlocksPerEpoch,
} from "./db.js";
import {
  fanoutLimit,
  fanoutGate,
  deadline,
  parseId,
  parseLimit,
  parseNonNegativeInt,
  isHexAddress,
  internalError,
  upstreamError,
} from "./guards.js";

const router = Router();

// ---------- Helpers ----------
function toMON(wei) {
  return parseFloat(parseFloat(ethers.formatEther(BigInt(wei))).toFixed(2));
}

// ---------- APR ----------
// Docs: a fixed REWARD of 18 MON per block, and 50,000 blocks per epoch at
// roughly 4h12m, which implies ~0.3024s per block.
const BLOCK_REWARD_MON = 18;
const ASSUMED_BLOCK_TIME_S = 0.3024;
const SECONDS_PER_YEAR = 365.25 * 24 * 3600;

function aprFrom(blockTimeSeconds, bondedTokens) {
  if (!blockTimeSeconds || !bondedTokens || bondedTokens <= 0) return null;
  const blocksPerYear = SECONDS_PER_YEAR / blockTimeSeconds;
  return parseFloat(((blocksPerYear * BLOCK_REWARD_MON) / bondedTokens * 100).toFixed(2));
}

// ---------- Epoch ----------

// GET /monad-api/staking/epoch
router.get("/epoch", async (req, res) => {
  try {
    const epoch = await getEpochInfo();

    res.json({
      success: true,
      epoch: epoch.epoch,
      in_delay_period: epoch.in_delay_period,
    });
  } catch (err) {
    upstreamError(req, res, err, "Failed to query epoch info");
  }
});

// ---------- Pool ----------

// GET /monad-api/staking/pool
router.get("/pool", async (req, res) => {
  try {
    const [pool, epoch] = await Promise.all([
      getLivePool(),
      getEpochInfo().catch(() => null),
    ]);

    const { consensus_validators, execution_validators, ...poolData } = pool;

    // Rewards only go to active consensus validators, so bonded_tokens is the denominator.
    // Two figures are published rather than one: a hardcoded block time is the classic way
    // to be silently wrong about yield, so the assumed and the measured values are both
    // returned along with every input, and the number stays auditable.
    const measuredBlockTime = getMeasuredBlockTime();
    const estimated_apr = aprFrom(ASSUMED_BLOCK_TIME_S, poolData.bonded_tokens);
    const calculated_apr = aprFrom(measuredBlockTime, poolData.bonded_tokens);

    res.json({
      success: true,
      ...poolData,
      apr: calculated_apr ?? estimated_apr,
      estimated_apr,
      calculated_apr,
      apr_inputs: {
        block_reward: BLOCK_REWARD_MON,
        assumed_block_time: ASSUMED_BLOCK_TIME_S,
        measured_block_time: measuredBlockTime
          ? parseFloat(measuredBlockTime.toFixed(4))
          : null,
        blocks_per_year: Math.round(
          SECONDS_PER_YEAR / (measuredBlockTime || ASSUMED_BLOCK_TIME_S)
        ),
        bonded_tokens: poolData.bonded_tokens,
        note: "Commission applies to inflation rewards only; priority fees currently go entirely to the validator.",
      },
      total_validators: getValidatorCount(),
      active_validators: consensus_validators,
      ...(epoch && { epoch: epoch.epoch, in_delay_period: epoch.in_delay_period }),
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// ---------- Events ----------

const EVENT_TYPES = [
  "Delegate",
  "Undelegate",
  "Withdraw",
  "ClaimRewards",
  "CommissionChanged",
  "ValidatorCreated",
  "ValidatorStatusChanged",
  "EpochChanged",
];

function formatEvent(e) {
  let extra = null;
  try {
    extra = e.extra ? JSON.parse(e.extra) : null;
  } catch {
    // keep null on malformed extra rather than failing the whole response
  }

  return {
    block_number: e.block_number,
    tx_hash: e.tx_hash,
    event_type: e.event_type,
    validator_id: e.validator_id,
    address: e.address,
    amount: e.amount_wei ? toMON(e.amount_wei) : null,
    epoch: e.epoch,
    timestamp: e.block_ts,
    utc: e.block_ts ? new Date(e.block_ts * 1000).toISOString() : null,
    ...(extra && { details: extra }),
  };
}

// GET /monad-api/staking/events
router.get("/events", (req, res) => {
  try {
    const eventType = req.query.type;
    if (eventType && !EVENT_TYPES.includes(eventType)) {
      return res.status(400).json({
        success: false,
        error: "Invalid event type",
        hint: `Use one of: ${EVENT_TYPES.join(", ")}`,
      });
    }

    const address = req.query.address;
    if (address && !isHexAddress(address)) {
      return res.status(400).json({
        success: false,
        error: "Invalid address",
        hint: "Pass a 0x-prefixed 20-byte hex address",
      });
    }

    const events = getStakingEvents({
      eventType,
      address: address || undefined,
      limit: parseLimit(req.query.limit, 50, 500),
    });

    res.json({
      success: true,
      indexer: getIndexerStats(),
      count: events.length,
      events: events.map(formatEvent),
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// GET /monad-api/staking/validator/:valId/events
router.get("/validator/:valId/events", (req, res) => {
  try {
    const valId = parseId(req.params.valId);
    if (valId === null) {
      return res.status(400).json({ success: false, error: "Invalid validator ID" });
    }

    const eventType = req.query.type;
    if (eventType && !EVENT_TYPES.includes(eventType)) {
      return res.status(400).json({
        success: false,
        error: "Invalid event type",
        hint: `Use one of: ${EVENT_TYPES.join(", ")}`,
      });
    }

    const events = getStakingEvents({
      validatorId: valId,
      eventType,
      limit: parseLimit(req.query.limit, 50, 500),
    });

    res.json({
      success: true,
      validator_id: valId,
      indexer: getIndexerStats(),
      count: events.length,
      events: events.map(formatEvent),
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// GET /monad-api/staking/validator/:valId/rewards
// ValidatorRewarded carries the delegators' share of a block reward, not the
// whole reward: the amount is reward x (1 - commission). The gross figure and
// the validator's commission are therefore derived, using the block reward
// observed for that epoch rather than a constant, since it has changed over
// the chain's life (0, then 25, then 18 MON on mainnet).
const monToWei = (mon) => BigInt(Math.round(mon * 1e6)) * 10n ** 12n;

function epochRewardView(r, blockReward) {
  const base = {
    epoch: r.epoch,
    first_block: r.first_block,
    last_block: r.last_block,
  };
  if (r.block_count === null) {
    // Indexed before block and external rewards were told apart, and not yet
    // rebuilt from an archive. The total is right; the split is unknown.
    return { ...base, split_known: false, reward_events: r.event_count, total_rewards: toMON(r.reward_wei) };
  }
  const delegator = BigInt(r.block_reward_wei);
  const gross = blockReward == null ? null : BigInt(r.block_count) * monToWei(blockReward);
  return {
    ...base,
    split_known: true,
    blocks_proposed: r.block_count,
    block_reward: blockReward,
    gross_rewards: gross === null ? null : toMON(gross),
    delegator_rewards: toMON(delegator),
    commission_rewards: gross === null ? null : toMON(gross - delegator),
    external_rewards: toMON(r.external_wei),
    external_reward_count: r.external_count,
  };
}

// GET /monad-api/staking/validator/:valId/rewards
router.get("/validator/:valId/rewards", (req, res) => {
  try {
    const valId = parseId(req.params.valId);
    if (valId === null) {
      return res.status(400).json({ success: false, error: "Invalid validator ID" });
    }

    const rows = getValidatorEpochRewards(valId, parseLimit(req.query.limit, 100, 500));
    const rewardByEpoch = getEpochBlockRewards(rows.map((r) => r.epoch));
    const epochs = rows.map((r) => epochRewardView(r, rewardByEpoch.get(r.epoch)));

    const totals = { blocks: 0, gross: 0n, delegator: 0n, external: 0n, externalCount: 0 };
    for (const r of rows) {
      if (r.block_count === null) continue;
      totals.blocks += r.block_count;
      totals.delegator += BigInt(r.block_reward_wei);
      totals.external += BigInt(r.external_wei);
      totals.externalCount += r.external_count;
      const reward = rewardByEpoch.get(r.epoch);
      if (reward != null) totals.gross += BigInt(r.block_count) * monToWei(reward);
    }
    const allTime = getBlocksProposedTotals().find((t) => t.validator_id === valId) || null;

    res.json({
      success: true,
      validator_id: valId,
      indexer: getIndexerStats(),
      epochs_covered: rows.length,
      epochs_split_unknown: rows.filter((r) => r.block_count === null).length,
      blocks_proposed: totals.blocks,
      gross_rewards: toMON(totals.gross),
      delegator_rewards: toMON(totals.delegator),
      commission_rewards: toMON(totals.gross - totals.delegator),
      external_rewards: toMON(totals.external),
      external_reward_count: totals.externalCount,
      derived: ["gross_rewards", "commission_rewards"],
      all_time: allTime && {
        blocks_proposed: allTime.blocks,
        first_epoch: allTime.first_epoch,
        last_epoch: allTime.last_epoch,
      },
      epochs,
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// GET /monad-api/staking/blocks
// Blocks proposed per validator, from the block reward each block pays its
// proposer. These are finalized blocks: a round that timed out produced no
// block and appears nowhere here, which is why this is not an uptime figure.
router.get("/blocks", (req, res) => {
  try {
    const since = req.query.since_epoch != null ? parseNonNegativeInt(req.query.since_epoch) : null;
    if (req.query.since_epoch != null && since === null) {
      return res.status(400).json({ success: false, error: "since_epoch must be a non-negative integer" });
    }

    const perEpoch = getBlocksPerEpoch();
    const known = perEpoch.filter((e) => e.blocks !== null && (since == null || e.epoch >= since));
    const unsplit = perEpoch.filter((e) => e.blocks === null && (since == null || e.epoch >= since)).map((e) => e.epoch);

    const validators = getBlocksProposedTotals(since).map((t) => ({
      validator_id: t.validator_id,
      name: getValidatorById(t.validator_id)?.name || `Validator #${t.validator_id}`,
      blocks_proposed: t.blocks,
      first_epoch: t.first_epoch,
      last_epoch: t.last_epoch,
      epochs_with_blocks: t.epochs_with_blocks,
    }));

    // Epochs with no rows at all between the first and the last one held.
    // A full backfill leaves none; until then the totals undercount.
    const first = known.length ? known[0].epoch : null;
    const last = known.length ? known[known.length - 1].epoch : null;
    const held = new Set(perEpoch.map((e) => e.epoch));
    const missing = [];
    if (first !== null) for (let ep = first; ep <= last; ep++) if (!held.has(ep)) missing.push(ep);

    res.json({
      success: true,
      coverage: {
        first_epoch: first,
        last_epoch: last,
        total_blocks: known.reduce((s, e) => s + e.blocks, 0),
        epochs_missing: missing.length,
        complete: first !== null && missing.length === 0 && unsplit.length === 0,
        // Epochs indexed before block and external rewards were told apart.
        // They are left out of the counts until rebuilt from an archive.
        epochs_not_split: unsplit,
      },
      count: validators.length,
      validators,
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// ---------- Stake Flow ----------

const FLOW_PERIODS = { "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400, all: null };

function flowSince(req) {
  const period = req.query.period || "7d";
  // hasOwn, not `in`: `in` also matches inherited keys such as "constructor".
  if (typeof period !== "string" || !Object.hasOwn(FLOW_PERIODS, period)) return { error: period };
  const secs = FLOW_PERIODS[period];
  return { period, since: secs === null ? null : Math.floor(Date.now() / 1000) - secs };
}

// Net stake movement from indexed Delegate and Undelegate events. Sums run in
// BigInt because a single validator's inflow can exceed the exact range of a
// double once it is expressed in wei.
function aggregateFlow(rows) {
  const acc = new Map();
  for (const r of rows) {
    let a = acc.get(r.validator_id);
    if (!a) {
      a = { inWei: 0n, outWei: 0n, delegations: 0, undelegations: 0, delegators: new Set() };
      acc.set(r.validator_id, a);
    }
    const amt = BigInt(r.amount_wei || "0");
    if (r.event_type === "Delegate") {
      a.inWei += amt;
      a.delegations++;
      a.delegators.add(r.address);
    } else {
      a.outWei += amt;
      a.undelegations++;
    }
  }
  return acc;
}

function formatFlow(a) {
  return {
    inflow: toMON(a.inWei),
    outflow: toMON(a.outWei),
    net: toMON(a.inWei - a.outWei),
    delegations: a.delegations,
    undelegations: a.undelegations,
    unique_delegators: a.delegators.size,
  };
}

// GET /monad-api/staking/flow
router.get("/flow", (req, res) => {
  try {
    const f = flowSince(req);
    if (f.error) {
      return res.status(400).json({
        success: false,
        error: "Invalid period",
        hint: `Use one of: ${Object.keys(FLOW_PERIODS).join(", ")}`,
      });
    }

    const acc = aggregateFlow(getStakeFlowRows(null, f.since));
    const network = { inWei: 0n, outWei: 0n, delegations: 0, undelegations: 0, delegators: new Set() };
    const validators = [];

    for (const [id, a] of acc) {
      network.inWei += a.inWei;
      network.outWei += a.outWei;
      network.delegations += a.delegations;
      network.undelegations += a.undelegations;
      for (const d of a.delegators) network.delegators.add(d);
      const v = getValidatorById(id);
      validators.push({
        validator_id: id,
        name: v?.name || `Validator #${id}`,
        ...formatFlow(a),
      });
    }

    // Largest net movement first, in either direction.
    validators.sort((x, y) => Math.abs(y.net) - Math.abs(x.net));

    res.json({
      success: true,
      period: f.period,
      indexer: getIndexerStats(),
      network: formatFlow(network),
      count: validators.length,
      validators,
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// GET /monad-api/staking/validator/:valId/flow
router.get("/validator/:valId/flow", (req, res) => {
  try {
    const valId = parseId(req.params.valId);
    if (valId === null) {
      return res.status(400).json({ success: false, error: "Invalid validator ID" });
    }
    const f = flowSince(req);
    if (f.error) {
      return res.status(400).json({
        success: false,
        error: "Invalid period",
        hint: `Use one of: ${Object.keys(FLOW_PERIODS).join(", ")}`,
      });
    }

    const acc = aggregateFlow(getStakeFlowRows(valId, f.since));
    const a = acc.get(valId) || {
      inWei: 0n, outWei: 0n, delegations: 0, undelegations: 0, delegators: new Set(),
    };
    const v = getValidatorById(valId);

    res.json({
      success: true,
      validator_id: valId,
      validator_name: v?.name || `Validator #${valId}`,
      period: f.period,
      indexer: getIndexerStats(),
      flow: formatFlow(a),
    });
  } catch (err) {
    internalError(req, res, err);
  }
});

// ---------- Proposer ----------

// GET /monad-api/staking/proposer
router.get("/proposer", async (req, res) => {
  try {
    const valId = await getProposer();
    const v = getValidatorById(valId);

    res.json({
      success: true,
      proposer: {
        validator_id: valId,
        name: v?.name || `Validator #${valId}`,
        secp_address: v?.secp_address || null,
        status: v?.status || "unknown",
      },
    });
  } catch (err) {
    upstreamError(req, res, err, "Failed to query current proposer");
  }
});

// ---------- Validator Set ----------

function describeValidators(ids) {
  return ids.map((id) => {
    const v = getValidatorById(id);
    return {
      validator_id: id,
      name: v?.name || `Validator #${id}`,
      stake: v?.stake_wei ? toMON(v.stake_wei) : null,
    };
  });
}

// GET /monad-api/staking/validator-set
router.get("/validator-set", async (req, res) => {
  try {
    // Who is in the set now and who is in the next one comes from the synced
    // set_state (see status-sync.js): which on-chain view answers each
    // question depends on the epoch delay period, and it is worked out once
    // there. The snapshot view is the previous set, not the next one. The
    // epoch, the delay flag and the execution view are the ones that sync
    // read, so everything in the response describes the same moment.
    const info = getSetInfo();
    if (!info) {
      return res.status(503).json({
        success: false,
        error: "Validator sets not synced yet",
      });
    }

    const state = new Map(getAllValidators().map((v) => [v.id, v.set_state]));
    const idsIn = (...states) =>
      [...state].filter(([, s]) => states.includes(s)).map(([id]) => id);

    const entering = idsIn("joining");
    const leaving = idsIn("leaving");
    const eligibleNotActive = info.execution.filter((id) => state.get(id) === "inactive");

    res.json({
      success: true,
      epoch: info.epoch,
      in_delay_period: info.inDelay,
      as_of: new Date(info.at * 1000).toISOString(),
      counts: {
        active: idsIn("active", "leaving").length,
        next_epoch: idsIn("active", "joining").length,
        eligible: info.execution.length,
        entering: entering.length,
        leaving: leaving.length,
        eligible_not_active: eligibleNotActive.length,
      },
      entering: describeValidators(entering),
      leaving: describeValidators(leaving),
      eligible_not_active: describeValidators(eligibleNotActive),
    });
  } catch (err) {
    upstreamError(req, res, err, "Failed to query validator sets");
  }
});

// ---------- Validator On-Chain ----------

// GET /monad-api/staking/validator/:valId
router.get("/validator/:valId", async (req, res) => {
  try {
    const valId = parseId(req.params.valId);
    if (valId === null) {
      return res.status(400).json({ success: false, error: "Invalid validator ID" });
    }

    const validator = getValidatorById(valId);
    const onChain = await getValidatorOnChain(valId);
    const epochInfo = await getEpochInfo().catch(() => null);
    const inDelay = epochInfo?.in_delay_period === true;
    // What is waiting to take effect. In the delay period the consensus view
    // already holds the next epoch and the snapshot view is still in force;
    // outside it the consensus view is in force and the current stake and
    // commission are what the next boundary block would take.
    const inForce = inDelay
      ? { stake: onChain.snapshot_stake, commission: onChain.snapshot_commission }
      : { stake: onChain.consensus_stake, commission: onChain.consensus_commission };
    const upcoming = inDelay
      ? { stake: onChain.consensus_stake, commission: onChain.consensus_commission }
      : { stake: onChain.stake, commission: onChain.commission };

    // Query auth_address's delegation rewards
    let authDelegation = null;
    if (onChain.auth_address && onChain.auth_address !== ethers.ZeroAddress) {
      try {
        authDelegation = await getDelegatorInfo(valId, onChain.auth_address);
      } catch {
        // auth_address may not be a delegator
      }
    }

    res.json({
      success: true,
      validator: {
        id: valId,
        name: validator?.name || `Validator #${valId}`,
        secp_address: validator?.secp_address || null,
        status: validator?.status || "unknown",
        stake: onChain.stake,
        commission: onChain.commission,
        // The auth address's own delegation is the validator's self-stake, which the
        // active set requires to be at least MIN_AUTH_ADDRESS_STAKE (100,000 MON).
        self_stake: authDelegation ? authDelegation.stake : null,
        unclaimed_rewards: authDelegation ? authDelegation.unclaimed_rewards : 0,
        auth_address: onChain.auth_address,
        // consensus_* is the view built at the last boundary block, snapshot_* the
        // one before it (see getValidatorSets in staking.js).
        consensus_stake: onChain.consensus_stake,
        snapshot_stake: onChain.snapshot_stake,
        consensus_commission: onChain.consensus_commission,
        snapshot_commission: onChain.snapshot_commission,
        pending: {
          stake_delta: parseFloat((upcoming.stake - inForce.stake).toFixed(2)),
          commission_change:
            upcoming.commission !== inForce.commission
              ? { from: inForce.commission, to: upcoming.commission }
              : null,
        },
      },
    });
  } catch (err) {
    upstreamError(req, res, err, "Failed to query validator on-chain data");
  }
});

// ---------- Validator Delegators ----------

// These two routes fan out into many precompile calls per request, so each
// carries a per-IP budget of its own, a gate on how many run at once across
// all callers, and a deadline. When the deadline passes or the client goes
// away, the signal fires and the handler stops issuing further calls.
const FANOUT_DEADLINE_MS = 30_000;
const fanout = [fanoutLimit, fanoutGate, deadline(FANOUT_DEADLINE_MS)];

// A page of delegators is at most this many entries.
const MAX_DELEGATORS_PER_REQUEST = 100;
// Precompile pages walked for one response, should a node keep returning
// empty pages without reporting that it is done.
const MAX_DELEGATOR_PAGES = 20;
// Validators a single delegator lookup will query. The whole validator set
// fits well within it.
const MAX_DELEGATIONS_PER_REQUEST = 300;

// GET /monad-api/staking/validator/:valId/delegators
router.get("/validator/:valId/delegators", ...fanout, async (req, res) => {
  const { signal } = res.locals;
  try {
    const valId = parseId(req.params.valId);
    if (valId === null) {
      return res.status(400).json({ success: false, error: "Invalid validator ID" });
    }

    const validator = getValidatorById(valId);

    // Walk the precompile's pagination only as far as this page needs. Fetching
    // every delegator turned one HTTP request into an unbounded number of RPC
    // calls, which is exactly what the staking docs warn against.
    const limit = parseLimit(req.query.limit, MAX_DELEGATORS_PER_REQUEST, MAX_DELEGATORS_PER_REQUEST);
    const cursor = req.query.cursor;
    if (cursor && !ethers.isAddress(cursor)) {
      return res.status(400).json({
        success: false,
        error: "Invalid cursor",
        hint: "Pass the next_cursor value from a previous response",
      });
    }

    const addresses = [];
    let next = cursor ? ethers.getAddress(cursor) : ethers.ZeroAddress;
    let done = false;
    const startedAtBeginning = !cursor;

    for (let pages = 0; addresses.length < limit && !done && pages < MAX_DELEGATOR_PAGES; pages++) {
      signal.throwIfAborted();
      const page = await getDelegatorsPage(valId, next);
      addresses.push(...page.delegators);
      done = page.isDone;
      next = page.nextDelegator;
    }

    const pageAddresses = addresses.slice(0, limit);

    // Pages arrive in fixed-size chunks, so the last one can overshoot the
    // requested limit. When that happens the next cursor is the first address
    // we did not return, not the precompile's nextDelegator, which already
    // points past everything we fetched.
    const hasMore = addresses.length > limit || !done;
    const nextCursor = hasMore ? (addresses[limit] ?? next) : null;

    const delegators = [];
    const batchSize = 10;
    for (let i = 0; i < pageAddresses.length; i += batchSize) {
      signal.throwIfAborted();
      const batch = pageAddresses.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (addr) => {
          try {
            const info = await getDelegatorInfo(valId, addr);
            return { address: addr, stake: info.stake, unclaimed_rewards: info.unclaimed_rewards };
          } catch {
            return { address: addr, stake: 0, unclaimed_rewards: 0 };
          }
        })
      );
      delegators.push(...results);
    }
    signal.throwIfAborted();

    // Sorting applies within the page; the precompile orders by address.
    delegators.sort((a, b) => (b.stake || 0) - (a.stake || 0));

    res.json({
      success: true,
      validator_id: valId,
      validator_name: validator?.name || `Validator #${valId}`,
      count: delegators.length,
      // Only meaningful when a single request covered the whole set; otherwise
      // the total is unknown without walking every page.
      total_delegators: startedAtBeginning && !hasMore ? delegators.length : null,
      next_cursor: nextCursor,
      delegators,
    });
  } catch (err) {
    // Timed out (the client already has its 504) or the client left.
    if (signal.aborted) return;
    upstreamError(req, res, err, "Failed to query delegators");
  }
});

// ---------- Delegator Delegations ----------

// GET /monad-api/staking/delegator/:address
router.get("/delegator/:address", ...fanout, async (req, res) => {
  const { signal } = res.locals;
  try {
    const address = req.params.address;
    if (!ethers.isAddress(address)) {
      return res.status(400).json({ success: false, error: "Invalid Ethereum address" });
    }

    const checksumAddress = ethers.getAddress(address);
    const allValIds = await getAllDelegations(checksumAddress);
    const truncated = allValIds.length > MAX_DELEGATIONS_PER_REQUEST;
    const valIds = truncated ? allValIds.slice(0, MAX_DELEGATIONS_PER_REQUEST) : allValIds;

    // Fetch delegation details for each validator
    const delegations = [];
    let totalStaked = 0n;
    let totalRewards = 0n;

    for (const valId of valIds) {
      signal.throwIfAborted();
      try {
        const info = await getDelegatorInfo(valId, checksumAddress);
        const validator = getValidatorById(valId);
        totalStaked += info._stake_wei;
        totalRewards += info._unclaimed_rewards_wei;

        delegations.push({
          validator_id: valId,
          validator_name: validator?.name || `Validator #${valId}`,
          validator_status: validator?.status || "unknown",
          stake: info.stake,
          unclaimed_rewards: info.unclaimed_rewards,
        });
      } catch {
        delegations.push({
          validator_id: valId,
          stake: 0,
          unclaimed_rewards: 0,
        });
      }
    }
    signal.throwIfAborted();

    res.json({
      success: true,
      address: checksumAddress,
      total_staked: toMON(totalStaked),
      total_rewards: toMON(totalRewards),
      delegation_count: delegations.length,
      // Present only when the address delegates to more validators than one
      // request covers; the totals then cover the listed delegations only.
      ...(truncated && { truncated: true }),
      delegations,
    });
  } catch (err) {
    if (signal.aborted) return;
    upstreamError(req, res, err, "Failed to query delegations");
  }
});

export default router;
