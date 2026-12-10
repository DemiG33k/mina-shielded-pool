import {
  Field, SmartContract, state, State, method, Poseidon,
  MerkleTree, MerkleWitness, MerkleMap, MerkleMapWitness,
  PublicKey, UInt64, AccountUpdate, Permissions,
} from 'o1js';

export const TREE_HEIGHT = 20;
export class PoolMerkleWitnessV3 extends MerkleWitness(TREE_HEIGHT) {}
export const DENOMINATION_10 = UInt64.from(10_000_000_000);
export const DENOMINATION_100 = UInt64.from(100_000_000_000);
export const MAX_RELAYER_FEE = UInt64.from(2_000_000_000);
export const COMMITMENT_PREFIX = 'ShieldedPoolV3_cm';
export const NULLIFIER_PREFIX = 'ShieldedPoolV3_nf';

export function computeCommitmentV3(secret: Field, nullifierSecret: Field): Field {
  return Poseidon.hashWithPrefix(COMMITMENT_PREFIX, [secret, nullifierSecret]);
}
export function computeNullifierV3(nullifierSecret: Field): Field {
  return Poseidon.hashWithPrefix(NULLIFIER_PREFIX, [nullifierSecret]);
}
function lockedPerms() {
  return {
    ...Permissions.default(),
    editState: Permissions.proof(),
    send: Permissions.proof(),
    receive: Permissions.none(),
    setPermissions: Permissions.impossible(),
    setVerificationKey: Permissions.VerificationKey.impossibleDuringCurrentVersion(),
    setDelegate: Permissions.impossible(),
    setTiming: Permissions.impossible(),
    setZkappUri: Permissions.impossible(),
    setTokenSymbol: Permissions.impossible(),
    incrementNonce: Permissions.impossible(),
    setVotingFor: Permissions.impossible(),
  };
}

export class ShieldedPoolV3 extends SmartContract {
  @state(Field) commitmentsRoot = State<Field>();
  @state(Field) prevRoot1 = State<Field>();
  @state(Field) prevRoot2 = State<Field>();
  @state(Field) prevRoot3 = State<Field>();
  @state(Field) prevRoot4 = State<Field>();
  @state(Field) prevRoot5 = State<Field>();
  @state(Field) nullifiersRoot = State<Field>();
  @state(Field) nextIndex = State<Field>();
  events = { deposit: Field, withdrawal: Field };

  async deploy() {
    await super.deploy();
    this.account.permissions.set(lockedPerms());
  }
  init() {
    super.init();
    const r = new MerkleTree(TREE_HEIGHT).getRoot();
    this.commitmentsRoot.set(r); this.prevRoot1.set(r); this.prevRoot2.set(r);
    this.prevRoot3.set(r); this.prevRoot4.set(r); this.prevRoot5.set(r);
    this.nullifiersRoot.set(new MerkleMap().getRoot());
    this.nextIndex.set(Field(0));
  }
  @method async deposit(commitment: Field, witness: PoolMerkleWitnessV3) {
    const r0 = this.commitmentsRoot.getAndRequireEquals();
    const r1 = this.prevRoot1.getAndRequireEquals();
    const r2 = this.prevRoot2.getAndRequireEquals();
    const r3 = this.prevRoot3.getAndRequireEquals();
    const r4 = this.prevRoot4.getAndRequireEquals();
    const index = this.nextIndex.getAndRequireEquals();
    witness.calculateIndex().assertEquals(index);
    witness.calculateRoot(Field(0)).assertEquals(r0);
    AccountUpdate.createSigned(this.sender.getAndRequireSignature()).send({ to: this.address, amount: DENOMINATION_10 });
    this.commitmentsRoot.set(witness.calculateRoot(commitment));
    this.prevRoot1.set(r0); this.prevRoot2.set(r1); this.prevRoot3.set(r2);
    this.prevRoot4.set(r3); this.prevRoot5.set(r4);
    this.nextIndex.set(index.add(1));
    this.emitEvent('deposit', commitment);
  }
  @method async withdraw(
    secret: Field, nullifierSecret: Field, commitmentWitness: PoolMerkleWitnessV3,
    nullifierWitness: MerkleMapWitness, recipient: PublicKey, relayer: PublicKey, relayerFee: UInt64
  ) {
    const r0 = this.commitmentsRoot.getAndRequireEquals();
    const r1 = this.prevRoot1.getAndRequireEquals();
    const r2 = this.prevRoot2.getAndRequireEquals();
    const r3 = this.prevRoot3.getAndRequireEquals();
    const r4 = this.prevRoot4.getAndRequireEquals();
    const r5 = this.prevRoot5.getAndRequireEquals();
    const curNf = this.nullifiersRoot.getAndRequireEquals();
    const proven = commitmentWitness.calculateRoot(computeCommitmentV3(secret, nullifierSecret));
    proven.equals(r0).or(proven.equals(r1)).or(proven.equals(r2))
      .or(proven.equals(r3)).or(proven.equals(r4)).or(proven.equals(r5)).assertTrue();
    const nf = computeNullifierV3(nullifierSecret);
    const [nfBefore, key] = nullifierWitness.computeRootAndKey(Field(0));
    key.assertEquals(nf); nfBefore.assertEquals(curNf);
    this.nullifiersRoot.set(nullifierWitness.computeRootAndKey(Field(1))[0]);
    recipient.isEmpty().assertFalse(); relayer.isEmpty().assertFalse();
    relayerFee.assertLessThanOrEqual(MAX_RELAYER_FEE);
    this.send({ to: recipient, amount: DENOMINATION_10.sub(relayerFee) });
    this.send({ to: relayer, amount: relayerFee });
    this.emitEvent('withdrawal', nf);
  }
}

export class ShieldedPool100V3 extends SmartContract {
  @state(Field) commitmentsRoot = State<Field>();
  @state(Field) prevRoot1 = State<Field>();
  @state(Field) prevRoot2 = State<Field>();
  @state(Field) prevRoot3 = State<Field>();
  @state(Field) prevRoot4 = State<Field>();
  @state(Field) prevRoot5 = State<Field>();
  @state(Field) nullifiersRoot = State<Field>();
  @state(Field) nextIndex = State<Field>();
  events = { deposit: Field, withdrawal: Field };

  async deploy() {
    await super.deploy();
    this.account.permissions.set(lockedPerms());
  }
  init() {
    super.init();
    const r = new MerkleTree(TREE_HEIGHT).getRoot();
    this.commitmentsRoot.set(r); this.prevRoot1.set(r); this.prevRoot2.set(r);
    this.prevRoot3.set(r); this.prevRoot4.set(r); this.prevRoot5.set(r);
    this.nullifiersRoot.set(new MerkleMap().getRoot());
    this.nextIndex.set(Field(0));
  }
  @method async deposit(commitment: Field, witness: PoolMerkleWitnessV3) {
    const r0 = this.commitmentsRoot.getAndRequireEquals();
    const r1 = this.prevRoot1.getAndRequireEquals();
    const r2 = this.prevRoot2.getAndRequireEquals();
    const r3 = this.prevRoot3.getAndRequireEquals();
    const r4 = this.prevRoot4.getAndRequireEquals();
    const index = this.nextIndex.getAndRequireEquals();
    witness.calculateIndex().assertEquals(index);
    witness.calculateRoot(Field(0)).assertEquals(r0);
    AccountUpdate.createSigned(this.sender.getAndRequireSignature()).send({ to: this.address, amount: DENOMINATION_100 });
    this.commitmentsRoot.set(witness.calculateRoot(commitment));
    this.prevRoot1.set(r0); this.prevRoot2.set(r1); this.prevRoot3.set(r2);
    this.prevRoot4.set(r3); this.prevRoot5.set(r4);
    this.nextIndex.set(index.add(1));
    this.emitEvent('deposit', commitment);
  }
  @method async withdraw(
    secret: Field, nullifierSecret: Field, commitmentWitness: PoolMerkleWitnessV3,
    nullifierWitness: MerkleMapWitness, recipient: PublicKey, relayer: PublicKey, relayerFee: UInt64
  ) {
    const r0 = this.commitmentsRoot.getAndRequireEquals();
    const r1 = this.prevRoot1.getAndRequireEquals();
    const r2 = this.prevRoot2.getAndRequireEquals();
    const r3 = this.prevRoot3.getAndRequireEquals();
    const r4 = this.prevRoot4.getAndRequireEquals();
    const r5 = this.prevRoot5.getAndRequireEquals();
    const curNf = this.nullifiersRoot.getAndRequireEquals();
    const proven = commitmentWitness.calculateRoot(computeCommitmentV3(secret, nullifierSecret));
    proven.equals(r0).or(proven.equals(r1)).or(proven.equals(r2))
      .or(proven.equals(r3)).or(proven.equals(r4)).or(proven.equals(r5)).assertTrue();
    const nf = computeNullifierV3(nullifierSecret);
    const [nfBefore, key] = nullifierWitness.computeRootAndKey(Field(0));
    key.assertEquals(nf); nfBefore.assertEquals(curNf);
    this.nullifiersRoot.set(nullifierWitness.computeRootAndKey(Field(1))[0]);
    recipient.isEmpty().assertFalse(); relayer.isEmpty().assertFalse();
    relayerFee.assertLessThanOrEqual(MAX_RELAYER_FEE);
    this.send({ to: recipient, amount: DENOMINATION_100.sub(relayerFee) });
    this.send({ to: relayer, amount: relayerFee });
    this.emitEvent('withdrawal', nf);
  }
}
