/**
 * Offline unit test for the NanoProvider — verifies amount math and
 * requirement shape without sending any Nano RPC calls.
 *
 * Run:  npm run test:nano
 */
import {
  xnoToRaw,
  rawToXno,
  NanoProvider,
  MemoryNanoOrderStore,
  FileNanoOrderStore,
  assertSafeRpcUrl,
  orderCommitment,
  NANO_RPC_MAX_BYTES,
} from './NanoProvider.js';
import { blake2b } from './nanoAddress.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failures = 0;
let passed = 0;

function assert(label: string, ok: boolean, detail?: string) {
  if (ok) {
    passed++;
  } else {
    failures++;
    console.error(`  ❌ FAIL: ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function assertEqual(label: string, a: any, b: any) {
  assert(label, a === b, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

// 1. Amount conversion: 1 XNO = 1e30 raw
assertEqual('1 XNO = 1e30 raw', xnoToRaw(1), '1000000000000000000000000000000');

// 2. Amount conversion: 0.001 XNO = 1e27 raw
assertEqual('0.001 XNO = 1e27 raw', xnoToRaw(0.001), '1000000000000000000000000000');

// 3. Amount conversion: 0.1 XNO = 1e29 raw
assertEqual('0.1 XNO = 1e29 raw', xnoToRaw(0.1), '100000000000000000000000000000');

// 4. Round-trip: raw -> XNO -> raw preserves value within machine epsilon
assertEqual('round-trip 0.001 XNO', rawToXno('1000000000000000000000000000'), 0.001);

// 5. Negative amounts throw
try {
  xnoToRaw(-1);
  assert('negative amount throws', false);
} catch (e: any) {
  assert('negative amount throws', e.message.includes('Negative Nano amount'));
}

// 6. Invalid payTo address rejects
try {
  new NanoProvider({
    payToAddress: '0xdeadbeef',
    network: 'nano:mainnet',
    price: 0.1,
    fetchFn: async () => new Response('{}'),
  });
  assert('invalid payTo: 0x address', false);
} catch (e: any) {
  assert('invalid payTo: 0x address', e.message.includes('valid nano_'));
}

// 6b. Well-formed but mistyped address (checksum does not match its key) rejects
try {
  new NanoProvider({
    payToAddress: 'nano_1qno3z1izxpgfgi8d3x3yggd3p97bq3xci3kdh71dfgnokrni3pacjm8od9y',
    network: 'nano:mainnet',
    price: 0.1,
    fetchFn: async () => new Response('{}'),
  });
  assert('invalid payTo: bad checksum', false);
} catch (e: any) {
  assert('invalid payTo: bad checksum', e.message.includes('valid nano_'));
}

// 7. Valid nano_ payTo accepted (the well-known all-zero-key address)
const provider = new NanoProvider({
  payToAddress: 'nano_1111111111111111111111111111111111111111111111111111hifc8npp',
  network: 'nano:mainnet',
  price: 0.1,
  fetchFn: async () => new Response('{}'),
  store: new MemoryNanoOrderStore(),
});
assert('valid nano_ payTo accepted', true);

// 8. Requirements shape
const req = provider.buildRequirements();
assertEqual('scheme is exact', req.scheme, 'exact');
assertEqual('network is nano:mainnet', req.network, 'nano:mainnet');
assertEqual('asset is XNO', req.asset, 'XNO');
assertEqual('payTo has nano_ prefix', req.payTo.startsWith('nano_'), true);
assertEqual('amount is 0.1 XNO in raw', req.amount, '100000000000000000000000000000');
assertEqual('extra.name is Nano', req.extra.name, 'Nano');
assertEqual('extra.version is 2', req.extra.version, '2');
assertEqual('extra.work is required', req.extra.work, 'required');
assertEqual('maxTimeoutSeconds is a positive number', typeof req.maxTimeoutSeconds, 'number');

// 9. Payment required response shape
const resp = provider.createPaymentRequiredResponse();
assertEqual('x402 version in response', resp.x402Version, 2);
assert('accepts is an array', Array.isArray(resp.accepts));
assertEqual('accepts has one entry', resp.accepts.length, 1);
assertEqual('respondent accepts network', resp.accepts[0].network, 'nano:mainnet');

// 10. confirmPayment with an invalid block hash returns invalid
const offlineCheck = await provider.confirmPayment('', 'test-req-1');
assert('offline confirm with empty hash returns not-valid', offlineCheck.isValid === false);
assertEqual('reason mentions hash format', (offlineCheck.invalidReason || '').includes('hash format'), true);

// 11. settle without a prior verification returns failure
const offlineSettle = await provider.settle('never-verified-req');
assertEqual('offline settle returns failure', offlineSettle.success, false);

// 12. Test network
const testProvider = new NanoProvider({
  payToAddress: 'nano_1111111111111111111111111111111111111111111111111111hifc8npp',
  network: 'nano:testnet',
  rpcUrl: 'http://127.0.0.1:17076',
  price: 0.001,
  fetchFn: async () => new Response('{}'),
  store: new MemoryNanoOrderStore(),
});
const testReq = testProvider.buildRequirements();
assertEqual('test network is nano:testnet', testReq.network, 'nano:testnet');
// 12b. nano:testnet without its own node is refused (the default node is mainnet),
//      and Nano network ids other than nano:mainnet / nano:testnet are refused.
const refuses = (opts: Record<string, unknown>, re: RegExp) => {
  try {
    new NanoProvider({
      payToAddress: 'nano_1111111111111111111111111111111111111111111111111111hifc8npp',
      price: 0.001,
      fetchFn: async () => new Response('{}'),
      store: new MemoryNanoOrderStore(),
      ...opts,
    } as any);
    return false;
  } catch (e) {
    return re.test(String((e as Error).message));
  }
};
assertEqual('nano:testnet without rpcUrl refused', refuses({ network: 'nano:testnet' }, /rpcUrl is required/), true);
for (const bad of ['nano:nano-test-network', 'nano:live', 'nano:test', 'nano:beta', 'nano:Mainnet', 'nano:']) {
  assertEqual(`${bad} refused`, refuses({ network: bad, rpcUrl: 'http://127.0.0.1:17076' }, /Unknown Nano network/), true);
}
assertEqual('test amount is 0.001 XNO', testReq.amount, '1000000000000000000000000000');

// 13. Binding, one-to-one claims, persistence, bounded lookups.
const ALPHA = '13456789abcdefghijkmnopqrstuwxyz';
function accountFromPubkey(pub: Uint8Array): string {
  const enc = (bytes: Uint8Array, chars: number) => {
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    let out = '';
    for (let i = 0; i < chars; i++) {
      out = ALPHA[Number(n & 31n)] + out;
      n >>= 5n;
    }
    return out;
  };
  return 'nano_' + enc(pub, 52) + enc(blake2b(pub, 5).reverse(), 8);
}
const PAY_TO = 'nano_1111111111111111111111111111111111111111111111111111hifc8npp';
const H1 = 'A'.repeat(64);
function node(blocks: Record<string, any>) {
  return async (_u: any, init: any) => {
    const { hash } = JSON.parse(init.body);
    return new Response(JSON.stringify(blocks[hash] ?? { error: 'Block not found' }));
  };
}
function sendBlock(order: any, repOrderId: string) {
  const rep = accountFromPubkey(orderCommitment(repOrderId, order.payTo, order.amountRaw));
  return {
    confirmed: 'true',
    subtype: 'send',
    amount: order.amountRaw,
    block_account: 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3',
    contents: { link_as_account: order.payTo, representative: rep },
  };
}
{
  const store = new MemoryNanoOrderStore();
  const blocks: Record<string, any> = {};
  const p = new NanoProvider({ payToAddress: PAY_TO, network: 'nano:mainnet', price: 0.1, fetchFn: node(blocks), store });
  const a = p.createOrder();
  const b = p.createOrder();
  assert('order ids are opaque 128-bit hex', /^[0-9a-f]{32}$/.test(a.orderId) && a.orderId !== b.orderId);

  // an otherwise-correct send with no commitment is refused (any-unclaimed-send)
  blocks[H1] = { ...sendBlock(a, a.orderId), contents: { link_as_account: PAY_TO } };
  assertEqual('unbound block refused', (await p.confirmPayment(H1, a.orderId)).isValid, false);

  // a block bound to order A cannot pay order B
  blocks[H1] = sendBlock(a, a.orderId);
  assertEqual('block for A refused for B', (await p.confirmPayment(H1, b.orderId)).isValid, false);

  // unknown order id refused (a payer address or guess is not an order)
  assertEqual('unknown order refused', (await p.confirmPayment(H1, 'nano_someone')).isValid, false);

  // wrong amount refused even when bound
  blocks[H1] = { ...sendBlock(a, a.orderId), amount: '1' };
  assertEqual('wrong amount refused', (await p.confirmPayment(H1, a.orderId)).isValid, false);

  // bound, exact: accepted once, then the order and the hash are spent
  blocks[H1] = sendBlock(a, a.orderId);
  assertEqual('bound block accepted', (await p.confirmPayment(H1, a.orderId)).isValid, true);
  assertEqual('order paid once', (await p.confirmPayment(H1, a.orderId)).isValid, false);
  assertEqual('settle after verify', (await p.settle(a.orderId)).success, true);
  assertEqual('settle for unpaid order fails', (await p.settle(b.orderId)).success, false);

  // a hash claimed by one order is refused for another even if it carried the commitment
  assertEqual('claim is one-to-one', store.claimBlock(H1.toUpperCase(), b.orderId, 0), false);

  // expired order refused
  const c = p.createOrder();
  store.putOrder({ ...c, expiresAt: Date.now() - 1 });
  blocks['C'.repeat(64)] = sendBlock(c, c.orderId);
  assertEqual('expired order refused', (await p.confirmPayment('C'.repeat(64), c.orderId)).isValid, false);
}

// persistence: a restart (new provider, same file) keeps orders and claims
{
  const dir = mkdtempSync(join(tmpdir(), 'nano-state-'));
  const file = join(dir, 'state.json');
  const blocks: Record<string, any> = {};
  const mk = () =>
    new NanoProvider({ payToAddress: PAY_TO, network: 'nano:mainnet', price: 0.1, fetchFn: node(blocks), store: new FileNanoOrderStore(file) });
  const p1 = mk();
  const o = p1.createOrder();
  blocks[H1] = sendBlock(o, o.orderId);
  assertEqual('pays before restart', (await p1.confirmPayment(H1, o.orderId)).isValid, true);
  const p2 = mk();
  const o2 = p2.createOrder();
  blocks[H1] = sendBlock(o2, o2.orderId);
  assertEqual('replay after restart refused', (await p2.confirmPayment(H1, o2.orderId)).isValid, false);
  assertEqual('paid order survives restart', (await p2.settle(o.orderId)).success, true);
  rmSync(dir, { recursive: true, force: true });
}

// bounded lookups
try {
  assertSafeRpcUrl('http://rpc.example.com');
  assert('remote plain-http RPC refused', false);
} catch {
  assert('remote plain-http RPC refused', true);
}
try {
  assertSafeRpcUrl('http://127.0.0.1:7076');
  assertSafeRpcUrl('https://rainstorm.city/api');
  assert('https and loopback http allowed', true);
} catch {
  assert('https and loopback http allowed', false);
}
{
  const store = new MemoryNanoOrderStore();
  let signal: any;
  const big = async (_u: any, init: any) => {
    signal = init.signal;
    return new Response('x'.repeat(NANO_RPC_MAX_BYTES + 1));
  };
  const p = new NanoProvider({ payToAddress: PAY_TO, network: 'nano:mainnet', price: 0.1, fetchFn: big, store });
  const o = p.createOrder();
  const r = await p.confirmPayment(H1, o.orderId);
  assert('oversized node response refused', r.isValid === false && /too large/.test(r.invalidReason || ''));
  assert('node lookup has an abort signal', signal !== undefined);
}

console.log(`\n📊 Results: ${passed} passed, ${failures} failed`);
if (failures > 0) {
  console.error('❌ Some tests failed');
  process.exit(1);
} else {
  console.log('✅ All tests passed');
}
