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
  PoolMerkleWitness,
  TREE_HEIGHT,
} from './ShieldedPool.js';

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
const ARCHIVE_ENDPOINTS = ['https://api.minascan.io/archive/devnet/v1/graphql'];
const RELAYER_FEE_NANOMINA = '1200000000';
const LEDGER_FILE = 'pool-ledger.json';

interface LedgerData {
  commitments: Record<string, string>;
  pending?: Record<string, string>;
  nullifiers: string[];
}

function loadLedger(): LedgerData {
  try {
    if (fs.existsSync(LEDGER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
      return {
        commitments: parsed.commitments || {},
        pending: parsed.pending || {},
        nullifiers: parsed.nullifiers || [],
      };
    }
  } catch {}
  return { commitments: {}, pending: {}, nullifiers: [] };
}

function saveLedger(data: LedgerData) {
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(data, null, 2));
}

const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const feePayerKeyData = JSON.parse(
  fs.readFileSync(config.deployAliases.devnet.feepayerKeyPath, 'utf8')
);
const relayerKey = PrivateKey.fromBase58(feePayerKeyData.privateKey);
const relayerAddress = relayerKey.toPublicKey();

const deployed = JSON.parse(fs.readFileSync('zkapp-v2.json', 'utf8'));
const zkAppAddress = PublicKey.fromBase58(deployed.zkAppAddress);

function setNetwork(rpcUrl = RPC_ENDPOINTS[0], archiveUrl = ARCHIVE_ENDPOINTS[0]) {
  Mina.setActiveInstance(Mina.Network({ mina: rpcUrl, archive: archiveUrl }));
}

setNetwork();
const zkApp = new ShieldedPool(zkAppAddress);

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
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

let circuitReady = false;
let compileError = '';
let proverStatus = 'Idle';

function setProverStatus(status: string) {
  proverStatus = status;
  log(status);
}

fs.mkdirSync('./cache', { recursive: true });
setProverStatus('Loading ShieldedPool ZK circuit from ./cache...');
ShieldedPool.compile({ cache: Cache.FileSystem('./cache') })
  .then(() => {
    circuitReady = true;
    setProverStatus('Ready');
  })
  .catch((err) => {
    compileError = err?.message || String(err);
    setProverStatus(`Compile failed: ${compileError}`);
  });

let chainState = {
  poolBalance: '0',
  nextIndex: '0',
  commitments: [] as string[],
  nullifiers: [] as string[],
  treeSynced: true,
  rpcError: '',
};

function computeTreeRoot(commitments: string[], count: number): Field {
  const tree = new MerkleTree(TREE_HEIGHT);
  for (let i = 0; i < count; i++) {
    if (commitments[i]) tree.setLeaf(BigInt(i), Field(commitments[i]));
  }
  return tree.getRoot();
}

async function syncChainState() {
  try {
    const acct = await fetchAccountWithFallback(zkAppAddress, 'fetchAccount(zkApp)');
    if (acct.error || !acct.account) {
      chainState.rpcError = 'zkApp not confirmed on Devnet yet';
      return chainState;
    }

    const poolBalance = acct.account.balance.toString();
    const nextIndex = zkApp.nextIndex.get().toString();
    const count = Number(nextIndex);
    const onChainRoot = zkApp.commitmentsRoot.get();
    const ledger = loadLedger();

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
    for (let i = 0; i < count; i++) {
      if (ledger.commitments[String(i)]) {
        localCommitments[i] = ledger.commitments[String(i)];
      }
    }

    let treeSynced = computeTreeRoot(localCommitments, count).equals(onChainRoot).toBoolean();
    let archiveNullifiers: string[] = [];

    if (!treeSynced && count > 0) {
      for (const archiveUrl of ARCHIVE_ENDPOINTS) {
        try {
          setNetwork(RPC_ENDPOINTS[0], archiveUrl);
          const rawEvents = await withTimeout(zkApp.fetchEvents(), 12000, 'fetchEvents');
          rawEvents.sort((a: any, b: any) => Number(a.blockHeight) - Number(b.blockHeight));
          const archiveCommitments: string[] = [];
          for (const ev of rawEvents) {
            const raw = ev.event.data as unknown;
            const fieldVal = (Array.isArray(raw) ? raw[0] : raw) as { toString(): string };
            if (ev.type === 'deposit') archiveCommitments.push(fieldVal.toString());
            if (ev.type === 'withdrawal') archiveNullifiers.push(fieldVal.toString());
          }
          for (let i = 0; i < count; i++) {
            if (archiveCommitments[i]) {
              localCommitments[i] = archiveCommitments[i];
              ledger.commitments[String(i)] = archiveCommitments[i];
              ledgerChanged = true;
            }
          }
          treeSynced = computeTreeRoot(localCommitments, count).equals(onChainRoot).toBoolean();
          break;
        } catch {}
      }
    }

    if (ledgerChanged) saveLedger(ledger);
    const mergedNullifiers = Array.from(new Set([...archiveNullifiers, ...ledger.nullifiers]));

    chainState = {
      poolBalance,
      nextIndex,
      commitments: localCommitments,
      nullifiers: mergedNullifiers,
      treeSynced,
      rpcError: treeSynced
        ? ''
        : 'Local ledger missing an earlier deposit commitment — upload note JSON to sync.',
    };
  } catch (err: any) {
    chainState.rpcError = err?.message || 'RPC sync pending';
  }
  return chainState;
}

syncChainState();
setInterval(syncChainState, 60000);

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

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return sendJson(res, 200, { ok: true });
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  try {
    if (!url.pathname.startsWith('/api/')) {
      return serveStatic(url.pathname, res);
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      return sendJson(res, 200, {
        circuitReady,
        compileError,
        proverStatus,
        treeSynced: chainState.treeSynced,
        rpcError: chainState.rpcError,
        zkAppAddress: zkAppAddress.toBase58(),
        relayerAddress: relayerAddress.toBase58(),
        denomination: '10000000000',
        relayerFee: RELAYER_FEE_NANOMINA,
        poolBalance: chainState.poolBalance,
        nextIndex: chainState.nextIndex,
      });
    }

    if (url.pathname === '/api/import-note' && req.method === 'POST') {
      const { note } = JSON.parse(await readBody(req));
      if (!note || note.leafIndex === undefined || !note.secret || !note.nullifierSecret) {
        return sendJson(res, 400, { error: 'Invalid note JSON format.' });
      }
      const commitment = Poseidon.hash([
        Field(note.secret),
        Field(note.nullifierSecret),
      ]).toString();

      const ledger = loadLedger();
      ledger.commitments[String(note.leafIndex)] = commitment;
      saveLedger(ledger);

      const synced = await syncChainState();
      if (!synced.treeSynced) {
        return sendJson(res, 400, {
          error: 'Note saved, but on-chain Merkle root still requires additional deposit notes.',
        });
      }
      return sendJson(res, 200, { ok: true, treeSynced: true });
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
      if (!circuitReady) {
        return sendJson(res, 503, { error: 'ZK circuit still compiling on server.' });
      }
      const { depositorAddress } = JSON.parse(await readBody(req));
      const depositor = PublicKey.fromBase58(depositorAddress);

      setProverStatus('Step 1/3: Fetching pool & depositor accounts from Devnet...');
      const { commitments, nextIndex, treeSynced } = await syncChainState();
      if (!treeSynced) {
        setProverStatus('Ready');
        throw new Error('Local Merkle tree missing an earlier deposit. Import earlier note JSON first.');
      }

      const depAcct = await fetchAccountWithFallback(depositor, 'fetchAccount(depositor)');
      if (depAcct.error) {
        setProverStatus('Ready');
        throw new Error('Depositor wallet not found on Devnet.');
      }

      setProverStatus('Step 2/3: Building Merkle witness & deposit transaction...');
      const tree = new MerkleTree(TREE_HEIGHT);
      for (let i = 0; i < Number(nextIndex); i++) {
        if (commitments[i]) tree.setLeaf(BigInt(i), Field(commitments[i]));
      }

      const leafIndex = BigInt(nextIndex);
      const secret = Field.random();
      const nullifierSecret = Field.random();
      const commitment = Poseidon.hash([secret, nullifierSecret]);
      const witness = new PoolMerkleWitness(tree.getWitness(leafIndex));

      const ledger = loadLedger();
      ledger.pending = ledger.pending || {};
      ledger.pending[leafIndex.toString()] = commitment.toString();
      saveLedger(ledger);

      const tx = await Mina.transaction(
        { sender: depositor, fee: 100000000 },
        async () => {
          await zkApp.deposit(commitment, witness);
        }
      );

      setProverStatus('Step 3/3: Generating Pickles ZK deposit proof on Pi 4 (~60-90s)...');
      await tx.prove();
      setProverStatus('Ready');

      return sendJson(res, 200, {
        txJson: tx.toJSON(),
        note: {
          zkAppAddress: zkAppAddress.toBase58(),
          leafIndex: leafIndex.toString(),
          secret: secret.toString(),
          nullifierSecret: nullifierSecret.toString(),
          commitment: commitment.toString(),
          createdAt: new Date().toISOString(),
        },
      });
    }

    if (url.pathname === '/api/relay-withdraw' && req.method === 'POST') {
      if (!circuitReady) {
        return sendJson(res, 503, { error: 'ZK circuit still compiling on server.' });
      }
      const { note, recipientAddress } = JSON.parse(await readBody(req));
      const recipient = PublicKey.fromBase58(recipientAddress);

      setProverStatus('Step 1/4: Syncing on-chain pool state & checking recipient...');
      const { commitments, nullifiers, nextIndex } = await syncChainState();
      const onChainCount = Number(nextIndex);
      const leafIdxNum = Number(note.leafIndex);

      if (onChainCount === 0 || leafIdxNum >= onChainCount) {
        setProverStatus('Ready');
        throw new Error(
          `Deposit #${leafIdxNum} not confirmed on Devnet yet (on-chain count: ${onChainCount}). Wait ~3 mins.`
        );
      }

      await fetchAccountWithFallback(relayerAddress, 'fetchAccount(relayer)');
      const recAcct = await fetchAccountWithFallback(recipient, 'fetchAccount(recipient)');
      const isNewRecipient = Boolean(recAcct.error);

      setProverStatus('Step 2/4: Verifying Merkle & nullifier roots...');
      const secret = Field(note.secret);
      const nullifierSecret = Field(note.nullifierSecret);
      const computedCommitment = Poseidon.hash([secret, nullifierSecret]);

      const tree = new MerkleTree(TREE_HEIGHT);
      for (let i = 0; i < onChainCount; i++) {
        if (commitments[i]) tree.setLeaf(BigInt(i), Field(commitments[i]));
      }
      tree.setLeaf(BigInt(leafIdxNum), computedCommitment);

      if (!tree.getRoot().equals(zkApp.commitmentsRoot.get()).toBoolean()) {
        setProverStatus('Ready');
        throw new Error('Local Merkle root mismatch — import earlier deposit note JSONs first.');
      }

      const ledger = loadLedger();
      ledger.commitments[String(leafIdxNum)] = computedCommitment.toString();
      saveLedger(ledger);

      const nullifierMap = new MerkleMap();
      nullifiers.forEach((n) => nullifierMap.set(Field(n), Field(1)));

      const nullifier = Poseidon.hash([nullifierSecret]);
      const membershipWitness = new PoolMerkleWitness(tree.getWitness(BigInt(leafIdxNum)));
      const nullifierWitness = nullifierMap.getWitness(nullifier);

      const [expectedNullifierRoot] = nullifierWitness.computeRootAndKey(Field(0));
      if (!expectedNullifierRoot.equals(zkApp.nullifiersRoot.get()).toBoolean()) {
        setProverStatus('Ready');
        throw new Error('This withdrawal note has already been spent!');
      }

      const tx = await Mina.transaction(
        { sender: relayerAddress, fee: 100000000 },
        async () => {
          if (isNewRecipient) {
            AccountUpdate.fundNewAccount(relayerAddress);
          }
          await zkApp.withdraw(
            secret,
            nullifierSecret,
            membershipWitness,
            nullifierWitness,
            recipient,
            relayerAddress,
            UInt64.from(RELAYER_FEE_NANOMINA)
          );
        }
      );

      setProverStatus('Step 3/4: Generating Pickles ZK withdrawal proof on Pi 4 (~60-90s)...');
      await tx.prove();
      tx.sign([relayerKey]);

      setProverStatus('Step 4/4: Broadcasting relayed transaction to Devnet...');
      let txHash = '';
      const rpcErrors: string[] = [];

      for (const rpcUrl of RPC_ENDPOINTS) {
        try {
          setNetwork(rpcUrl);
          const sentTx: any = await withTimeout(tx.send(), 45000, `tx.send(${rpcUrl})`);
          if (sentTx?.hash) {
            txHash = sentTx.hash;
            log(`Withdrawal broadcast succeeded via ${rpcUrl}: ${txHash}`);
            break;
          }
          if (sentTx?.errors?.length) {
            rpcErrors.push(`${rpcUrl}: ${JSON.stringify(sentTx.errors)}`);
          }
        } catch (e: any) {
          rpcErrors.push(`${rpcUrl}: ${e.message}`);
          log(`Broadcast error on ${rpcUrl}: ${e.message}`);
        }
      }

      setProverStatus('Ready');
      if (!txHash) {
        throw new Error(`Devnet broadcast failed -> ${rpcErrors.join(' | ')}`);
      }

      if (!ledger.nullifiers.includes(nullifier.toString())) {
        ledger.nullifiers.push(nullifier.toString());
        saveLedger(ledger);
      }

      return sendJson(res, 200, { hash: txHash });
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err: any) {
    log(`API Error on ${url.pathname}: ${err.stack || err.message}`);
    setProverStatus('Ready');
    sendJson(res, 500, { error: err.message || 'Server error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log(`Mina Shielded Pool (UI + Relayer) listening on http://0.0.0.0:${PORT}`);
});
