# Mina Shielded Pool (zkApp + Multi-Tier Stealth Relayer)

Zero-knowledge commitment–nullifier privacy pool built on Mina Protocol (`o1js`), featuring a native Node.js Pickles prover/relayer backend and a React + Vite web interface served from a single unified process.

- **Repository:** [DemiG33k/mina-shielded-pool](https://github.com/DemiG33k/mina-shielded-pool)
- **Network:** Mina Devnet
- **Immutable Shared Pool Contracts (Permissions Locked On-Chain):**
  - **10 MINA Tier (`ShieldedPool`):** `B62qjRYsr7boXk5pueNF6vgVDUxKKEG6Yask2cMn8pxmvjUdAYs6cui` (tracked in `zkapp-v2.json` · `8.8 MINA` net payout after flat `1.2 MINA` relayer fee; circuit cap `2.0 MINA`)
  - **100 MINA Tier (`ShieldedPool100`):** `B62qpNfLd1WGT4Qyn3SEHQddHKM28ByXRgVfUqeu1wueX2LBP1t5jre` (tracked in `zkapp-100.json` · `98.8 MINA` net payout after flat `1.2 MINA` relayer fee; circuit cap `2.0 MINA`)

> **Immutability Guarantee:** Both shared Devnet pool contracts have `setPermissions`, `setVerificationKey`, `setDelegate`, and all other administrative permissions permanently set to `Impossible` on-chain, and their deployment zkApp private keys have been purged. State updates and withdrawals can only be authorized by valid Pickles zero-knowledge proofs.

---

## Privacy & Architecture Features

- **Multi-Tier Fixed Denominations:** Separate fixed-amount vaults (`10 MINA` and `100 MINA`) ensure every note within a tier is identical and fungible, preventing amount-matching correlation on block explorers while keeping circuit proving fast on low-power hardware.
- **Zero-Knowledge Membership & Nullifiers:** Deposits hash a `secret` and `nullifierSecret` with Poseidon and insert the commitment into a height-20 Merkle tree. Only the 32-byte `commitmentsRoot`, `nullifiersRoot`, and `nextIndex` counter are stored in the zkApp's 8 on-chain state fields; full tree leaves and spent nullifiers are reconstructed locally in `pool-ledger.json` and verified against on-chain roots and Devnet archive events.
- **Unspent Anonymity Set Tracking:** Tracks **unspent deposits** (`confirmed deposits − spent nullifiers`) alongside cumulative deposits so you can gauge the active anonymity set before withdrawing.
- **Persistent Confirmation-Gated Stealth Queue (`withdrawal-queue.json`):** Schedule withdrawals on the server with cryptographically randomized time delays (`15s` up to `2 hours` via `crypto.randomInt`) and minimum unspent crowd thresholds (`≥ 3` or `≥ 5`). Delayed notes are encrypted at rest with `AES-256-GCM` (key derived from `QUEUE_ENCRYPTION_KEY`), retained across `queued` → `proving` → `broadcast` states until the nullifier confirms on-chain (with up to 3 automatic retries on dropped transactions), and purged along with linkage metadata once confirmed.
- **Client-Side AES-256-GCM Note Encryption:** Optionally encrypt downloaded withdrawal notes in the browser using PBKDF2 (`120,000` SHA-256 iterations) + AES-256-GCM (`Web Crypto API` on HTTPS/localhost, with an automatic byte-compatible `node-forge` fallback for plain HTTP LAN access) before saving `.enc.json` files to disk.
- **Note Status & Self-Linkage Inspector (`ui/src/NoteInspector.tsx`):** Drop one or more `.json` or `.enc.json` note files into the UI to check pool tier, deposit confirmation, unspent anonymity crowd size, and spent/unspent nullifier status against your local relayer ledger (`POST /api/inspect-note`) without triggering a proof, plus a recipient check that warns against accidental self-linkage to your connected wallet or relayer address.
- **Atomic SD-Card Safe Persistence:** State writes to `pool-ledger.json` and `withdrawal-queue.json` use `fsync` + temporary files + atomic `rename` with automatic `.bak` recovery to prevent corruption during power loss.
- **Optional Outbound Proxy Routing (`PROXY_URL`):** Optionally route relayed Devnet RPC broadcasts through an HTTP proxy (such as Tinyproxy over a VPN) so withdrawal broadcasts exit from a different IP address than your depositor wallet. If omitted, the server connects directly to Mina Devnet without requiring any proxy software.

---

## Trust Model & Fee Design

### Self-Hosted `v2.2-stable` vs. Planned `v3`

- **Self-Hosted Relayer Architecture (`v2.2-stable`):** In `v2.x`, the Node.js backend generates note secrets during `/api/build-deposit` and generates Pickles withdrawal proofs server-side so low-power clients do not have to run multi-minute WASM proving. Because the relayer sees note secrets during proving, **connect only to a relayer instance you self-host on a trusted LAN or over HTTPS**.
- **Planned `v3` Upgrades (Requires New Contract Deployment):**
  - **Blind Relayer & Browser Proving:** Generate note secrets and Pickles withdrawal proofs inside a browser Web Worker so note secrets never leave the browser; the relayer only validates transaction shape and co-signs as fee payer.
  - **Rolling Merkle Root History:** Maintain a rolling window of recent `commitmentsRoot` values (or actions/reducers) so concurrent deposits and withdrawals do not invalidate in-flight proofs.
  - **Domain-Separated Poseidon Hashes:** Use distinct prefixes (`Poseidon.hashWithPrefix`) for commitments and nullifiers.

### Flat Relayer Fee (`1.2 MINA` Policy / `2.0 MINA` Circuit Cap)

- **Uniform Payouts (`8.8 MINA` / `98.8 MINA`):** The zkApp circuit enforces `relayerFee <= 2.0 MINA` (`MAX_RELAYER_FEE`), while the relayer server applies a flat `1.2 MINA` fee on every withdrawal regardless of whether the destination wallet is brand new (`0 MINA`) or already active on-chain.
- **Preserves Anonymity Set Uniformity:** Keeping every exit identical in value prevents on-chain observers from splitting the anonymity set into fresh-wallet vs. existing-wallet cohorts based on payout size.
- **Relayer Gas Subsidy:** When withdrawing to a brand-new `0 MINA` address, the Mina protocol burns `1.0 MINA` from the relayer for account creation plus network gas. When withdrawing to an already-activated address, the unburned `1.0 MINA` remains in the relayer wallet to subsidize future fresh-wallet withdrawals.

---

## Switching & Changing the Contract Pool

Out of the box, `zkapp-v2.json` (`10 MINA`) and `zkapp-100.json` (`100 MINA`) point to shared immutable contracts on Mina Devnet so users running the repository contribute to the same anonymity sets.

### 1. Switching Between the 10 MINA and 100 MINA Pools (Web UI)

- **Manual Toggle:** Click **10 MINA Pool** or **100 MINA Pool** in the **Pool Denomination Tier** bar at the top of the Web UI to switch active vaults, balances, and anonymity set stats.
- **Automatic Note Detection:** On the **2. Unshield** tab, pasting or uploading any `.json` or `.enc.json` withdrawal note automatically detects its `tier` / `zkAppAddress` and switches the UI to the matching pool contract.

### 2. Pointing to a Different Existing Pool Contract Address

To connect your relayer to another already-deployed `ShieldedPool` (`10 MINA`) or `ShieldedPool100` (`100 MINA`) contract on Devnet:

1. Edit the `zkAppAddress` field in `zkapp-v2.json` (`10 MINA`) or `zkapp-100.json` (`100 MINA`):
   ```json
   {
     "tier": "100",
     "denomination": "100000000000",
     "zkAppAddress": "B62q_NEW_POOL_CONTRACT_ADDRESS"
   }
   ```
2. Clear the old contract's cached ledger (`pool-ledger.json` and `pool-ledger.json.bak`) so the server syncs the new contract's on-chain Merkle roots:
   ```bash
   rm -f pool-ledger.json pool-ledger.json.bak
   ```
   *(Note: You do **not** need to delete `./cache` or `./cache-100`—Pickles proving keys are tied to the circuit math, not the `B62q...` contract address.)*
3. Restart the service:
   ```bash
   sudo systemctl restart shielded-pool
   ```

### 3. Deploying Your Own Isolated / Private Pool Contract

Both `ShieldedPool` and `ShieldedPool100` override `deploy()` to permanently lock `setPermissions` and `setVerificationKey` to `Impossible` at deployment time:

1. Remove the existing `100 MINA` contract metadata, keypair, and local ledger entries:
   ```bash
   cd ~/shielded-pool
   rm -f zkapp-100.json keys/devnet-100.json pool-ledger.json pool-ledger.json.bak
   ```
2. Run the deployment script (requires at least `1.5 MINA` on your fee-payer wallet in `keys/devnet-feepayer.json`):
   ```bash
   npm run build
   node build/src/deploy-100.js
   ```
3. Wait ~3 minutes for the deployment transaction to confirm on Devnet, verify on-chain that permissions are locked (`Impossible`), delete `keys/devnet-100.json`, and restart the server:
   ```bash
   rm -f keys/devnet-100.json
   sudo systemctl restart shielded-pool
   ```

> **Note on Changing Denominations:** Because the deposit amount (`10_000_000_000` or `100_000_000_000` nanomina) is compiled into the Pickles verification key, creating a pool with a custom amount requires updating the constant in `src/ShieldedPool.ts`, deleting `./cache*` so `o1js` recompiles the circuit, and deploying to a fresh address.

---

## Quick Start (Direct Connection — No Proxy Required)

By default, no proxy is required—the backend connects directly to Mina Devnet RPC endpoints and serves both the Web UI and `/api/*` on port `5173`.

### 1. Clone & Install Dependencies

```bash
git clone https://github.com/DemiG33k/mina-shielded-pool.git
cd mina-shielded-pool

npm install
cd ui && npm install && npm run build && cd ..
```

### 2. Configure a Devnet Relayer Fee-Payer Wallet

The relayer pays network gas (and `1.0 MINA` new-account creation fees) when broadcasting anonymous withdrawals, recouping a flat `1.2 MINA` from the pool inside the ZK circuit.

1. Copy the example template into `keys/` with restricted permissions:
   ```bash
   mkdir -p -m 700 keys
   cp feepayer.example.json keys/devnet-feepayer.json
   chmod 600 keys/devnet-feepayer.json
   ```
2. Edit `keys/devnet-feepayer.json` with a funded Mina Devnet keypair:
   ```json
   {
     "privateKey": "EKE_YOUR_DEVNET_FEEPAYER_PRIVATE_KEY",
     "publicKey": "B62q_YOUR_DEVNET_FEEPAYER_PUBLIC_KEY"
   }
   ```
3. Confirm `feepayerKeyPath` in `config.json` points to `keys/devnet-feepayer.json`.

### 3. Build & Start the Server

```bash
npm run build
QUEUE_ENCRYPTION_KEY="$(openssl rand -hex 32)" node build/src/relayer-server.js
```

Open **`http://localhost:5173`** (or **`http://<your-pi-ip>:5173`** on your LAN).

> **Note:** On first startup, `o1js` compiles the Pickles ZK circuits (~2 minutes per tier on a Raspberry Pi 4) and caches proving keys in `./cache/` (`10 MINA`) and `./cache-100/` (`100 MINA`). Subsequent restarts load from cache in a few seconds.

---

## Running as a `systemd` Service (Raspberry Pi / Linux)

To keep the Web UI, prover, and background stealth withdrawal queue running automatically on boot with a standalone queue encryption key:

```bash
sudo mkdir -p /etc/shielded-pool
echo "QUEUE_ENCRYPTION_KEY=$(openssl rand -hex 32)" | sudo tee /etc/shielded-pool/queue.env > /dev/null
sudo chmod 600 /etc/shielded-pool/queue.env

NODE_BIN=$(which node)
sudo tee /etc/systemd/system/shielded-pool.service > /dev/null << EOF
[Unit]
Description=Mina Shielded Pool Web UI & ZK Relayer
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/shielded-pool/queue.env
Type=simple
User=$USER
WorkingDirectory=$HOME/shielded-pool
ExecStart=${NODE_BIN} build/src/relayer-server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now shielded-pool
```

### Useful Service Commands

- **Check status:** `sudo systemctl status shielded-pool --no-pager`
- **Follow live logs:** `journalctl -u shielded-pool -f`
- **Restart after updates:** `npm run build && (cd ui && npm run build) && sudo systemctl restart shielded-pool`

---

## Optional: Outbound Proxy Routing (`PROXY_URL`)

If you run an HTTP proxy such as **Tinyproxy** (for example, to route relayer RPC broadcasts through a VPN exit IP separate from your browser's Auro Wallet connection), set the `PROXY_URL` environment variable. If `PROXY_URL` is not set, the relayer operates normally over a direct connection.

### Option A: Running via CLI with a Proxy

```bash
# Without proxy authentication:
PROXY_URL="http://127.0.0.1:8888" node build/src/relayer-server.js

# With BasicAuth credentials (URL-encode special characters such as # as %23):
PROXY_URL="http://username:password@127.0.0.1:8888" node build/src/relayer-server.js
```

### Option B: Enabling Proxy Routing in `systemd`

```bash
sudo mkdir -p /etc/systemd/system/shielded-pool.service.d
sudo tee /etc/systemd/system/shielded-pool.service.d/proxy.conf > /dev/null << 'EOF'
[Service]
Environment="PROXY_URL=http://127.0.0.1:8888"
EOF
sudo chmod 600 /etc/systemd/system/shielded-pool.service.d/proxy.conf

sudo systemctl daemon-reload
sudo systemctl restart shielded-pool
```

> **Important `systemd` Escaping Note:** If your URL-encoded proxy password contains `%` (such as `%23` for `#`), escape each `%` as `%%` (e.g., `%%23`) inside `proxy.conf` so `systemd` does not treat it as a unit specifier.

When active, the Web UI stat card updates from **Native Prover** to **Proxy Active · Prover**. To disable proxy routing and revert to a direct connection later:

```bash
sudo rm -f /etc/systemd/system/shielded-pool.service.d/proxy.conf
sudo systemctl daemon-reload
sudo systemctl restart shielded-pool
```

---

## Security & Operational Notes

- **Never commit secrets or local state:** `.gitignore` excludes `keys/`, `pool-ledger.json*`, `withdrawal-queue.json*`, `mina-shield-note-*.json`, `./cache/`, and `./cache-100/`. Keep those files strictly local.
- **Privacy Hygiene:** `/api/info` strips `leafIndex` and `recipientAddress` from queue status responses, and completed jobs purge encrypted notes and linkage metadata after on-chain confirmation. Wait for multiple unspent deposits in a tier (or set **Minimum Pool Crowd** to `3+` in the Stealth Queue) before withdrawing to avoid 1-of-1 timing correlation.