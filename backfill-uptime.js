// backfill-uptime.js - Rebuild validator uptime from chain data
//
// The live logger only records what our node saw, so uptime from before it was
// started, or while it was down, is missing. The chain does not store missed
// rounds either, but they follow from what it does store: the validator set
// and its stake decide who leads each round, and the block rewards say who
// proposed each block. A round whose leader has no block in the sequence was
// missed.
//
// Nothing is stored unless every block of the epoch fits the schedule. A wrong
// stake or a wrong proposer breaks the fit, so a bad RPC answer stops the run.
//
// Only epochs that are missing, or whose recorded blocks are more than 1% off,
// are rebuilt. The rest keep what the logger recorded.
//
// Usage:
//   node backfill-uptime.js [--from-epoch N] [--to-epoch N] [--check]
//     --check rebuilds every epoch in the range, compares it with what is
//     stored and writes nothing

import dotenv from "dotenv";
dotenv.config();

import { ethers } from "ethers";
import { rpcGetLogs, BLOCK_REWARD_SENDER } from "./event-indexer.js";
import { getUptimeByEpoch, replaceEpochUptime, BOUNDARY_BLOCK_PERIOD } from "./db.js";
import { leaderSchedule } from "./leader.js";

const STAKING_ADDRESS = "0x0000000000000000000000000000000000001000";
const MULTICALL_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";
const REWARD_TOPIC = ethers.id("ValidatorRewarded(uint64,address,uint256,uint64)");
const SENDER_TOPIC = ethers.zeroPadValue(BLOCK_REWARD_SENDER, 32);

// An epoch starts this many rounds after the last block of the previous period.
const EPOCH_DELAY_ROUNDS = 5000;
// Block rewards, and with them the on-chain validator set, start here on mainnet.
const FIRST_EPOCH = 675;

// Public mainnet archives that serve 1,000 blocks of logs a request.
const LOG_RPCS = ["https://rpc4.monad.xyz", "https://rpc2.monad.xyz"];
const LOG_CHUNK = 1000;
const REQUESTS_PER_RPC = 3;
// Public mainnet archives that answer eth_call at old blocks.
const STATE_RPCS = ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://rpc-mainnet.monadinfra.com", "https://rpc4.monad.xyz"];

const abi = new ethers.Interface([
  "function getConsensusValidatorSet(uint32 startIndex) returns (bool isDone, uint32 nextIndex, uint64[] valIds)",
  "function getValidator(uint64 valId) returns (address, uint256, uint256, uint256, uint256, uint256, uint256 consensusStake, uint256, uint256, uint256, bytes secp, bytes)",
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[])",
]);

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const CHECK = args.includes("--check");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => "0x" + n.toString(16);

// ---------- Reading the chain ----------

async function request(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const body = JSON.parse(await res.text());
  if (typeof body.result !== "string") throw new Error(body.error?.message || `HTTP ${res.status}`);
  return body.result;
}

let nextState = 0;
async function call(to, fn, params, block) {
  for (let attempt = 1; ; attempt++) {
    const url = STATE_RPCS[nextState++ % STATE_RPCS.length];
    try {
      const data = abi.encodeFunctionData(fn, params);
      return abi.decodeFunctionResult(fn, await request(url, "eth_call", [{ to, data }, hex(block)]));
    } catch (err) {
      if (attempt >= 8) throw new Error(`${fn} at block ${block}: ${err.message}`);
      await sleep(1000 * attempt);
    }
  }
}

async function validatorSet(block) {
  const ids = [];
  for (let start = 0, done = false; !done; ) {
    const page = await call(STAKING_ADDRESS, "getConsensusValidatorSet", [start], block);
    ids.push(...page.valIds.map(Number));
    done = page.isDone;
    start = Number(page.nextIndex);
  }
  const calls = ids.map((id) => ({
    target: STAKING_ADDRESS,
    allowFailure: false,
    callData: abi.encodeFunctionData("getValidator", [id]),
  }));
  const [results] = await call(MULTICALL_ADDRESS, "aggregate3", [calls], block);
  return ids.map((id, i) => {
    const v = abi.decodeFunctionResult("getValidator", results[i].returnData);
    return { id, secp: v.secp.slice(2).toLowerCase(), stake: v.consensusStake };
  });
}

/** Proposer, epoch and time of every block in from..to, in order. */
async function readBlocks(from, to) {
  const todo = [];
  for (let a = from; a <= to; a += LOG_CHUNK) todo.push([a, Math.min(a + LOG_CHUNK - 1, to)]);
  const blocks = new Map();
  let lastError;

  // A failed range goes back in the list, so workers stay until all is read.
  const worker = async (url) => {
    for (let failures = 0; blocks.size <= to - from && failures < 5; ) {
      if (!todo.length) {
        await sleep(100);
        continue;
      }
      const [a, b] = todo.shift();
      try {
        const logs = (await rpcGetLogs(url, a, b)).filter(
          (l) => l.topics[0] === REWARD_TOPIC && l.topics[2]?.toLowerCase() === SENDER_TOPIC
        );
        const numbers = new Set(logs.map((l) => l.blockNumber));
        if (logs.length !== b - a + 1 || numbers.size !== logs.length || !numbers.has(a) || !numbers.has(b)) {
          throw new Error(`${logs.length} block rewards in blocks ${a}-${b}`);
        }
        for (const l of logs) {
          blocks.set(l.blockNumber, {
            number: l.blockNumber,
            proposer: Number(l.topics[1]),
            epoch: Number(BigInt("0x" + l.data.slice(66, 130))),
            ts: l.blockTimestamp,
          });
        }
        failures = 0;
      } catch (err) {
        lastError = `${url}: ${err.message}`;
        failures += 1;
        todo.push([a, b]);
        await sleep(1000 * failures);
      }
    }
  };
  await Promise.all(LOG_RPCS.flatMap((url) => Array.from({ length: REQUESTS_PER_RPC }, () => worker(url))));

  if (blocks.size !== to - from + 1) throw new Error(`Blocks ${from}-${to} could not be read. ${lastError}`);
  const sorted = [...blocks.values()].sort((x, y) => x.number - y.number);
  if (sorted.some((b, i) => !(b.ts >= (i ? sorted[i - 1].ts : 1)))) {
    throw new Error(`Blocks ${from}-${to} have times out of order`);
  }
  return sorted;
}

// ---------- Rebuild ----------

/**
 * The round of blocks[0]. Its proposer leads many rounds, but only at the right
 * one do the next blocks follow with few rounds missed in between. Rounds never
 * run behind block numbers, so the search goes up from there.
 */
function findRound(leader, blocks) {
  const probe = blocks.slice(0, 40).map((b) => b.proposer);
  const from = blocks[0].number;
  const leaders = Array.from({ length: 300000 }, (_, i) => leader(from + i));
  let best = null;
  for (let i = 0; i < leaders.length; i++) {
    if (leaders[i] !== probe[0]) continue;
    let end = i;
    let matched = 1;
    while (matched < probe.length && end - i < 500) if (leaders[++end] === probe[matched]) matched++;
    if (matched === probe.length && (!best || end - i < best.span)) best = { round: from + i, span: end - i };
  }
  if (!best) throw new Error(`No round fits block ${from}`);
  return best.round;
}

/** Walk the schedule from the epoch's first round and assign every round. */
function countRounds(epoch, leader, blocks, startRound) {
  const counts = new Map();
  const add = (id, key) => {
    if (!counts.has(id)) counts.set(id, { finalized: 0, timeout: 0 });
    counts.get(id)[key] += 1;
  };

  const boundary = epoch * BOUNDARY_BLOCK_PERIOD - 1;
  let endRound = null;
  let round = startRound;
  for (const b of blocks) {
    for (let id; (id = leader(round)) !== b.proposer; round++) {
      add(id, "timeout");
      if (round - startRound > 2 * BOUNDARY_BLOCK_PERIOD) {
        throw new Error(`Epoch ${epoch}: the blocks do not fit the leader schedule`);
      }
    }
    add(b.proposer, "finalized");
    if (b.number === boundary) endRound = round + EPOCH_DELAY_ROUNDS;
    round += 1;
  }
  if (round > endRound) throw new Error(`Epoch ${epoch}: ends at round ${round}, expected ${endRound}`);
  for (; round < endRound; round++) add(leader(round), "timeout");
  return { counts, endRound };
}

/** Rebuild the consecutive epochs from..to and hand each one to store. */
async function rebuildRun(from, to, store) {
  // The first round of an epoch is known from the epoch before it, so that one
  // is read too. Epoch 675 has none, and starts exactly at its first block.
  const first = Math.max(from - 1, FIRST_EPOCH);
  let cursor = (first - 1) * BOUNDARY_BLOCK_PERIOD;
  let pending = [];
  let startRound = null;

  for (let epoch = first; epoch <= to; epoch++) {
    const readTo = epoch * BOUNDARY_BLOCK_PERIOD + EPOCH_DELAY_ROUNDS - 1;
    if (epoch === FIRST_EPOCH) cursor += EPOCH_DELAY_ROUNDS - 1;
    pending.push(...(await readBlocks(cursor, readTo)));
    cursor = readTo + 1;

    const blocks = pending.filter((b) => b.epoch === epoch);
    pending = pending.filter((b) => b.epoch > epoch);
    if (!blocks.length || !pending.length) throw new Error(`Epoch ${epoch}: boundary not found`);

    const validators = await validatorSet(blocks[0].number);
    const leader = leaderSchedule(validators);
    startRound ??= findRound(leader, blocks);
    const { counts, endRound } = countRounds(epoch, leader, blocks, startRound);
    startRound = endRound;
    if (epoch < from) continue;

    const secp = new Map(validators.map((v) => [v.id, v.secp]));
    const rows = [...counts].map(([id, c]) => ({ validatorId: id, secpAddress: secp.get(id), ...c }));
    store(epoch, rows, pending[0].ts);
  }
}

// ---------- Main ----------

const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0);

async function main() {
  // The archives above are mainnet. Refuse to fill another network's database.
  const localUrl = process.env.MONAD_RPC_URL || "http://127.0.0.1:8080";
  for (const url of [localUrl, ...new Set([...LOG_RPCS, ...STATE_RPCS])]) {
    const id = Number(await request(url, "eth_chainId", []));
    if (id !== 143) throw new Error(`${url} is chain ${id}, expected Monad mainnet (143)`);
  }

  const stored = getUptimeByEpoch();
  if (!stored.size) throw new Error("No uptime snapshot yet. Start the logger first.");
  // The newest snapshot marks where the next live one starts, so it is left alone.
  const newest = Math.max(...stored.keys());
  const from = Math.max(arg("from-epoch", FIRST_EPOCH), FIRST_EPOCH);
  const to = Math.min(arg("to-epoch", newest - 1), newest - 1);

  const runs = [];
  for (let epoch = from; epoch <= to; epoch++) {
    const recorded = stored.get(epoch)?.finalized ?? 0;
    const complete = Math.abs(recorded - BOUNDARY_BLOCK_PERIOD) <= BOUNDARY_BLOCK_PERIOD / 100;
    if (complete && !CHECK) continue;
    if (runs.length && runs[runs.length - 1][1] === epoch - 1) runs[runs.length - 1][1] = epoch;
    else runs.push([epoch, epoch]);
  }
  const total = runs.reduce((s, [a, b]) => s + b - a + 1, 0);
  console.log(`${CHECK ? "Checking" : "Rebuilding"} ${total} epochs between ${from} and ${to}.`);

  let done = 0;
  for (const [a, b] of runs) {
    await rebuildRun(a, b, (epoch, rows, endedAt) => {
      // A later time than the newest snapshot would move the live logger's start.
      if (!(endedAt < stored.get(newest).ts)) throw new Error(`Epoch ${epoch} ends at ${endedAt}, after epoch ${newest}`);
      if (!CHECK) replaceEpochUptime(epoch, rows, endedAt);
      done += 1;
      const old = stored.get(epoch);
      console.log(
        `epoch ${epoch}  ${new Date(endedAt * 1000).toISOString().slice(0, 16)}  ${rows.length} validators` +
          `  blocks ${sum(rows, "finalized")}  missed ${sum(rows, "timeout")}` +
          `  (recorded ${old ? `${old.finalized} / ${old.timeout}` : "nothing"})  ${done}/${total}`
      );
    });
  }
}

main().catch((err) => {
  console.error("Stopped:", err.message);
  console.error("Epochs already stored are complete. Run the same command again to resume.");
  process.exit(1);
});
