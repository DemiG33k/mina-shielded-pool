import {
  Field,
  SmartContract,
  state,
  State,
  method,
  Poseidon,
  MerkleTree,
  MerkleWitness,
  MerkleMap,
  MerkleMapWitness,
  PublicKey,
  UInt64,
  AccountUpdate,
  Permissions,
} from 'o1js';

export const TREE_HEIGHT = 20;
export class PoolMerkleWitness extends MerkleWitness(TREE_HEIGHT) {}

// 10 MINA pool denomination & 2 MINA max relayer cap (in nanomina)
export const DENOMINATION = UInt64.from(10000000000);
export const MAX_RELAYER_FEE = UInt64.from(2000000000);

export class ShieldedPool extends SmartContract {
  @state(Field) commitmentsRoot = State<Field>();
  @state(Field) nullifiersRoot = State<Field>();
  @state(Field) nextIndex = State<Field>();

  events = {
    deposit: Field,
    withdrawal: Field,
  };

  async deploy() {
    await super.deploy();
    this.account.permissions.set({
      ...Permissions.default(),
      editState: Permissions.proof(),
      send: Permissions.proof(),
      receive: Permissions.none(),
      setPermissions: Permissions.impossible(),
      setVerificationKey:
        Permissions.VerificationKey.impossibleDuringCurrentVersion(),
      setDelegate: Permissions.impossible(),
      setTiming: Permissions.impossible(),
      setZkappUri: Permissions.impossible(),
      setTokenSymbol: Permissions.impossible(),
      incrementNonce: Permissions.impossible(),
      setVotingFor: Permissions.impossible(),
    });
  }

  init() {
    super.init();
    const emptyTree = new MerkleTree(TREE_HEIGHT);
    const emptyMap = new MerkleMap();

    this.commitmentsRoot.set(emptyTree.getRoot());
    this.nullifiersRoot.set(emptyMap.getRoot());
    this.nextIndex.set(Field(0));
  }

  @method async deposit(commitment: Field, witness: PoolMerkleWitness) {
    const currentRoot = this.commitmentsRoot.getAndRequireEquals();
    const index = this.nextIndex.getAndRequireEquals();

    witness.calculateIndex().assertEquals(index);
    witness.calculateRoot(Field(0)).assertEquals(currentRoot);

    const sender = this.sender.getAndRequireSignature();
    const payerUpdate = AccountUpdate.createSigned(sender);
    payerUpdate.send({ to: this.address, amount: DENOMINATION });

    const newRoot = witness.calculateRoot(commitment);
    this.commitmentsRoot.set(newRoot);
    this.nextIndex.set(index.add(1));

    this.emitEvent('deposit', commitment);
  }

  @method async withdraw(
    secret: Field,
    nullifierSecret: Field,
    commitmentWitness: PoolMerkleWitness,
    nullifierWitness: MerkleMapWitness,
    recipient: PublicKey,
    relayer: PublicKey,
    relayerFee: UInt64
  ) {
    const currentCommitmentsRoot = this.commitmentsRoot.getAndRequireEquals();
    const currentNullifiersRoot = this.nullifiersRoot.getAndRequireEquals();

    const commitment = Poseidon.hash([secret, nullifierSecret]);
    commitmentWitness
      .calculateRoot(commitment)
      .assertEquals(currentCommitmentsRoot);

    const nullifier = Poseidon.hash([nullifierSecret]);
    const [nullifierRootBefore, key] = nullifierWitness.computeRootAndKey(
      Field(0)
    );
    key.assertEquals(nullifier);
    nullifierRootBefore.assertEquals(currentNullifiersRoot);

    const [nullifierRootAfter] = nullifierWitness.computeRootAndKey(Field(1));
    this.nullifiersRoot.set(nullifierRootAfter);

    recipient.isEmpty().assertFalse();
    relayer.isEmpty().assertFalse();
    relayerFee.assertLessThanOrEqual(MAX_RELAYER_FEE);

    const recipientAmount = DENOMINATION.sub(relayerFee);
    this.send({ to: recipient, amount: recipientAmount });
    this.send({ to: relayer, amount: relayerFee });

    this.emitEvent('withdrawal', nullifier);
  }
}

const DENOMINATION_100 = UInt64.from(100_000_000_000);

export class ShieldedPool100 extends SmartContract {
  @state(Field) commitmentsRoot = State<Field>();
  @state(Field) nullifiersRoot = State<Field>();
  @state(Field) nextIndex = State<Field>();

  events = {
    deposit: Field,
    withdrawal: Field,
  };

  async deploy() {
    await super.deploy();
    this.account.permissions.set({
      ...Permissions.default(),
      editState: Permissions.proof(),
      send: Permissions.proof(),
      receive: Permissions.none(),
      setPermissions: Permissions.impossible(),
      setVerificationKey:
        Permissions.VerificationKey.impossibleDuringCurrentVersion(),
      setDelegate: Permissions.impossible(),
      setTiming: Permissions.impossible(),
      setZkappUri: Permissions.impossible(),
      setTokenSymbol: Permissions.impossible(),
      incrementNonce: Permissions.impossible(),
      setVotingFor: Permissions.impossible(),
    });
  }

  init() {
    super.init();
    const emptyTree = new MerkleTree(TREE_HEIGHT);
    const emptyMap = new MerkleMap();

    this.commitmentsRoot.set(emptyTree.getRoot());
    this.nullifiersRoot.set(emptyMap.getRoot());
    this.nextIndex.set(Field(0));
  }

  @method async deposit(commitment: Field, witness: PoolMerkleWitness) {
    const currentRoot = this.commitmentsRoot.getAndRequireEquals();
    const index = this.nextIndex.getAndRequireEquals();

    witness.calculateIndex().assertEquals(index);
    witness.calculateRoot(Field(0)).assertEquals(currentRoot);

    const sender = this.sender.getAndRequireSignature();
    const payerUpdate = AccountUpdate.createSigned(sender);
    payerUpdate.send({ to: this.address, amount: DENOMINATION_100 });

    const newRoot = witness.calculateRoot(commitment);
    this.commitmentsRoot.set(newRoot);
    this.nextIndex.set(index.add(1));

    this.emitEvent('deposit', commitment);
  }

  @method async withdraw(
    secret: Field,
    nullifierSecret: Field,
    commitmentWitness: PoolMerkleWitness,
    nullifierWitness: MerkleMapWitness,
    recipient: PublicKey,
    relayer: PublicKey,
    relayerFee: UInt64
  ) {
    const currentCommitmentsRoot = this.commitmentsRoot.getAndRequireEquals();
    const currentNullifiersRoot = this.nullifiersRoot.getAndRequireEquals();

    const commitment = Poseidon.hash([secret, nullifierSecret]);
    commitmentWitness
      .calculateRoot(commitment)
      .assertEquals(currentCommitmentsRoot);

    const nullifier = Poseidon.hash([nullifierSecret]);
    const [nullifierRootBefore, key] = nullifierWitness.computeRootAndKey(
      Field(0)
    );
    key.assertEquals(nullifier);
    nullifierRootBefore.assertEquals(currentNullifiersRoot);

    const [nullifierRootAfter] = nullifierWitness.computeRootAndKey(Field(1));
    this.nullifiersRoot.set(nullifierRootAfter);

    recipient.isEmpty().assertFalse();
    relayer.isEmpty().assertFalse();
    relayerFee.assertLessThanOrEqual(MAX_RELAYER_FEE);

    const recipientAmount = DENOMINATION_100.sub(relayerFee);
    this.send({ to: recipient, amount: recipientAmount });
    this.send({ to: relayer, amount: relayerFee });

    this.emitEvent('withdrawal', nullifier);
  }
}
