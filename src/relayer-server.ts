import { encryptQueueNote, decryptQueueNote, resolveRelayerFeeNanomina, inspectNoteAgainstLedger } from './privacy-upgrades.js';
import http from 'http';
import fs from 'fs';
import path from 'path';
import {
  Field,
  Mina,
  PrivateKey,
  PublicKey,
  AccountUpdate,
  Poseidon,
  MerkleTree,
  MerkleMap,
  UInt64,
  Cache,
  fetchAccount,
} from 'o1js';
import {
  ShieldedPool,
  ShieldedPool100,
  PoolMerkleWitness,
  TREE_HEIGHT,
} from './ShieldedPool.js';

type TierId = '10' | '100';

const PORT = 5173;
const DIST_DIR = path.resolve('ui/dist');
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const RPC_ENDPOINTS = [
  'https://mina-devnet-graphql.aurowallet.com/graphql',
  'https://api.minascan.io/node/devnet/v1/graphql',
];
const ARCHIVE_ENDPOINTS = [
  'https://mina-devnet-archive.aurowallet.com/graphql',
  'https://api.minascan.io/archive/devnet/v1/graphql',
];
const RELAYER_FEE_NANOMINA = '1200000000';
const LEDGER_FILE = 'pool-ledger.json';
const QUEUE_FILE = 'withdrawal-queue.json';

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function configureOutboundProxy() {
  const proxyUrl = process.env.PROXY_URL?.trim();
  if (!proxyUrl) return;
  try {
    const undici: any = await import(['undici'][0]);
    if (undici?.ProxyAgent && undici?.setGlobalDispatcher) {
      undici.setGlobalDispatcher(new undici.ProxyAgent(proxyUrl));
      if (undici.fetch) (globalThis as any).fetch = undici.fetch;
      log(`Outbound RPC traffic routed via proxy: ${proxyUrl.replace(/\/\/.*@/, '//***@')}`);
    }
  } catch (err: any) {
    log(`Proxy setup skipped: ${err.message}`);
  }
}

interface SingleTierLedger {
  commitments: Record<string, string>;
  pending?: Record<string, string>;
  nullifiers: string[];
}

interface MultiTierLedger {
  tiers: Record<TierId, SingleTierLedger>;
}

interface QueuedWithdrawal {
  id: string;
  tier?: TierId;
  leafIndex: string;
  note?: any;
  recipientAddress: string;
  executeAfter: number;
  minPoolDeposits: number;
  status: 'queued' | 'proving' | 'completed' | 'failed';
  createdAt: string;
  txHash?: string;
  error?: string;
}

function emptyTierLedger(): SingleTierLedger {
  return { commitments: {}, pending: {}, nullifiers: [] };
}

function loadAllLedgers(): MultiTierLedger {
  try {
    if (fs.existsSync(LEDGER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
      if (parsed.tiers) {
        return {
          tiers: {
            '10': { ...emptyTierLedger(), ...(parsed.tiers['10'] || {}) },
            '100': { ...emptyTierLedger(), ...(parsed.tiers['100'] || {}) },
          },
        };
      }
      // Auto-migrate legacy single-tier ledger into tier "10"
      const migrated: MultiTierLedger = {
        tiers: {
          '10': {
            commitments: parsed.commitments || {},
            pending: parsed.pending || {},
            nullifiers: parsed.nullifiers || [],
          },
          '100': emptyTierLedger(),
        },
      };
      fs.writeFileSync(LEDGER_FILE, JSON.stringify(migrated, null, 2));
      return migrated;
    }
  } catch {}
  return { tiers: { '10': emptyTierLedger(), '100': emptyTierLedger() } };
}

function loadTierLedger(tier: TierId): SingleTierLedger {
  return loadAllLedgers().tiers[tier];
}

function saveTierLedger(tier: TierId, data: SingleTierLedger) {
  if (fs.existsSync(LEDGER_FILE)) {
    fs.copyFileSync(LEDGER_FILE, `${LEDGER_FILE}.bak`);
  }
  const all = loadAllLedgers();
  all.tiers[tier] = data;
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(all, null, 2));
}

function loadQueue(): QueuedWithdrawal[] {
  try {
    if (fs.existsSync(QUEUE_FILE)) {
      return JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    }
  } catch {}
  return [];
}

function saveQueue(items: QueuedWithdrawal[]) {
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(items, null, 2));
}

const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const feePayerKeyData = JSON.parse(
  fs.readFileSync(config.deployAliases.devnet.feepayerKeyPath, 'utf8')
);
const relayerKey = PrivateKey.fromBase58(feePayerKeyData.privateKey);
const relayerAddress = relayerKey.toPublicKey();

function setNetwork(rpcUrl = RPC_ENDPOINTS[0], archiveUrl = ARCHIVE_ENDPOINTS[0]) {
  Mina.setActiveInstance(Mina.Network({ mina: rpcUrl, archive: archiveUrl }));
}
setNetwork();

interface TierRuntime {
  tier: TierId;
  label: string;
  denomination: string;
  netPayout: string;
  deployed: boolean;
  zkAppAddress: PublicKey | null;
  zkApp: ShieldedPool | ShieldedPool100 | null;
  circuitReady: boolean;
  compileError: string;
  poolBalance: string;
  nextIndex: string;
  commitments: string[];
  nullifiers: string[];
  treeSynced: boolean;
  rpcError: string;
}

const deployed10 = JSON.parse(fs.readFileSync('zkapp-v2.json', 'utf8'));
const addr10 = PublicKey.fromBase58(deployed10.zkAppAddress);

const deployed100 = fs.existsSync('zkapp-100.json')
  ? JSON.parse(fs.readFileSync('zkapp-100.json', 'utf8'))
  : null;
const addr100 = deployed100?.zkAppAddress
  ? PublicKey.fromBase58(deployed100.zkAppAddress)
  : null;

const tiers: Record<TierId, TierRuntime> = {
  '10': {
    tier: '10',
    label: '10 MINA',
    denomination: '10000000000',
    netPayout: '8.8',
    deployed: true,
    zkAppAddress: addr10,
    zkApp: new ShieldedPool(addr10),
    circuitReady: false,
    compileError: '',
    poolBalance: '0',
    nextIndex: '0',
    commitments: [],
    nullifiers: [],
    treeSynced: true,
    rpcError: '',
  },
  '100': {
    tier: '100',
    label: '100 MINA',
    denomination: '100000000000',
    netPayout: '98.8',
    deployed: Boolean(addr100),
    zkAppAddress: addr100,
    zkApp: addr100 ? new ShieldedPool100(addr100) : null,
    circuitReady: false,
    compileError: '',
    poolBalance: '0',
    nextIndex: '0',
    commitments: [],
    nullifiers: [],
    treeSynced: true,
    rpcError: addr100 ? '' : 'Not deployed yet — run npm run deploy:100 on Pi 4',
  },
};

function resolveNoteTier(note: any, fallback?: string): TierId {
  if (note?.tier === '100' || note?.tier === 100) return '100';
  if (note?.tier === '10' || note?.tier === 10) return '10';
  if (addr100 && note?.zkAppAddress === addr100.toBase58()) return '100';
  if (fallback === '100') return '100';
  return '10';
}

function withTimeout(promise: Promise<any>, ms: number, label: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

async function fetchAccountWithFallback(publicKey: PublicKey, label: string) {
  let lastRes: any = null;
  for (const rpcUrl of RPC_ENDPOINTS) {
    try {
      setNetwork(rpcUrl);
      const res = await withTimeout(fetchAccount({ publicKey }), 8000, `${label}(${rpcUrl})`);
      if (!res.error) return res;
      lastRes = res;
      if (
        res.error.statusCode === 404 ||
        String(res.error.statusText).toLowerCase().includes('not found')
      ) {
        return res;
      }
    } catch {}
  }
  return lastRes || { error: { statusCode: 500, statusText: 'All RPC nodes unreachable' } };
}

let proverStatus = 'Idle';
let proverBusy = false;

function setProverStatus(status: string) {
  proverStatus = status;
  log(status);
}

async function initCircuits() {
  await configureOutboundProxy();
  try {
    fs.mkdirSync('./cache', { recursive: true });
    setProverStatus('Loading 10 MINA ZK circuit from ./cache...');
    await ShieldedPool.compile({ cache: Cache.FileSystem('./cache') });
    tiers['10'].circuitReady = true;
    log('10 MINA circuit ready');
  } catch (err: any) {
    tiers['10'].compileError = err?.message || String(err);
    log(`10 MINA compile failed: ${tiers['10'].compileError}`);
  }

  if (tiers['100'].deployed) {
    try {
      fs.mkdirSync('./cache-100', { recursive: true });
      setProverStatus('Loading 100 MINA ZK circuit from ./cache-100...');
      await ShieldedPool100.compile({ cache: Cache.FileSystem('./cache-100') });
      tiers['100'].circuitReady = true;
      log('100 MINA circuit ready');
    } catch (err: any) {
      tiers['100'].compileError = err?.message || String(err);
      log(`100 MINA compile failed: ${tiers['100'].compileError}`);
    }
  }

  setProverStatus('Ready');
}

initCircuits();

function computeTreeRoot(commitments: string[], count: number): Field {
  const tree = new MerkleTree(TREE_HEIGHT);
  for (let i = 0; i < count; i++) {
    if (commitments[i]) tree.setLeaf(BigInt(i), Field(commitments[i]));
  }
  return tree.getRoot();
}

async function queryArchiveGraphQLEvents(
  zkAppAddress: string,
  archiveUrl: string,
  tierId: TierId
): Promise<{ commitments: string[]; nullifiers: string[] }> {
  const query = `
    query GetPoolEvents($address: String!) {
      events(input: { address: $address }) {
        blockInfo {
          height
        }
        eventData {
          transactionInfo {
            status
          }
          data
        }
      }
    }
  `;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(archiveUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { address: zkAppAddress } }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const json: any = await resp.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      throw new Error(json.errors[0]?.message || 'GraphQL error');
    }

    const blocks = Array.isArray(json?.data?.events) ? [...json.data.events] : [];
    blocks.sort((a: any, b: any) => Number(a?.blockInfo?.height || 0) - Number(b?.blockInfo?.height || 0));

    const commitments: string[] = [];
    const nullifiers: string[] = [];

    for (const blk of blocks) {
      const evList = Array.isArray(blk?.eventData) ? blk.eventData : [];
      for (const ev of evList) {
        const status = String(ev?.transactionInfo?.status || 'APPLIED').toUpperCase();
        if (status !== 'APPLIED') continue;
        const data = Array.isArray(ev?.data) ? ev.data : [];
        // Alphabetical o1js event index: '0' = deposit, '1' = withdrawal
        if (data.length >= 2 && String(data[0]) === '0') {
          commitments.push(String(data[1]));
        } else if (data.length >= 2 && String(data[0]) === '1') {
          nullifiers.push(String(data[1]));
        }
      }
    }
    return { commitments, nullifiers };
  } finally {
    clearTimeout(timer);
  }
}

function computeNullifiersRoot(nullifiers: string[]): Field {
  const map = new MerkleMap();
  for (const n of nullifiers) {
    if (n) map.set(Field(n), Field(1));
  }
  return map.getRoot();
}

async function fetchArchivePoolEvents(
  t: TierRuntime,
  tierId: TierId,
  expectedCount: number,
  onChainRoot: Field,
  onChainNullifiersRoot: Field
): Promise<{ commitments: string[]; nullifiers: string[]; source: string }> {
  let bestCommitments: string[] = [];
  let bestNullifiers: string[] = [];
  let source = 'none';

  for (const archiveUrl of ARCHIVE_ENDPOINTS) {
    // Path A: o1js typed fetchEvents()
    try {
      setNetwork(RPC_ENDPOINTS[0], archiveUrl);
      const rawEvents = await withTimeout(t.zkApp!.fetchEvents(), 12000, `fetchEvents(${tierId})`);
      rawEvents.sort((a: any, b: any) => Number(a.blockHeight) - Number(b.blockHeight));
      const cList: string[] = [];
      const nList: string[] = [];
      for (const ev of rawEvents) {
        const raw = ev.event.data as unknown;
        const fieldVal = (Array.isArray(raw) ? raw[0] : raw) as { toString(): string };
        if (ev.type === 'deposit') cList.push(fieldVal.toString());
        if (ev.type === 'withdrawal') nList.push(fieldVal.toString());
      }
      if (cList.length > bestCommitments.length) bestCommitments = cList;
      if (nList.length > bestNullifiers.length) bestNullifiers = nList;
      if (
        (expectedCount === 0 || computeTreeRoot(cList, expectedCount).equals(onChainRoot).toBoolean()) &&
        computeNullifiersRoot(nList).equals(onChainNullifiersRoot).toBoolean()
      ) {
        return { commitments: cList, nullifiers: nList, source: 'o1js-fetchEvents' };
      }
    } catch (err: any) {
      log(`Archive fetchEvents(${tierId}) via ${archiveUrl} failed: ${err?.message || err}`);
    }

    // Path B: Direct GraphQL archive events query
    try {
      const gql = await queryArchiveGraphQLEvents(t.zkAppAddress!.toBase58(), archiveUrl, tierId);
      if (gql.commitments.length > bestCommitments.length) bestCommitments = gql.commitments;
      if (gql.nullifiers.length > bestNullifiers.length) bestNullifiers = gql.nullifiers;
      if (
        (expectedCount === 0 || computeTreeRoot(gql.commitments, expectedCount).equals(onChainRoot).toBoolean()) &&
        computeNullifiersRoot(gql.nullifiers).equals(onChainNullifiersRoot).toBoolean()
      ) {
        return { commitments: gql.commitments, nullifiers: gql.nullifiers, source: 'graphql-archive' };
      }
    } catch (err: any) {
      log(`Direct GraphQL archive sync(${tierId}) via ${archiveUrl} failed: ${err?.message || err}`);
    }
  }

  return { commitments: bestCommitments, nullifiers: bestNullifiers, source };
}

async function syncTierState(tierId: TierId, forceArchiveRebuild = false): Promise<TierRuntime> {
  const t = tiers[tierId];
  if (!t.deployed || !t.zkAppAddress || !t.zkApp) return t;

  try {
    const acct = await fetchAccountWithFallback(t.zkAppAddress, `fetchAccount(zkApp-${tierId})`);
    if (acct.error || !acct.account) {
      t.rpcError = `${t.label} zkApp not confirmed on Devnet yet`;
      return t;
    }

    const poolBalance = acct.account.balance.toString();
    const nextIndex = t.zkApp.nextIndex.get().toString();
    const count = Number(nextIndex);
    const onChainRoot = t.zkApp.commitmentsRoot.get();
    const onChainNullifiersRoot = t.zkApp.nullifiersRoot.get();
    const ledger = loadTierLedger(tierId);

    let ledgerChanged = false;
    for (let i = 0; i < count; i++) {
      const key = String(i);
      if (!ledger.commitments[key] && ledger.pending?.[key]) {
        ledger.commitments[key] = ledger.pending[key];
        delete ledger.pending[key];
        ledgerChanged = true;
      }
    }

    const localCommitments: string[] = [];
    if (!forceArchiveRebuild) {
      for (let i = 0; i < count; i++) {
        if (ledger.commitments[String(i)]) {
          localCommitments[i] = ledger.commitments[String(i)];
        }
      }
    }

    let commitmentsSynced =
      !forceArchiveRebuild && computeTreeRoot(localCommitments, count).equals(onChainRoot).toBoolean();
    let nullifiersSynced =
      !forceArchiveRebuild && computeNullifiersRoot(ledger.nullifiers).equals(onChainNullifiersRoot).toBoolean();
    let treeSynced = commitmentsSynced && nullifiersSynced;
    let archiveNullifiers: string[] = [];

    if (!treeSynced || forceArchiveRebuild) {
      const archiveData = await fetchArchivePoolEvents(t, tierId, count, onChainRoot, onChainNullifiersRoot);
      archiveNullifiers = archiveData.nullifiers;

      const archiveRootMatches =
        (count === 0 || computeTreeRoot(archiveData.commitments, count).equals(onChainRoot).toBoolean()) &&
        computeNullifiersRoot(archiveData.nullifiers).equals(onChainNullifiersRoot).toBoolean();

      if (forceArchiveRebuild && archiveRootMatches) {
        ledger.commitments = {};
        ledger.nullifiers = [];
        ledgerChanged = true;
      }

      for (let i = 0; i < count; i++) {
        if (archiveData.commitments[i]) {
          localCommitments[i] = archiveData.commitments[i];
          ledger.commitments[String(i)] = archiveData.commitments[i];
          ledgerChanged = true;
        }
      }

      for (const n of archiveNullifiers) {
        if (!ledger.nullifiers.includes(n)) {
          ledger.nullifiers.push(n);
          ledgerChanged = true;
        }
      }

      commitmentsSynced = computeTreeRoot(localCommitments, count).equals(onChainRoot).toBoolean();
      nullifiersSynced = computeNullifiersRoot(ledger.nullifiers).equals(onChainNullifiersRoot).toBoolean();
      treeSynced = commitmentsSynced && nullifiersSynced;
      if (forceArchiveRebuild) {
        log(
          `Force archive resync (${t.label}) via ${archiveData.source}: ${archiveData.commitments.length}/${count} deposits, ${ledger.nullifiers.length} nullifiers, synced=${treeSynced}`
        );
      }
    }

    if (ledgerChanged) saveTierLedger(tierId, ledger);
    const mergedNullifiers = Array.from(new Set([...archiveNullifiers, ...ledger.nullifiers]));

    t.poolBalance = poolBalance;
    t.nextIndex = nextIndex;
    t.commitments = localCommitments;
    t.nullifiers = mergedNullifiers;
    t.treeSynced = treeSynced;
    t.rpcError = treeSynced
      ? ''
      : `Local ${t.label} ledger out of sync — click Resync Ledger or upload note JSON.`;
  } catch (err: any) {
    t.rpcError = err?.message || 'RPC sync pending';
  }
  return t;
}

async function syncAllTiers() {
  await syncTierState('10');
  if (tiers['100'].deployed) await syncTierState('100');
}

async function prepareWithdrawal(note: any, recipientAddress: string, tierId: TierId) {
  const t = tiers[tierId];
  if (!t.deployed || !t.zkApp || !t.zkAppAddress) {
    throw new Error(`${t.label} pool contract is not deployed yet.`);
  }

  const recipient = PublicKey.fromBase58(recipientAddress);
  const synced = await syncTierState(tierId);
  const onChainCount = Number(synced.nextIndex);
  const leafIdxNum = Number(note.leafIndex);

  if (onChainCount === 0 || leafIdxNum >= onChainCount) {
    throw new Error(
      `${t.label} Deposit #${leafIdxNum} not confirmed on Devnet yet (on-chain count: ${onChainCount}). Wait ~3 mins.`
    );
  }

  await fetchAccountWithFallback(relayerAddress, 'fetchAccount(relayer)');
  const recAcct = await fetchAccountWithFallback(recipient, 'fetchAccount(recipient)');
  const isNewRecipient = Boolean(recAcct.error);

  const secret = Field(note.secret);
  const nullifierSecret = Field(note.nullifierSecret);
  const computedCommitment = Poseidon.hash([secret, nullifierSecret]);

  const tree = new MerkleTree(TREE_HEIGHT);
  for (let i = 0; i < onChainCount; i++) {
    if (synced.commitments[i]) tree.setLeaf(BigInt(i), Field(synced.commitments[i]));
  }
  tree.setLeaf(BigInt(leafIdxNum), computedCommitment);

  if (!tree.getRoot().equals(t.zkApp.commitmentsRoot.get()).toBoolean()) {
    throw new Error(`Local ${t.label} Merkle root mismatch — import earlier deposit note JSONs first.`);
  }

  const ledger = loadTierLedger(tierId);
  ledger.commitments[String(leafIdxNum)] = computedCommitment.toString();
  saveTierLedger(tierId, ledger);

  const nullifierMap = new MerkleMap();
  synced.nullifiers.forEach((n) => nullifierMap.set(Field(n), Field(1)));

  const nullifier = Poseidon.hash([nullifierSecret]);
  const membershipWitness = new PoolMerkleWitness(tree.getWitness(BigInt(leafIdxNum)));
  const nullifierWitness = nullifierMap.getWitness(nullifier);

  const [expectedNullifierRoot] = nullifierWitness.computeRootAndKey(Field(0));
  if (!expectedNullifierRoot.equals(t.zkApp.nullifiersRoot.get()).toBoolean()) {
    throw new Error('This withdrawal note has already been spent!');
  }

  return {
    tierRuntime: t,
    recipient,
    isNewRecipient,
    secret,
    nullifierSecret,
    nullifier,
    membershipWitness,
    nullifierWitness,
  };
}

async function executeRelayedWithdrawal(
  note: any,
  recipientAddress: string,
  tierId: TierId
): Promise<string> {
  const t = tiers[tierId];
  if (!t.circuitReady || !t.zkApp) {
    throw new Error(`${t.label} ZK circuit is still compiling on server.`);
  }
  if (proverBusy) throw new Error('Prover is busy with another proof — retry in 60s.');

  proverBusy = true;
  try {
    setProverStatus(`Step 1/4 (${t.label}): Syncing pool state & validating note...`);
    const prep = await prepareWithdrawal(note, recipientAddress, tierId);

    setProverStatus(`Step 2/4 (${t.label}): Constructing ZK withdrawal circuit...`);
    const tx = await Mina.transaction(
      { sender: relayerAddress, fee: 100000000 },
      async () => {
        if (prep.isNewRecipient) {
          AccountUpdate.fundNewAccount(relayerAddress);
        }
        await t.zkApp!.withdraw(
          prep.secret,
          prep.nullifierSecret,
          prep.membershipWitness,
          prep.nullifierWitness,
          prep.recipient,
          relayerAddress,
          UInt64.from(RELAYER_FEE_NANOMINA)
        );
      }
    );

    setProverStatus(`Step 3/4 (${t.label}): Generating Pickles ZK proof on Pi 4 (~60-90s)...`);
    await tx.prove();
    tx.sign([relayerKey]);

    setProverStatus(`Step 4/4 (${t.label}): Broadcasting relayed transaction to Devnet...`);
    let txHash = '';
    const rpcErrors: string[] = [];

    for (const rpcUrl of RPC_ENDPOINTS) {
      try {
        setNetwork(rpcUrl);
        const sentTx: any = await withTimeout(tx.send(), 45000, `tx.send(${rpcUrl})`);
        if (sentTx?.hash) {
          txHash = sentTx.hash;
          log(`Anonymous ${t.label} withdrawal broadcast succeeded: ${txHash}`);
          break;
        }
        if (sentTx?.errors?.length) {
          rpcErrors.push(`${rpcUrl}: ${JSON.stringify(sentTx.errors)}`);
        }
      } catch (e: any) {
        rpcErrors.push(`${rpcUrl}: ${e.message}`);
      }
    }

    if (!txHash) {
      throw new Error(`Devnet broadcast failed -> ${rpcErrors.join(' | ')}`);
    }

    const ledger = loadTierLedger(tierId);
    if (!ledger.nullifiers.includes(prep.nullifier.toString())) {
      ledger.nullifiers.push(prep.nullifier.toString());
      saveTierLedger(tierId, ledger);
    }

    return txHash;
  } finally {
    proverBusy = false;
    setProverStatus('Ready');
  }
}

async function processWithdrawalQueue() {
  if (proverBusy) return;
  const queue = loadQueue();
  const now = Date.now();

  const nextJob = queue.find((j) => {
    if (j.status !== 'queued' || now < j.executeAfter) return false;
    const tierId = j.tier || resolveNoteTier(decryptQueueNote(j.note));
    const t = tiers[tierId];
    return t.circuitReady && Number(t.nextIndex || 0) >= j.minPoolDeposits;
  });
  if (!nextJob || !nextJob.note) return;
  const decryptedNote = decryptQueueNote(nextJob.note);

  const tierId = nextJob.tier || resolveNoteTier(decryptedNote);
  nextJob.status = 'proving';
  saveQueue(queue);

  try {
    const hash = await executeRelayedWithdrawal(decryptedNote, nextJob.recipientAddress, tierId);
    const updated = loadQueue().map((item) =>
      item.id === nextJob.id
        ? { ...item, status: 'completed' as const, txHash: hash, note: undefined }
        : item
    );
    saveQueue(updated);
  } catch (err: any) {
    const updated = loadQueue().map((item) =>
      item.id === nextJob.id
        ? { ...item, status: 'failed' as const, error: err?.message || 'Queue execution failed' }
        : item
    );
    saveQueue(updated);
  }
}

syncAllTiers();
setInterval(syncAllTiers, 60000);
setInterval(processWithdrawalQueue, 10000);

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(payload));
}

function serveStatic(reqUrl: string, res: http.ServerResponse) {
  const safePath = path.normalize(reqUrl).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);
  if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

function serializeTier(t: TierRuntime) {
  return {
    tier: t.tier,
    label: t.label,
    denomination: t.denomination,
    relayerFee: RELAYER_FEE_NANOMINA,
    netPayout: t.netPayout,
    deployed: t.deployed,
    circuitReady: t.circuitReady,
    compileError: t.compileError,
    zkAppAddress: t.zkAppAddress ? t.zkAppAddress.toBase58() : '',
    poolBalance: t.poolBalance,
    nextIndex: t.nextIndex,
    treeSynced: t.treeSynced,
    rpcError: t.rpcError,
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return sendJson(res, 200, { ok: true });
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  try {
    if (!url.pathname.startsWith('/api/')) {
      return serveStatic(url.pathname, res);
    }

    if (url.pathname === '/api/resync-ledger' && req.method === 'POST') {
      let body: any = {};
      try {
        const raw = await readBody(req);
        if (raw) body = JSON.parse(raw);
      } catch {}

      const force = body?.force !== false;
      const requestedTier = body?.tier;
      const targetTiers: TierId[] =
        requestedTier === '10' || requestedTier === '100'
          ? [requestedTier]
          : (['10', '100'] as TierId[]).filter((id) => tiers[id].deployed);

      const results: Record<string, any> = {};
      for (const id of targetTiers) {
        const synced = await syncTierState(id, force);
        results[id] = {
          tier: id,
          treeSynced: synced.treeSynced,
          deposits: Number(synced.nextIndex || 0),
          nullifiers: synced.nullifiers.length,
          rpcError: synced.rpcError || null,
        };
      }

      return sendJson(res, 200, { ok: true, results });
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      const sanitizedQueue = loadQueue().map(({ note: _n, ...rest }) => ({
        ...rest,
        tier: rest.tier || '10',
      }));
      return sendJson(res, 200, {
        proverStatus,
        proverBusy,
        proxyActive: Boolean(process.env.PROXY_URL),
        relayerAddress: relayerAddress.toBase58(),
        tiers: {
          '10': serializeTier(tiers['10']),
          '100': serializeTier(tiers['100']),
        },
        queue: sanitizedQueue,
      });
    }

    if (url.pathname === '/api/import-note' && req.method === 'POST') {
      const { note, tier } = JSON.parse(await readBody(req));
      if (!note || note.leafIndex === undefined || !note.secret || !note.nullifierSecret) {
        return sendJson(res, 400, { error: 'Invalid note JSON format.' });
      }
      const tierId = resolveNoteTier(note, tier);
      const commitment = Poseidon.hash([
        Field(note.secret),
        Field(note.nullifierSecret),
      ]).toString();

      const ledger = loadTierLedger(tierId);
      ledger.commitments[String(note.leafIndex)] = commitment;
      saveTierLedger(tierId, ledger);

      const synced = await syncTierState(tierId);
      if (!synced.treeSynced) {
        return sendJson(res, 400, {
          error: `Note saved for ${synced.label}, but on-chain Merkle root still requires additional deposit notes.`,
        });
      }
      return sendJson(res, 200, { ok: true, tier: tierId, treeSynced: true });
    }

    if (url.pathname === '/api/check-account' && req.method === 'GET') {
      const addr = url.searchParams.get('address');
      if (!addr) return sendJson(res, 400, { error: 'Missing address' });
      const pub = PublicKey.fromBase58(addr);
      const acct = await fetchAccountWithFallback(pub, 'check-account');
      return sendJson(res, 200, {
        exists: !acct.error && Boolean(acct.account),
        balance: acct.error || !acct.account ? '0' : acct.account.balance.toString(),
      });
    }

    if (url.pathname === '/api/generate-wallet' && req.method === 'GET') {
      const key = PrivateKey.random();
      return sendJson(res, 200, {
        privateKey: key.toBase58(),
        publicKey: key.toPublicKey().toBase58(),
      });
    }

    if (url.pathname === '/api/build-deposit' && req.method === 'POST') {
      const { depositorAddress, tier } = JSON.parse(await readBody(req));
      const tierId: TierId = tier === '100' ? '100' : '10';
      const t = tiers[tierId];

      if (!t.deployed || !t.zkApp || !t.zkAppAddress) {
        return sendJson(res, 400, { error: `${t.label} pool is not deployed yet.` });
      }
      if (!t.circuitReady) {
        return sendJson(res, 503, { error: `${t.label} ZK circuit still compiling.` });
      }
      if (proverBusy) return sendJson(res, 429, { error: 'Prover busy — retry in 60s.' });

      const depositor = PublicKey.fromBase58(depositorAddress);

      proverBusy = true;
      try {
        setProverStatus(`Step 1/3 (${t.label}): Fetching pool & depositor accounts...`);
        const synced = await syncTierState(tierId);
        if (!synced.treeSynced) {
          throw new Error(`Local ${t.label} Merkle tree missing an earlier deposit. Import note JSON first.`);
        }

        const depAcct = await fetchAccountWithFallback(depositor, 'fetchAccount(depositor)');
        if (depAcct.error) throw new Error('Depositor wallet not found on Devnet.');

        setProverStatus(`Step 2/3 (${t.label}): Building Merkle witness & deposit tx...`);
        const tree = new MerkleTree(TREE_HEIGHT);
        for (let i = 0; i < Number(synced.nextIndex); i++) {
          if (synced.commitments[i]) tree.setLeaf(BigInt(i), Field(synced.commitments[i]));
        }

        const leafIndex = BigInt(synced.nextIndex);
        const secret = Field.random();
        const nullifierSecret = Field.random();
        const commitment = Poseidon.hash([secret, nullifierSecret]);
        const witness = new PoolMerkleWitness(tree.getWitness(leafIndex));

        const ledger = loadTierLedger(tierId);
        ledger.pending = ledger.pending || {};
        ledger.pending[leafIndex.toString()] = commitment.toString();
        saveTierLedger(tierId, ledger);

        const tx = await Mina.transaction(
          { sender: depositor, fee: 100000000 },
          async () => {
            await t.zkApp!.deposit(commitment, witness);
          }
        );

        setProverStatus(`Step 3/3 (${t.label}): Generating Pickles ZK deposit proof on Pi 4 (~60-90s)...`);
        await tx.prove();

        return sendJson(res, 200, {
          txJson: tx.toJSON(),
          note: {
            tier: tierId,
            denomination: t.denomination,
            zkAppAddress: t.zkAppAddress.toBase58(),
            leafIndex: leafIndex.toString(),
            secret: secret.toString(),
            nullifierSecret: nullifierSecret.toString(),
            commitment: commitment.toString(),
            createdAt: new Date().toISOString(),
          },
        });
      } finally {
        proverBusy = false;
        setProverStatus('Ready');
      }
    }

    if (url.pathname === '/api/relay-withdraw' && req.method === 'POST') {
      const { note, recipientAddress, tier } = JSON.parse(await readBody(req));
      const tierId = resolveNoteTier(note, tier);
      const hash = await executeRelayedWithdrawal(note, recipientAddress, tierId);
      return sendJson(res, 200, { hash, tier: tierId });
    }

    if (url.pathname === '/api/queue-withdraw' && req.method === 'POST') {
      const { note, recipientAddress, maxDelaySeconds, minPoolDeposits, tier } = JSON.parse(
        await readBody(req)
      );
      const tierId = resolveNoteTier(note, tier);
      await prepareWithdrawal(note, recipientAddress, tierId);

      const minWaitMs = 15_000;
      const maxWaitMs = Math.max(minWaitMs, Number(maxDelaySeconds || 60) * 1000);
      const randomWaitMs = Math.floor(minWaitMs + Math.random() * (maxWaitMs - minWaitMs));

      const job: QueuedWithdrawal = {
        id: `wd-${Date.now().toString(36)}`,
        tier: tierId,
        leafIndex: String(note.leafIndex),
        note: encryptQueueNote(note),
        recipientAddress: recipientAddress.trim(),
        executeAfter: Date.now() + randomWaitMs,
        minPoolDeposits: Math.max(1, Number(minPoolDeposits || 1)),
        status: 'queued',
        createdAt: new Date().toISOString(),
      };

      const queue = loadQueue().filter(
        (q) => !((q.tier || '10') === tierId && q.leafIndex === job.leafIndex && q.status !== 'completed')
      );
      queue.push(job);
      saveQueue(queue);

      return sendJson(res, 200, {
        id: job.id,
        tier: tierId,
        executeAfter: job.executeAfter,
        minPoolDeposits: job.minPoolDeposits,
      });
    }

    if (url.pathname === '/api/inspect-note' && req.method === 'POST') {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = inspectNoteAgainstLedger(parsed?.note, 'pool-ledger.json');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Failed to inspect note' }));
      }
      return;
    }

    if (url.pathname === '/api/clear-queue' && req.method === 'POST') {
      const current = loadQueue();
      const filtered = current.filter((item: any) => item.status === 'queued' || item.status === 'proving');
      saveQueue(filtered);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cleared: current.length - filtered.length, queue: filtered }));
      return;
    }

    if (url.pathname === '/api/cancel-queue' && req.method === 'POST') {
      const { id } = JSON.parse(await readBody(req));
      const updated = loadQueue().filter((q) => q.id !== id || q.status === 'proving');
      saveQueue(updated);
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err: any) {
    log(`API Error on ${url.pathname}: ${err.message}`);
    sendJson(res, 500, { error: err.message || 'Server error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log(`Mina Shielded Pool (10 & 100 MINA Multi-Tier Relayer) listening on http://0.0.0.0:${PORT}`);
});
