import {
  Field,
  Mina,
  PublicKey,
  MerkleTree,
  MerkleMap,
  UInt64,
  AccountUpdate,
  fetchAccount,
} from 'o1js';
import {
  ShieldedPoolV3,
  ShieldedPool100V3,
  PoolMerkleWitnessV3,
  TREE_HEIGHT,
  computeCommitmentV3,
  computeNullifierV3,
} from './ShieldedPoolV3';

type TierId = '10' | '100';

const RPC_ENDPOINTS = [
  'https://mina-devnet-graphql.aurowallet.com/graphql',
  'https://api.minascan.io/node/devnet/v1/graphql',
];
const ARCHIVE_ENDPOINTS = [
  'https://mina-devnet-archive.aurowallet.com/graphql',
  'https://api.minascan.io/archive/devnet/v1/graphql',
];

const compiledTiers: Record<TierId, boolean> = { '10': false, '100': false };

function postProgress(id: string, message: string) {
  self.postMessage({ id, type: 'progress', message });
}

function getContractClass(tier: TierId) {
  return tier === '100' ? ShieldedPool100V3 : ShieldedPoolV3;
}

async function ensureCompiled(id: string, tier: TierId) {
  if (compiledTiers[tier]) return;
  postProgress(id, `Compiling ${tier} MINA v3 ZK circuit in browser (~30-60s first run)...`);
  const ContractClass = getContractClass(tier);
  await ContractClass.compile();
  compiledTiers[tier] = true;
}

async function queryArchiveDirect(zkAppAddress: string): Promise<{ commitments: string[]; nullifiers: string[] }> {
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
  for (const archiveUrl of ARCHIVE_ENDPOINTS) {
    try {
      const resp = await fetch(archiveUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { address: zkAppAddress } }),
      });
      if (!resp.ok) continue;
      const json: any = await resp.json();
      if (json?.errors?.length) continue;
      const blocks = Array.isArray(json?.data?.events) ? [...json.data.events] : [];
      blocks.sort((a: any, b: any) => Number(a?.blockInfo?.height || 0) - Number(b?.blockInfo?.height || 0));
      const commitments: string[] = [];
      const nullifiers: string[] = [];
      for (const blk of blocks) {
        for (const ev of Array.isArray(blk?.eventData) ? blk.eventData : []) {
          if (String(ev?.transactionInfo?.status || 'APPLIED').toUpperCase() !== 'APPLIED') continue;
          const data = Array.isArray(ev?.data) ? ev.data : [];
          if (data.length >= 2 && String(data[0]) === '0') commitments.push(String(data[1]));
          else if (data.length >= 2 && String(data[0]) === '1') nullifiers.push(String(data[1]));
        }
      }
      return { commitments, nullifiers };
    } catch {}
  }
  throw new Error('Unable to reach Mina Devnet Archive GraphQL endpoints.');
}

async function fetchPoolSyncData(
  tier: TierId,
  zkAppAddress: string,
  originUrl: string
): Promise<{ nextIndex: number; commitments: string[]; nullifiers: string[]; recentRoots: string[] }> {
  Mina.setActiveInstance(Mina.Network({ mina: RPC_ENDPOINTS[0], archive: ARCHIVE_ENDPOINTS[0] }));
  const zkPub = PublicKey.fromBase58(zkAppAddress);
  const ContractClass = getContractClass(tier);
  const zkApp = new ContractClass(zkPub);

  const acct = await fetchAccount({ publicKey: zkPub });
  if (acct.error || !acct.account) {
    throw new Error(`${tier} MINA v3 zkApp account not found on Devnet.`);
  }

  const nextIndex = Number(zkApp.nextIndex.get().toString());
  const recentRoots = [
    zkApp.commitmentsRoot.get().toString(),
    zkApp.prevRoot1.get().toString(),
    zkApp.prevRoot2.get().toString(),
    zkApp.prevRoot3.get().toString(),
    zkApp.prevRoot4.get().toString(),
    zkApp.prevRoot5.get().toString(),
  ];

  // Try Pi blind commitments endpoint first, fall back to direct Archive GraphQL if offline
  try {
    const resp = await fetch(`${originUrl}/api/commitments/${tier}`);
    if (resp.ok) {
      const data = await resp.json();
      if (Array.isArray(data?.commitments) && data.commitments.length >= nextIndex) {
        return {
          nextIndex,
          commitments: data.commitments,
          nullifiers: Array.isArray(data.nullifiers) ? data.nullifiers : [],
          recentRoots,
        };
      }
    }
  } catch {}

  const direct = await queryArchiveDirect(zkAppAddress);
  return {
    nextIndex,
    commitments: direct.commitments,
    nullifiers: direct.nullifiers,
    recentRoots,
  };
}

self.onmessage = async (ev: MessageEvent) => {
  const { id, action, payload } = ev.data || {};
  try {
    if (action === 'compile') {
      await ensureCompiled(id, payload.tier);
      self.postMessage({ id, type: 'result', data: { ready: true } });
      return;
    }

    if (action === 'buildDeposit') {
      const { tier, zkAppAddress, depositorAddress, denomination, originUrl } = payload as {
        tier: TierId;
        zkAppAddress: string;
        depositorAddress: string;
        denomination: string;
        originUrl: string;
      };
      await ensureCompiled(id, tier);

      postProgress(id, 'Syncing on-chain commitment tree...');
      const synced = await fetchPoolSyncData(tier, zkAppAddress, originUrl);
      const depositor = PublicKey.fromBase58(depositorAddress);
      const depAcct = await fetchAccount({ publicKey: depositor });
      if (depAcct.error) throw new Error('Depositor wallet not found on Devnet.');

      const tree = new MerkleTree(TREE_HEIGHT);
      for (let i = 0; i < synced.nextIndex; i++) {
        if (!synced.commitments[i]) {
          throw new Error(`Missing commitment leaf #${i} from archive.`);
        }
        tree.setLeaf(BigInt(i), Field(synced.commitments[i]));
      }

      const leafIndex = BigInt(synced.nextIndex);
      const secret = Field.random();
      const nullifierSecret = Field.random();
      const commitment = computeCommitmentV3(secret, nullifierSecret);
      const witness = new PoolMerkleWitnessV3(tree.getWitness(leafIndex));

      const ContractClass = getContractClass(tier);
      const zkApp = new ContractClass(PublicKey.fromBase58(zkAppAddress));

      postProgress(id, 'Constructing & proving deposit ZK circuit in browser...');
      const tx = await Mina.transaction({ sender: depositor, fee: 100_000_000 }, async () => {
        await zkApp.deposit(commitment, witness);
      });
      await tx.prove();

      self.postMessage({
        id,
        type: 'result',
        data: {
          txJson: tx.toJSON(),
          note: {
            version: 'v3',
            tier,
            denomination,
            zkAppAddress,
            leafIndex: leafIndex.toString(),
            secret: secret.toString(),
            nullifierSecret: nullifierSecret.toString(),
            commitment: commitment.toString(),
            createdAt: new Date().toISOString(),
          },
        },
      });
      return;
    }

    if (action === 'buildWithdrawal') {
      const {
        tier,
        zkAppAddress,
        note,
        recipientAddress,
        feePayerAddress,
        relayerAddress,
        relayerFeeNanomina,
        originUrl,
      } = payload as {
        tier: TierId;
        zkAppAddress: string;
        note: any;
        recipientAddress: string;
        feePayerAddress: string;
        relayerAddress: string;
        relayerFeeNanomina: string;
        originUrl: string;
      };

      await ensureCompiled(id, tier);
      postProgress(id, 'Syncing rolling roots & nullifiers...');
      const synced = await fetchPoolSyncData(tier, zkAppAddress, originUrl);
      const leafIdxNum = Number(note.leafIndex);

      if (synced.nextIndex === 0 || leafIdxNum >= synced.nextIndex) {
        throw new Error(
          `Deposit #${leafIdxNum} not confirmed on Devnet yet (on-chain count: ${synced.nextIndex}).`
        );
      }

      const recipient = PublicKey.fromBase58(recipientAddress);
      const feePayer = PublicKey.fromBase58(feePayerAddress);
      const relayer = PublicKey.fromBase58(relayerAddress);

      await fetchAccount({ publicKey: feePayer });
      const recAcct = await fetchAccount({ publicKey: recipient });
      const isNewRecipient = Boolean(recAcct.error);

      const secret = Field(note.secret);
      const nullifierSecret = Field(note.nullifierSecret);
      const commitment = computeCommitmentV3(secret, nullifierSecret);
      const nullifier = computeNullifierV3(nullifierSecret);

      const tree = new MerkleTree(TREE_HEIGHT);
      for (let i = 0; i < synced.nextIndex; i++) {
        if (synced.commitments[i]) tree.setLeaf(BigInt(i), Field(synced.commitments[i]));
      }
      tree.setLeaf(BigInt(leafIdxNum), commitment);

      const computedRoot = tree.getRoot().toString();
      if (!synced.recentRoots.includes(computedRoot)) {
        throw new Error('Local commitment root is outside the 6-root rolling window.');
      }

      const nullifierMap = new MerkleMap();
      synced.nullifiers.forEach((n) => {
        if (n) nullifierMap.set(Field(n), Field(1));
      });
      const nullifierWitness = nullifierMap.getWitness(nullifier);
      const ContractClass = getContractClass(tier);
      const zkApp = new ContractClass(PublicKey.fromBase58(zkAppAddress));

      const [expectedNfRoot] = nullifierWitness.computeRootAndKey(Field(0));
      if (!expectedNfRoot.equals(zkApp.nullifiersRoot.get()).toBoolean()) {
        throw new Error('This note has already been spent!');
      }

      const commitmentWitness = new PoolMerkleWitnessV3(tree.getWitness(BigInt(leafIdxNum)));
      const feeU64 = UInt64.from(relayerFeeNanomina);

      postProgress(id, 'Generating Pickles ZK withdrawal proof in browser (~45-90s)...');
      const tx = await Mina.transaction({ sender: feePayer, fee: 100_000_000 }, async () => {
        if (isNewRecipient) {
          AccountUpdate.fundNewAccount(feePayer);
        }
        await zkApp.withdraw(
          secret,
          nullifierSecret,
          commitmentWitness,
          nullifierWitness,
          recipient,
          relayer,
          feeU64
        );
      });
      await tx.prove();

      self.postMessage({
        id,
        type: 'result',
        data: {
          txJson: tx.toJSON(),
          nullifier: nullifier.toString(),
          isNewRecipient,
        },
      });
      return;
    }

    throw new Error(`Unknown worker action: ${action}`);
  } catch (err: any) {
    self.postMessage({
      id,
      type: 'error',
      error: err?.message || String(err),
    });
  }
};
