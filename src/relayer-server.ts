import { encryptQueueNote, decryptQueueNote, inspectNoteAgainstLedger } from './privacy-upgrades.js';
import crypto from 'crypto';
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
  ShieldedPoolV3,
  ShieldedPool100V3,
  PoolMerkleWitnessV3,
  TREE_HEIGHT,
  computeCommitmentV3,
  computeNullifierV3,
} from './ShieldedPoolV3.js';

type TierId = '10' | '100';

const PORT = 5173;
const MAX_BODY_BYTES = 64 * 1024;
const BROADCAST_CONFIRM_TIMEOUT_MS = 12 * 60 * 1000;
const MAX_QUEUE_ATTEMPTS = 3;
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
const LEDGER_FILE = 'pool-ledger-v3.json';
const QUEUE_FILE = 'withdrawal-queue-v3.json';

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
  leafIndex?: string;
  blind?: boolean;
  provedTxJson?: string;
  note?: any;
  nullifier?: string;
  recipientAddress?: string;
  executeAfter: number;
  minPoolDeposits: number;
  status: 'queued' | 'proving' | 'broadcast' | 'completed' | 'failed';
  createdAt: string;
  broadcastAt?: number;
  attempts?: number;
  txHash?: string;
  error?: string;
}

function writeJsonAtomic(filePath: string, data: unknown) {
  const serialized = JSON.stringify(data, null, 2);
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, 'utf8');
      JSON.parse(existing);
      fs.writeFileSync(`${filePath}.bak`, existing, { mode: 0o600 });
    } catch {}
  }
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, serialized, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function readJsonWithBackup<T>(filePath: string, fallback: T): { data: T; corrupted: boolean } {
  for (const candidate of [filePath, `${filePath}.bak`]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as T;
      if (candidate !== filePath) {
        log(`[WARN] Recovered ${filePath} from ${candidate}`);
      }
      return { data: parsed, corrupted: false };
    } catch (err: any) {
      log(`[ERROR] Failed parsing ${candidate}: ${err.message}`);
    }
  }
  const existed = fs.existsSync(filePath) || fs.existsSync(`${filePath}.bak`);
  return { data: fallback, corrupted: existed };
}

function emptyTierLedger(): SingleTierLedger {
  return { commitments: {}, pending: {}, nullifiers: [] };
}

function loadAllLedgers(): MultiTierLedger {
  const { data: parsed, corrupted } = readJsonWithBackup<any>(LEDGER_FILE, null);
  if (parsed) {
    if (parsed.tiers) {
      return {
        tiers: {
          '10': { ...emptyTierLedger(), ...(parsed.tiers['10'] || {}) },
          '100': { ...emptyTierLedger(), ...(parsed.tiers['100'] || {}) },
        },
      };
    }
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
    writeJsonAtomic(LEDGER_FILE, migrated);
    return migrated;
  }
  if (corrupted) {
    throw new Error(`Refusing to overwrite corrupted ${LEDGER_FILE} — inspect ${LEDGER_FILE}.bak manually.`);
  }
  return { tiers: { '10': emptyTierLedger(), '100': emptyTierLedger() } };
}

function loadTierLedger(tier: TierId): SingleTierLedger {
  return loadAllLedgers().tiers[tier];
}

function saveTierLedger(tier: TierId, data: SingleTierLedger) {
  const all = loadAllLedgers();
  all.tiers[tier] = data;
  writeJsonAtomic(LEDGER_FILE, all);
}

function loadQueue(): QueuedWithdrawal[] {
  const { data, corrupted } = readJsonWithBackup<QueuedWithdrawal[]>(QUEUE_FILE, []);
  if (corrupted) {
    throw new Error(`Refusing to overwrite corrupted ${QUEUE_FILE} — inspect ${QUEUE_FILE}.bak manually.`);
  }
  return Array.isArray(data) ? data : [];
}

function saveQueue(items: QueuedWithdrawal[]) {
  writeJsonAtomic(QUEUE_FILE, items);
}

const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const feePayerKeyData = JSON.parse(
  fs.readFileSync(config.deployAliases.devnet.feepayerKeyPath, 'utf8')
);
const relayerKey = PrivateKey.fromBase58(feePayerKeyData.privateKey);
const relayerAddress = relayerKey.toPublicKey();

function recoverStaleQueueJobs() {
  try {
    const queue = loadQueue();
    let changed = false;
    for (const job of queue) {
      if (job.status === 'proving') {
        job.status = 'queued';
        job.error = 'Recovered after relayer restart';
        changed = true;
      }
    }
    if (changed) {
      saveQueue(queue);
      log('Recovered stale proving queue job(s) back to queued');
    }
  } catch (err: any) {
    log(`Queue startup recovery check warning: ${err.message}`);
  }
}
recoverStaleQueueJobs();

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
  zkApp: ShieldedPoolV3 | ShieldedPool100V3 | null;
  recentRoots: string[];
  circuitReady: boolean;
  compileError: string;
  poolBalance: string;
  nextIndex: string;
  commitments: string[];
  nullifiers: string[];
  treeSynced: boolean;
  rpcError: string;
}

const deployed10 = JSON.parse(fs.readFileSync(fs.existsSync('zkapp-v3-10.json') ? 'zkapp-v3-10.json' : 'zkapp-v2.json', 'utf8'));
const addr10 = PublicKey.fromBase58(deployed10.zkAppAddress);

const deployed100File = fs.existsSync('zkapp-v3-100.json') ? 'zkapp-v3-100.json' : 'zkapp-100.json';
const deployed100 = fs.existsSync(deployed100File)
  ? JSON.parse(fs.readFileSync(deployed100File, 'utf8'))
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
    zkApp: new ShieldedPoolV3(addr10),
    circuitReady: false,
    compileError: '',
    poolBalance: '0',
    nextIndex: '0',
    commitments: [],
    nullifiers: [],
    treeSynced: true,
    recentRoots: [],
    rpcError: '',
  },
  '100': {
    tier: '100',
    label: '100 MINA',
    denomination: '100000000000',
    netPayout: '98.8',
    deployed: Boolean(addr100),
    zkAppAddress: addr100,
    zkApp: addr100 ? new ShieldedPool100V3(addr100) : null,
    circuitReady: false,
    compileError: '',
    poolBalance: '0',
    nextIndex: '0',
    commitments: [],
    nullifiers: [],
    treeSynced: true,
    recentRoots: [],
    rpcError: addr100 ? '' : 'Not deployed yet',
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
    fs.mkdirSync('./cache-v3-10', { recursive: true });
    setProverStatus('Loading 10 MINA ZK circuit from ./cache...');
    await ShieldedPoolV3.compile({ cache: Cache.FileSystem('./cache-v3-10') });
    tiers['10'].circuitReady = true;
    log('10 MINA circuit ready');
  } catch (err: any) {
    tiers['10'].compileError = err?.message || String(err);
    log(`10 MINA compile failed: ${tiers['10'].compileError}`);
  }

  if (tiers['100'].deployed) {
    try {
      fs.mkdirSync('./cache-v3-100', { recursive: true });
      setProverStatus('Loading 100 MINA ZK circuit from ./cache-100...');
      await ShieldedPool100V3.compile({ cache: Cache.FileSystem('./cache-v3-100') });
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

function computeNullifierRoot(nullifiers: string[]): Field {
  const map = new MerkleMap();
  for (const n of nullifiers) {
    if (n) map.set(Field(n), Field(1));
  }
  return map.getRoot();
}

async function queryArchiveGraphQLEvents(
  zkAppAddress: string,
  archiveUrl: string
): Promise<{ commitments: string[]; nullifiers: string[] }> {
  const query = `
    query GetPoolEvents($address: String!) {
      events(input: { address: $address }) {
        blockInfo { height }
        eventData {
          transactionInfo { status }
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
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json: any = await resp.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      throw new Error(json.errors[0]?.message || 'GraphQL error');
    }
    const blocks = Array.isArray(json?.data?.events) ? [...json.data.events] : [];
    blocks.sort((a: any, b: any) => Number(a?.blockInfo?.height || 0) - Number(b?.blockInfo?.height || 0));
    const commitments: string[] = [];
    const nullifiers: string[] = [];
    for (const blk of blocks) {
      for (const ev of Array.isArray(blk?.eventData) ? blk.eventData : []) {
        const status = String(ev?.transactionInfo?.status || 'APPLIED').toUpperCase();
        if (status !== 'APPLIED') continue;
        const data = Array.isArray(ev?.data) ? ev.data : [];
        if (data.length >= 2 && String(data[0]) === '0') commitments.push(String(data[1]));
        else if (data.length >= 2 && String(data[0]) === '1') nullifiers.push(String(data[1]));
      }
    }
    return { commitments, nullifiers };
  } finally {
    clearTimeout(timer);
  }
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
        computeNullifierRoot(nList).equals(onChainNullifiersRoot).toBoolean()
      ) {
        return { commitments: cList, nullifiers: nList, source: 'o1js-fetchEvents' };
      }
    } catch {}
    try {
      const gql = await queryArchiveGraphQLEvents(t.zkAppAddress!.toBase58(), archiveUrl);
      if (gql.commitments.length > bestCommitments.length) bestCommitments = gql.commitments;
      if (gql.nullifiers.length > bestNullifiers.length) bestNullifiers = gql.nullifiers;
      if (
        (expectedCount === 0 || computeTreeRoot(gql.commitments, expectedCount).equals(onChainRoot).toBoolean()) &&
        computeNullifierRoot(gql.nullifiers).equals(onChainNullifiersRoot).toBoolean()
      ) {
        return { commitments: gql.commitments, nullifiers: gql.nullifiers, source: 'graphql-archive' };
      }
    } catch {}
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
    const onChainCommitmentsRoot = t.zkApp.commitmentsRoot.get();
    const onChainNullifiersRoot = t.zkApp.nullifiersRoot.get();
    const ledger = loadTierLedger(tierId);

    let ledgerChanged = false;

    const candidateCommitments: string[] = [];
    let hasPendingPromotion = false;
    for (let i = 0; i < count; i++) {
      const key = String(i);
      if (ledger.commitments[key]) {
        candidateCommitments[i] = ledger.commitments[key];
      } else if (ledger.pending?.[key]) {
        candidateCommitments[i] = ledger.pending[key];
        hasPendingPromotion = true;
      }
    }

    if (hasPendingPromotion && computeTreeRoot(candidateCommitments, count).equals(onChainCommitmentsRoot).toBoolean()) {
      for (let i = 0; i < count; i++) {
        const key = String(i);
        if (!ledger.commitments[key] && ledger.pending?.[key]) {
          ledger.commitments[key] = ledger.pending[key];
          delete ledger.pending[key];
          ledgerChanged = true;
        }
      }
    }

    const localCommitments: string[] = [];
    if (!forceArchiveRebuild) {
      for (let i = 0; i < count; i++) {
        if (ledger.commitments[String(i)]) localCommitments[i] = ledger.commitments[String(i)];
      }
    }

    let treeSynced = !forceArchiveRebuild && computeTreeRoot(localCommitments, count).equals(onChainCommitmentsRoot).toBoolean();
    let nullifierSynced = !forceArchiveRebuild && computeNullifierRoot(ledger.nullifiers).equals(onChainNullifiersRoot).toBoolean();

    if (!treeSynced || !nullifierSynced || forceArchiveRebuild) {
      const archiveData = await fetchArchivePoolEvents(t, tierId, count, onChainCommitmentsRoot, onChainNullifiersRoot);
      const archiveMatches =
        (count === 0 || computeTreeRoot(archiveData.commitments, count).equals(onChainCommitmentsRoot).toBoolean()) &&
        computeNullifierRoot(archiveData.nullifiers).equals(onChainNullifiersRoot).toBoolean();

      if (forceArchiveRebuild && archiveMatches) {
        ledger.commitments = {};
        ledger.nullifiers = [];
        ledgerChanged = true;
      }
      for (let i = 0; i < count; i++) {
        if (archiveData.commitments[i] && ledger.commitments[String(i)] !== archiveData.commitments[i]) {
          localCommitments[i] = archiveData.commitments[i];
          ledger.commitments[String(i)] = archiveData.commitments[i];
          if (ledger.pending?.[String(i)]) delete ledger.pending[String(i)];
          ledgerChanged = true;
        }
      }
      if (archiveData.nullifiers.length > 0) {
        const merged = Array.from(new Set([...ledger.nullifiers, ...archiveData.nullifiers]));
        if (merged.length !== ledger.nullifiers.length) {
          ledger.nullifiers = merged;
          ledgerChanged = true;
        }
      }
      treeSynced = computeTreeRoot(localCommitments, count).equals(onChainCommitmentsRoot).toBoolean();
      nullifierSynced = computeNullifierRoot(ledger.nullifiers).equals(onChainNullifiersRoot).toBoolean();
    }

    if (ledgerChanged) saveTierLedger(tierId, ledger);

    t.poolBalance = poolBalance;
    t.nextIndex = nextIndex;
    t.recentRoots = [t.zkApp.commitmentsRoot.get().toString(), t.zkApp.prevRoot1.get().toString(), t.zkApp.prevRoot2.get().toString(), t.zkApp.prevRoot3.get().toString(), t.zkApp.prevRoot4.get().toString(), t.zkApp.prevRoot5.get().toString()];
    t.commitments = localCommitments;
    t.nullifiers = [...ledger.nullifiers];
    t.treeSynced = treeSynced && nullifierSynced;
    t.rpcError = t.treeSynced
      ? ''
      : `Local ${t.label} ledger out of sync with on-chain state — import note JSON or wait for archive sync.`;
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
  const computedCommitment = computeCommitmentV3(secret, nullifierSecret);

  const tree = new MerkleTree(TREE_HEIGHT);
  for (let i = 0; i < onChainCount; i++) {
    if (synced.commitments[i]) tree.setLeaf(BigInt(i), Field(synced.commitments[i]));
  }
  tree.setLeaf(BigInt(leafIdxNum), computedCommitment);

  if (!tree.getRoot().equals(t.zkApp.commitmentsRoot.get()).toBoolean()) {
    throw new Error(`Local ${t.label} Merkle root mismatch — import earlier deposit note JSONs first.`);
  }

  const ledger = loadTierLedger(tierId);
  if (ledger.commitments[String(leafIdxNum)] !== computedCommitment.toString()) {
    ledger.commitments[String(leafIdxNum)] = computedCommitment.toString();
    saveTierLedger(tierId, ledger);
  }

  const nullifierMap = new MerkleMap();
  synced.nullifiers.forEach((n) => nullifierMap.set(Field(n), Field(1)));

  const nullifier = computeNullifierV3(nullifierSecret);
  const membershipWitness = new PoolMerkleWitnessV3(tree.getWitness(BigInt(leafIdxNum)));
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


function validateBlindWithdrawalTx(txJson: string, tierId: TierId): { tx: any; nullifier: string } {
  const t = tiers[tierId];
  if (!t.deployed || !t.zkAppAddress) throw new Error(`${t.label} v3 pool not deployed.`);
  const parsed = typeof txJson === "string" ? JSON.parse(txJson) : txJson;
  const relayerB58 = relayerAddress.toBase58();
  const zkAppB58 = t.zkAppAddress.toBase58();
  if (parsed?.feePayer?.body?.publicKey !== relayerB58) throw new Error("Invalid feePayer public key on blind tx.");
  if (BigInt(parsed?.feePayer?.body?.fee || "0") > 250_000_000n) throw new Error("Gas fee exceeds 0.25 MINA limit.");
  const updates = Array.isArray(parsed?.accountUpdates) ? parsed.accountUpdates : [];
  const zkUpdate = updates.find((u: any) => u?.body?.publicKey === zkAppB58);
  if (!zkUpdate || !zkUpdate?.authorization?.proof) throw new Error("Missing or unproved zkApp withdrawal update.");
  const expectedDenom = BigInt(t.denomination);
  const expectedFee = BigInt(RELAYER_FEE_NANOMINA);
  const expectedPayout = expectedDenom - expectedFee;
  const zkDelta = BigInt(zkUpdate.body.balanceChange.magnitude) * (zkUpdate.body.balanceChange.sgn === "Negative" ? -1n : 1n);
  if (zkDelta !== -expectedDenom) throw new Error("zkApp withdrawal amount mismatch.");
  let relayerNet = 0n;
  let recipientFound = false;
  for (const u of updates) {
    const pk = u?.body?.publicKey;
    const delta = BigInt(u?.body?.balanceChange?.magnitude || "0") * (u?.body?.balanceChange?.sgn === "Negative" ? -1n : 1n);
    if (pk === relayerB58) {
      const isSigned = u?.body?.authorizationKind?.isSigned === true;
      if (isSigned) {
        if (delta !== -1_000_000_000n || u?.body?.incrementNonce) throw new Error("Unsafe signed relayer AccountUpdate.");
      } else if (u?.body?.useFullCommitment) {
        throw new Error("Unsafe unsigned relayer AccountUpdate flags.");
      }
      relayerNet += delta;
    } else if (pk !== zkAppB58) {
      if (delta === expectedPayout && u?.body?.authorizationKind?.isSigned !== true) recipientFound = true;
      else if (delta !== 0n) throw new Error("Unexpected recipient payout amount or authorization.");
    }
  }
  if (!recipientFound) throw new Error("Missing valid recipient payout update.");
  if (relayerNet !== expectedFee && relayerNet !== expectedFee - 1_000_000_000n) {
    throw new Error(`Relayer fee compensation mismatch (net=${relayerNet.toString()}).`);
  }
  const events = Array.isArray(zkUpdate?.body?.events) ? zkUpdate.body.events : [];
  const wdEv = events.find((e: any) => Array.isArray(e) && e.length >= 2 && String(e[0]) === "1");
  return { tx: Mina.Transaction.fromJSON(parsed), nullifier: wdEv ? String(wdEv[1]) : "" };
}

async function signAndBroadcastBlindTx(txJson: string, tierId: TierId): Promise<{ txHash: string; nullifier: string }> {
  const { tx, nullifier } = validateBlindWithdrawalTx(txJson, tierId);
  const relayerAcct = await fetchAccountWithFallback(relayerAddress, "fetchAccount(relayer-blind)");
  if (relayerAcct.error || !relayerAcct.account) throw new Error("Relayer account unreachable on Devnet.");
  tx.transaction.feePayer.body.nonce = relayerAcct.account.nonce;
  tx.transaction.feePayer.lazyAuthorization = { kind: "lazy-signature" };
  for (const au of tx.transaction.accountUpdates) {
    if (
      au.body.publicKey.equals(relayerAddress).toBoolean() &&
      au.body.authorizationKind.isSigned.toBoolean()
    ) {
      au.lazyAuthorization = { kind: "lazy-signature" };
    }
  }
  tx.sign([relayerKey]);
  let txHash = "";
  const rpcErrors: string[] = [];
  for (const rpcUrl of RPC_ENDPOINTS) {
    try {
      setNetwork(rpcUrl);
      const sentTx: any = await withTimeout(tx.send(), 45000, `blind-tx.send(${rpcUrl})`);
      if (sentTx?.hash) { txHash = sentTx.hash; log(`Blind ${tierId} MINA withdrawal broadcast: ${txHash}`); break; }
      if (sentTx?.errors?.length) rpcErrors.push(`${rpcUrl}: ${JSON.stringify(sentTx.errors)}`);
    } catch (e: any) { rpcErrors.push(`${rpcUrl}: ${e.message}`); }
  }
  if (!txHash) throw new Error(`Blind broadcast failed -> ${rpcErrors.join(" | ")}`);
  return { txHash, nullifier };
}

async function executeRelayedWithdrawal(
  note: any,
  recipientAddress: string,
  tierId: TierId
): Promise<{ txHash: string; nullifier: string }> {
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

    setProverStatus(`Step 3/4 (${t.label}): Generating Pickles ZK proof (~60-90s)...`);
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

    return { txHash, nullifier: prep.nullifier.toString() };
  } finally {
    proverBusy = false;
    setProverStatus('Ready');
  }
}

async function processWithdrawalQueue() {
  const queue = loadQueue();
  let queueChanged = false;
  const now = Date.now();

  // 1. Check confirmation status for any broadcast jobs before purging notes or adding nullifiers
  for (const job of queue) {
    if (job.status !== 'broadcast' || (!job.note && !job.blind)) continue;
    try {
      const decryptedNote = job.blind ? null : decryptQueueNote(job.note, relayerKey.toBase58());
      const tierId = job.tier || resolveNoteTier(decryptedNote);
      const nullifier = job.nullifier || (decryptedNote ? computeNullifierV3(Field(decryptedNote.nullifierSecret)).toString() : "");
      const synced = await syncTierState(tierId);

      if (synced.nullifiers.includes(nullifier)) {
        const ledger = loadTierLedger(tierId);
        if (!ledger.nullifiers.includes(nullifier)) {
          ledger.nullifiers.push(nullifier);
          saveTierLedger(tierId, ledger);
        }
        job.status = 'completed';
        job.note = undefined;
        job.provedTxJson = undefined;
        job.leafIndex = undefined;
        job.recipientAddress = undefined;
        job.error = undefined;
        queueChanged = true;
        log(`Queue job ${job.id} confirmed on-chain (${job.txHash}); encrypted note purged.`);
      } else if (job.broadcastAt && now - job.broadcastAt > BROADCAST_CONFIRM_TIMEOUT_MS) {
        const attempts = (job.attempts || 1) + 1;
        if (attempts > MAX_QUEUE_ATTEMPTS) {
          job.status = 'failed';
          job.error = 'Transaction not confirmed after 3 broadcast attempts';
        } else {
          job.status = 'queued';
          job.attempts = attempts;
          job.txHash = undefined;
          job.broadcastAt = undefined;
          job.error = `Re-queued for attempt ${attempts}/${MAX_QUEUE_ATTEMPTS} after unconfirmed broadcast`;
        }
        queueChanged = true;
      }
    } catch (err: any) {
      log(`Queue confirmation check error for ${job.id}: ${err.message}`);
    }
  }

  if (queueChanged) {
    saveQueue(queue);
  }

  if (proverBusy) return;

  // 2. Pick next eligible queued job
  const nextJob = queue.find((j) => {
    if (j.status !== 'queued' || now < j.executeAfter || (!j.note && !j.provedTxJson)) return false;
    try {
      const tierId = j.tier || (j.note ? resolveNoteTier(decryptQueueNote(j.note, relayerKey.toBase58())) : '10');
      const t = tiers[tierId];
      const unspentCount = Math.max(0, Number(t.nextIndex || 0) - t.nullifiers.length);
      return (j.blind || t.circuitReady) && unspentCount >= j.minPoolDeposits;
    } catch { return false; }
  });
  if (!nextJob || (!nextJob.blind && (!nextJob.note || !nextJob.recipientAddress))) return;

  let decryptedNote: any = null;
  if (!nextJob.blind) {
    try { decryptedNote = decryptQueueNote(nextJob.note, relayerKey.toBase58()); } catch (err: any) {
      nextJob.status = 'failed'; nextJob.error = `Queue note decryption failed: ${err.message}`; saveQueue(queue); return;
    }
  }
  const tierId = nextJob.tier || resolveNoteTier(decryptedNote);
  nextJob.status = 'proving'; saveQueue(queue);
  try {
    const { txHash, nullifier } = nextJob.blind && nextJob.provedTxJson
      ? await signAndBroadcastBlindTx(nextJob.provedTxJson, tierId)
      : await executeRelayedWithdrawal(decryptedNote, nextJob.recipientAddress!, tierId);
    const updated = loadQueue().map((item) =>
      item.id === nextJob.id
        ? {
            ...item,
            status: 'broadcast' as const,
            txHash,
            nullifier,
            broadcastAt: Date.now(),
            attempts: item.attempts || 1,
            error: undefined,
          }
        : item
    );
    saveQueue(updated);
  } catch (err: any) {
    const attempts = (nextJob.attempts || 0) + 1;
    const retryable = attempts < MAX_QUEUE_ATTEMPTS;
    const updated = loadQueue().map((item) =>
      item.id === nextJob.id
        ? {
            ...item,
            status: retryable ? ('queued' as const) : ('failed' as const),
            attempts,
            executeAfter: retryable ? Date.now() + 30_000 : item.executeAfter,
            error: err?.message || 'Queue execution failed',
          }
        : item
    );
    saveQueue(updated);
  }
}

syncAllTiers().catch((err) => log(`Initial sync error: ${err.message}`));
setInterval(() => {
  syncAllTiers().catch((err) => log(`Periodic sync error: ${err.message}`));
}, 60000);
setInterval(() => {
  processWithdrawalQueue().catch((err) => log(`Queue processor error: ${err.message}`));
}, 10000);

function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let received = 0;
    req.setTimeout(15000, () => {
      req.destroy(new Error('Request body read timed out'));
    });
    req.on('data', (chunk: Buffer | string) => {
      received += Buffer.byteLength(chunk);
      if (received > maxBytes) {
        req.destroy(new Error(`Request payload exceeds ${maxBytes} bytes`));
        return;
      }
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    ...extra,
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(
    status,
    securityHeaders({
      'Content-Type': 'application/json',
    })
  );
  res.end(JSON.stringify(payload));
}

function serveStatic(reqUrl: string, res: http.ServerResponse) {
  const safePath = path.normalize(reqUrl).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);
  if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }
  const ext = path.extname(filePath);
  res.writeHead(
    200,
    securityHeaders({
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    })
  );
  fs.createReadStream(filePath).pipe(res);
}

function serializeTier(t: TierRuntime) {
  const totalDeposits = Number(t.nextIndex || 0);
  const unspentCount = Math.max(0, totalDeposits - t.nullifiers.length);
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
    recentRoots: t.recentRoots,
    poolBalance: t.poolBalance,
    nextIndex: t.nextIndex,
    unspentCount,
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
      const sanitizedQueue = loadQueue().map(
        ({ note: _n, leafIndex: _l, recipientAddress: _r, nullifier: _u, ...rest }) => ({
          ...rest,
          tier: rest.tier || '10',
        })
      );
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
      const t = tiers[tierId];
      if (!t.deployed || !t.zkApp || !t.zkAppAddress) {
        return sendJson(res, 400, { error: `${t.label} pool is not deployed.` });
      }

      const leafIdx = Number(note.leafIndex);
      if (!Number.isInteger(leafIdx) || leafIdx < 0) {
        return sendJson(res, 400, { error: 'Invalid leafIndex in note.' });
      }

      const commitment = Poseidon.hash([
        Field(note.secret),
        Field(note.nullifierSecret),
      ]).toString();

      await syncTierState(tierId);
      const count = Number(t.nextIndex || 0);
      if (leafIdx >= count) {
        return sendJson(res, 400, {
          error: `Leaf #${leafIdx} exceeds on-chain deposit count (${count}) for ${t.label}.`,
        });
      }

      const candidateCommitments = [...t.commitments];
      candidateCommitments[leafIdx] = commitment;
      const rootMatches = computeTreeRoot(candidateCommitments, count)
        .equals(t.zkApp.commitmentsRoot.get())
        .toBoolean();

      if (!rootMatches && candidateCommitments.filter(Boolean).length === count) {
        return sendJson(res, 400, {
          error: `Note commitment does not match on-chain Merkle root for ${t.label} leaf #${leafIdx}.`,
        });
      }

      const ledger = loadTierLedger(tierId);
      ledger.commitments[String(leafIdx)] = commitment;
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
        const commitment = computeCommitmentV3(secret, nullifierSecret);
        const witness = new PoolMerkleWitnessV3(tree.getWitness(leafIndex));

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

        setProverStatus(`Step 3/3 (${t.label}): Generating Pickles ZK deposit proof (~60-90s)...`);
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


    if ((url.pathname === '/api/commitments/10' || url.pathname === '/api/commitments/100') && req.method === 'GET') {
      const tierId: TierId = url.pathname.endsWith('/100') ? '100' : '10';
      const t = await syncTierState(tierId);
      return sendJson(res, 200, { tier: tierId, zkAppAddress: t.zkAppAddress ? t.zkAppAddress.toBase58() : '', nextIndex: t.nextIndex, commitments: t.commitments, nullifiers: t.nullifiers, recentRoots: t.recentRoots, treeSynced: t.treeSynced });
    }
    if (url.pathname === '/api/record-pending-commitment' && req.method === 'POST') {
      const { tier, leafIndex, commitment } = JSON.parse(await readBody(req));
      const tierId: TierId = tier === '100' ? '100' : '10';
      if (leafIndex != null && commitment) {
        const ledger = loadTierLedger(tierId);
        ledger.pending = ledger.pending || {};
        ledger.pending[String(leafIndex)] = String(commitment);
        saveTierLedger(tierId, ledger);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/blind-relay' && req.method === 'POST') {
      const { txJson, tier } = JSON.parse(await readBody(req, 256 * 1024));
      const tierId: TierId = tier === '100' ? '100' : '10';
      const { txHash } = await signAndBroadcastBlindTx(txJson, tierId);
      return sendJson(res, 200, { hash: txHash, tier: tierId, blind: true });
    }
    if (url.pathname === '/api/blind-queue' && req.method === 'POST') {
      const { txJson, tier, maxDelaySeconds, minPoolDeposits } = JSON.parse(await readBody(req, 256 * 1024));
      const tierId: TierId = tier === '100' ? '100' : '10';
      const { nullifier } = validateBlindWithdrawalTx(txJson, tierId);
      const minWaitMs = 15_000;
      const maxWaitMs = Math.max(minWaitMs, Number(maxDelaySeconds || 60) * 1000);
      const job: QueuedWithdrawal = {
        id: `wd-${Date.now().toString(36)}`, tier: tierId, blind: true,
        provedTxJson: typeof txJson === 'string' ? txJson : JSON.stringify(txJson), nullifier,
        executeAfter: Date.now() + minWaitMs + crypto.randomInt(0, Math.max(1, maxWaitMs - minWaitMs) + 1),
        minPoolDeposits: Math.max(1, Number(minPoolDeposits || 1)), status: 'queued', attempts: 0, createdAt: new Date().toISOString(),
      };
      const queue = loadQueue().filter((q) => !(q.nullifier && q.nullifier === nullifier && q.status !== 'completed'));
      queue.push(job); saveQueue(queue);
      return sendJson(res, 200, { id: job.id, tier: tierId, blind: true, executeAfter: job.executeAfter, minPoolDeposits: job.minPoolDeposits });
    }

    if (url.pathname === '/api/relay-withdraw' && req.method === 'POST') {
      const { note, recipientAddress, tier } = JSON.parse(await readBody(req));
      const tierId = resolveNoteTier(note, tier);
      const { txHash } = await executeRelayedWithdrawal(note, recipientAddress, tierId);
      return sendJson(res, 200, { hash: txHash, tier: tierId });
    }

    if (url.pathname === '/api/queue-withdraw' && req.method === 'POST') {
      const { note, recipientAddress, maxDelaySeconds, minPoolDeposits, tier } = JSON.parse(
        await readBody(req)
      );
      const tierId = resolveNoteTier(note, tier);
      const prep = await prepareWithdrawal(note, recipientAddress, tierId);

      const minWaitMs = 15_000;
      const maxWaitMs = Math.max(minWaitMs, Number(maxDelaySeconds || 60) * 1000);
      const span = Math.max(1, maxWaitMs - minWaitMs);
      const randomWaitMs = minWaitMs + crypto.randomInt(0, span + 1);

      const job: QueuedWithdrawal = {
        id: `wd-${Date.now().toString(36)}`,
        tier: tierId,
        leafIndex: String(note.leafIndex),
        note: encryptQueueNote(note, relayerKey.toBase58()),
        nullifier: prep.nullifier.toString(),
        recipientAddress: recipientAddress.trim(),
        executeAfter: Date.now() + randomWaitMs,
        minPoolDeposits: Math.max(1, Number(minPoolDeposits || 1)),
        status: 'queued',
        attempts: 0,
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
        const parsed = JSON.parse(await readBody(req));
        const result = inspectNoteAgainstLedger(parsed?.note, LEDGER_FILE);
        return sendJson(res, 200, result);
      } catch (err: any) {
        return sendJson(res, 400, { error: err?.message || 'Failed to inspect note' });
      }
    }

    if (url.pathname === '/api/clear-queue' && req.method === 'POST') {
      const current = loadQueue();
      const filtered = current.filter(
        (item) => item.status === 'queued' || item.status === 'proving' || item.status === 'broadcast'
      );
      saveQueue(filtered);
      const sanitized = filtered.map(
        ({ note: _n, provedTxJson: _p, leafIndex: _l, recipientAddress: _r, nullifier: _u, ...rest }) => rest
      );
      return sendJson(res, 200, {
        ok: true,
        cleared: current.length - filtered.length,
        queue: sanitized,
      });
    }

    if (url.pathname === '/api/cancel-queue' && req.method === 'POST') {
      const { id } = JSON.parse(await readBody(req));
      const updated = loadQueue().filter(
        (q) => q.id !== id || q.status === 'proving' || q.status === 'broadcast'
      );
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
