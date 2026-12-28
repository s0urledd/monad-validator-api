// leader.js - Which validator leads a round
//
// Port of WeightedRoundRobin in monad-bft (monad-validator/src/weighted_round_robin.rs).
// The round number seeds a ChaCha20 stream, its first 256 bits modulo the
// total stake pick a point, and the validator whose stake covers that point
// leads the round. Validators are ordered by compressed secp256k1 key.

import crypto from "crypto";

const U64 = (1n << 64n) - 1n;
const U256 = (1n << 256n) - 1n;
const IV = Buffer.alloc(16);
const ZEROS = Buffer.alloc(32);

// rand_core's seed_from_u64: a PCG32 stream expands the number into the key.
function keyFor(round) {
  let state = BigInt(round);
  const key = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) {
    state = (state * 6364136223846793005n + 11634580027462260723n) & U64;
    const x = Number((((state >> 18n) ^ state) >> 27n) & 0xffffffffn);
    const rot = Number(state >> 59n);
    key.writeUInt32LE(((x >>> rot) | (x << (-rot & 31))) >>> 0, i * 4);
  }
  return key;
}

function draw(round, total) {
  const bytes = crypto.createCipheriv("chacha20", keyFor(round), IV).update(ZEROS);
  const n = BigInt("0x" + bytes.reverse().toString("hex"));
  // monad-bft draws again above this bound. The odds are about 1 in 2^160.
  if (n > U256 - ((U256 - total + 1n) % total)) throw new Error(`Round ${round} needs a second draw`);
  return n % total;
}

/** validators: [{ id, secp, stake }]. Returns round => validator id. */
export function leaderSchedule(validators) {
  const staked = validators.filter((v) => v.stake > 0n).sort((a, b) => (a.secp < b.secp ? -1 : 1));
  let total = 0n;
  const bounds = staked.map((v) => (total += v.stake));
  return (round) => {
    const point = draw(round, total);
    let lo = 0;
    let hi = bounds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bounds[mid] > point) hi = mid;
      else lo = mid + 1;
    }
    return staked[lo].id;
  };
}
