import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  Field,
  Mina,
  PrivateKey,
  AccountUpdate,
  MerkleTree,
  MerkleMap,
  UInt64,
} from 'o1js';
import {
  ShieldedPoolV3,
  ShieldedPool100V3,
  PoolMerkleWitnessV3,
  TREE_HEIGHT,
  computeCommitmentV3,
  computeNullifierV3,
} from './ShieldedPoolV3.js';

describe('ShieldedPoolV3 Smart Contracts', () => {
  let Local: Awaited<ReturnType<typeof Mina.LocalBlockchain>>;
  let deployer: any;
  let userA: any;
  let userB: any;
  let relayer: any;

  before(async () => {
    Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);
    [deployer, userA, userB, relayer] = Local.testAccounts;
  });

  it('produces distinct domain-separated commitment and nullifier hashes', () => {
    const s = Field(123456789n);
    const nfSecret = Field(987654321n);
    const cm = computeCommitmentV3(s, nfSecret);
    const nf = computeNullifierV3(nfSecret);
    assert.notEqual(cm.toString(), nf.toString());
    assert.notEqual(cm.toString(), computeCommitmentV3(nfSecret, s).toString());
  });

  it('supports deposits, 6-root rolling window withdrawals to a 0 MINA burner, and rejects double-spends/stale roots', async () => {
    const zkAppKey = PrivateKey.random();
    const zkAppAddress = zkAppKey.toPublicKey();
    const zkApp = new ShieldedPoolV3(zkAppAddress);

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const tree = new MerkleTree(TREE_HEIGHT);
    const nullifierMap = new MerkleMap();

    // Deposit #0 by userA
    const secret0 = Field.random();
    const nfSecret0 = Field.random();
    const cm0 = computeCommitmentV3(secret0, nfSecret0);
    const w0 = new PoolMerkleWitnessV3(tree.getWitness(0n));

    const dep0 = await Mina.transaction(userA, async () => {
      await zkApp.deposit(cm0, w0);
    });
    await dep0.prove();
    await dep0.sign([userA.key]).send();
    tree.setLeaf(0n, cm0);

    // Snapshot stale witness for Deposit #0 BEFORE Deposit #1 shifts the root
    const staleWitness0 = new PoolMerkleWitnessV3(tree.getWitness(0n));

    // Deposit #1 by userB (shifts commitmentsRoot -> prevRoot1)
    const secret1 = Field.random();
    const nfSecret1 = Field.random();
    const cm1 = computeCommitmentV3(secret1, nfSecret1);
    const w1 = new PoolMerkleWitnessV3(tree.getWitness(1n));

    const dep1 = await Mina.transaction(userB, async () => {
      await zkApp.deposit(cm1, w1);
    });
    await dep1.prove();
    await dep1.sign([userB.key]).send();
    tree.setLeaf(1n, cm1);

    // Withdraw Deposit #0 using the 1-block-stale witness (prevRoot1) to a brand-new 0 MINA burner
    const burner = PrivateKey.random().toPublicKey();
    const nf0 = computeNullifierV3(nfSecret0);
    const nfWitness0 = nullifierMap.getWitness(nf0);
    const relayerFee = UInt64.from(1_200_000_000);

    const wd0 = await Mina.transaction(relayer, async () => {
      AccountUpdate.fundNewAccount(relayer);
      await zkApp.withdraw(secret0, nfSecret0, staleWitness0, nfWitness0, burner, relayer, relayerFee);
    });
    await wd0.prove();
    await wd0.sign([relayer.key]).send();
    nullifierMap.set(nf0, Field(1));

    // Verify burner received 8.8 MINA (10.0 - 1.2 relayer fee)
    const burnerBal = Mina.getBalance(burner);
    assert.equal(burnerBal.toString(), '8800000000');

    // Reject double-spend of Deposit #0
    await assert.rejects(async () => {
      const dblTx = await Mina.transaction(relayer, async () => {
        await zkApp.withdraw(
          secret0,
          nfSecret0,
          staleWitness0,
          nullifierMap.getWitness(nf0),
          burner,
          relayer,
          relayerFee
        );
      });
      await dblTx.prove();
    });

    // Reject excessive relayer fee (> 2 MINA cap)
    const nf1 = computeNullifierV3(nfSecret1);
    await assert.rejects(async () => {
      const feeTx = await Mina.transaction(relayer, async () => {
        await zkApp.withdraw(
          secret1,
          nfSecret1,
          new PoolMerkleWitnessV3(tree.getWitness(1n)),
          nullifierMap.getWitness(nf1),
          burner,
          relayer,
          UInt64.from(2_500_000_000)
        );
      });
      await feeTx.prove();
    });

    // Push 5 more deposits (#2..#6) so Deposit #1's root falls outside the 6-root window
    const expiredWitness1 = new PoolMerkleWitnessV3(tree.getWitness(1n));
    for (let i = 2; i <= 7; i++) {
      const cm = computeCommitmentV3(Field.random(), Field.random());
      const w = new PoolMerkleWitnessV3(tree.getWitness(BigInt(i)));
      const depTx = await Mina.transaction(userA, async () => {
        await zkApp.deposit(cm, w);
      });
      await depTx.prove();
      await depTx.sign([userA.key]).send();
      tree.setLeaf(BigInt(i), cm);
    }

    // Expired witness for Deposit #1 must now be rejected
    await assert.rejects(async () => {
      const expTx = await Mina.transaction(relayer, async () => {
        await zkApp.withdraw(
          secret1,
          nfSecret1,
          expiredWitness1,
          nullifierMap.getWitness(nf1),
          burner,
          relayer,
          relayerFee
        );
      });
      await expTx.prove();
    });
  });

  it('enforces 100 MINA denomination on ShieldedPool100V3', async () => {
    const zkAppKey = PrivateKey.random();
    const zkAppAddress = zkAppKey.toPublicKey();
    const zkApp100 = new ShieldedPool100V3(zkAppAddress);

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp100.deploy();
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const tree = new MerkleTree(TREE_HEIGHT);
    const cm = computeCommitmentV3(Field.random(), Field.random());
    const depTx = await Mina.transaction(userA, async () => {
      await zkApp100.deposit(cm, new PoolMerkleWitnessV3(tree.getWitness(0n)));
    });
    await depTx.prove();
    await depTx.sign([userA.key]).send();

    assert.equal(Mina.getBalance(zkAppAddress).toString(), '100000000000');
  });
});
