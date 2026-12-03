# Mina Shielded Pool (zkApp + Multi-Tier Stealth Relayer)

Zero-knowledge commitment–nullifier privacy pool built on Mina Protocol (`o1js`), featuring a native Node.js Pickles prover/relayer backend and a React + Vite web interface served from a single unified process.

- **Repository:** [DemiG33k/mina-shielded-pool](https://github.com/DemiG33k/mina-shielded-pool)
- **Network:** Mina Devnet
- **Default Shared Pool Contracts:**
  - **10 MINA Tier (`ShieldedPool`):** `B62qjRYsr7boXk5pueNF6vgVDUxKKEG6Yask2cMn8pxmvjUdAYs6cui` (tracked in `zkapp-v2.json` · `8.8 MINA` net payout after `1.2 MINA` relayer fee cap)
  - **100 MINA Tier (`ShieldedPool100`):** Tracked in `zkapp-100.json` (`98.8 MINA` net payout after `1.2 MINA` relayer fee cap)

---

## Privacy & Architecture Features

- **Multi-Tier Fixed Denominations:** Separate fixed-amount vaults (`10 MINA` and `100 MINA`) ensure every note within a tier is identical and fungible, preventing amount-matching correlation on block explorers while keeping circuit proving fast on low-power hardware.
- **Zero-Knowledge Membership & Nullifiers:** Deposits hash a secret and nullifier secret with Poseidon and insert the commitment into an on-chain height-20 Merkle tree. Withdrawals prove Merkle membership and publish a unique nullifier via a gasless relayer so a `0 MINA` fresh wallet can receive funds with no on-chain link to the depositor.
- **Persistent Stealth Queue:** Schedule withdrawals on the server with randomized time delays (`15s` up to `2 hours`) and minimum pool crowd thresholds (`>= 3` or `>= 5` deposits). Jobs persist in `withdrawal-queue.json` and execute automatically in the background even after closing your browser.
- **Client-Side AES-256-GCM Note Encryption:** Optionally encrypt downloaded withdrawal notes in the browser using PBKDF2 (120,000 SHA-256 iterations) + AES-256-GCM (`Web Crypto API` on HTTPS/localhost, with an automatic byte-compatible `node-forge` fallback for plain HTTP LAN access) before saving `.enc.json` files to disk, paired with automatic browser memory wipe after submission.
- **Resilient Multi-Tier Merkle Ledger (`pool-ledger.json`):** Maintains commitment state per tier locally and supports direct note JSON import in the UI so deposits and proofs continue working seamlessly even when public Devnet archive nodes time out.
- **Optional Outbound Proxy Routing (`PROXY_URL`):** Optionally route relayed Devnet RPC broadcasts through an HTTP proxy (such as Tinyproxy over a VPN) so withdrawal broadcasts exit from a different IP address than your depositor wallet. If omitted, the server connects directly to Mina Devnet without requiring any proxy software.

---

## Switching & Changing the Contract Pool

Out of the box, `zkapp-v2.json` (`10 MINA`) and `zkapp-100.json` (`100 MINA`) point to shared public contracts on Mina Devnet so everyone running the repository contributes to the same anonymity sets. Depending on what you need, you can switch tiers in the UI, point to another existing contract address, or deploy your own isolated pool contract.

### 1. Switching Between the 10 MINA and 100 MINA Pools (Web UI)

- **Manual Toggle:** Click **10 MINA Pool** or **100 MINA Pool** in the **Pool Denomination Tier** bar at the top of the Web UI to switch active vaults, balances, and anonymity set stats.
- **Automatic Note Detection:** On the **2. Unshield** tab, pasting or uploading any `.json` or `.enc.json` withdrawal note automatically detects its `tier` / `zkAppAddress` and switches the UI to the matching pool contract.

### 2. Pointing to a Different Existing Pool Contract Address

To connect your relayer to another already-deployed `ShieldedPool` (`10 MINA`) or `ShieldedPool100` (`100 MINA`) contract on Devnet:

1. Edit the `zkAppAddress` field in the corresponding config file (`zkapp-v2.json` for `10 MINA`, or `zkapp-100.json` for `100 MINA`):
   ```json
   {
     "tier": "100",
     "denomination": "100000000000",
     "zkAppAddress": "B62q_NEW_POOL_CONTRACT_ADDRESS"
   }
   ```
2. Clear the old contract's cached commitments in `pool-ledger.json` (or delete `pool-ledger.json` if starting fresh) so the server syncs the new contract's on-chain Merkle tree:
   ```bash
   rm -f pool-ledger.json
   ```
   *(Note: You do **not** need to delete `./cache` or `./cache-100`—Pickles proving keys are tied to the circuit math, not the `B62q...` contract address.)*
3. Restart the service:
   ```bash
   sudo systemctl restart shielded-pool
   ```

### 3. Deploying Your Own Isolated / Private Pool Contract

If you want to spin up a brand-new, separate `100 MINA` pool at a fresh `B62q...` address:

1. Remove the existing `100 MINA` contract metadata, keypair, and local ledger entries:
   ```bash
   cd ~/shielded-pool
   rm -f zkapp-100.json keys/devnet-100.json
   ```
   *(If `pool-ledger.json` already has deposits for the old `100 MINA` contract, remove `pool-ledger.json` or reset its `"100"` object so the new empty tree starts at index `0`.)*
2. Run the deployment script (requires at least `1.5 MINA` on your fee-payer wallet in `keys/devnet-feepayer.json`):
   ```bash
   npm run build
   node build/src/deploy-100.js
   ```
   This generates a fresh contract keypair in `keys/devnet-100.json`, deploys `ShieldedPool100` to Devnet, and writes the new public address to `zkapp-100.json`.
3. Wait ~3 minutes for the deployment transaction to confirm on Devnet, then restart the server:
   ```bash
   sudo systemctl restart shielded-pool
   ```

> **Note on Changing Denominations:** Because the deposit amount (`10_000_000_000` or `100_000_000_000` nanomina) is compiled into the Pickles verification key, creating a pool with a custom amount (e.g., `50 MINA` or `1,000 MINA`) requires updating the constant in `src/ShieldedPool.ts`, deleting the corresponding `./cache*` folder so `o1js` recompiles the circuit, and deploying a new contract address.

---

## Quick Start (Direct Connection — No Proxy Required)

By default, no proxy is required—the backend connects directly to Mina Devnet RPC endpoints and serves both the Web UI and `/api/*` on port `5173`.

### 1. Clone & Install Dependencies

```bash
git clone [https://github.com/DemiG33k/mina-shielded-pool.git](https://github.com/DemiG33k/mina-shielded-pool.git)
cd mina-shielded-pool

npm install
cd ui && npm install && npm run build && cd ..
```

### 2. Configure a Devnet Relayer Fee-Payer Wallet

The relayer pays network gas (and new-account creation fees) when broadcasting anonymous withdrawals, recouping `1.2 MINA` from the pool inside the ZK circuit.

1. Copy the example template into `keys/`:
   ```bash
   mkdir -p keys
   cp feepayer.example.json keys/devnet-feepayer.json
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
node build/src/relayer-server.js
```

Open **`http://localhost:5173`** (or **`http://<your-pi-ip>:5173`** on your LAN).

> **Note:** On first startup, `o1js` compiles the Pickles ZK circuits (~2 minutes per tier on a Raspberry Pi 4) and caches proving keys in `./cache/` (`10 MINA`) and `./cache-100/` (`100 MINA`). Subsequent restarts load from cache in a few seconds.

---

## Running as a `systemd` Service (Raspberry Pi / Linux)

To keep the Web UI, prover, and background stealth withdrawal queue running automatically on boot:

```bash
NODE_BIN=$(which node)
sudo tee /etc/systemd/system/shielded-pool.service > /dev/null << EOF
[Unit]
Description=Mina Shielded Pool Web UI & ZK Relayer
After=network-online.target
Wants=network-online.target

[Service]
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
PROXY_URL="[http://127.0.0.1:8888](http://127.0.0.1:8888)" node build/src/relayer-server.js

# With BasicAuth credentials (URL-encode special characters such as # as %23):
PROXY_URL="[http://username:password@127.0.0.1:8888](http://username:password@127.0.0.1:8888)" node build/src/relayer-server.js
```

### Option B: Enabling Proxy Routing in `systemd`

Use a `systemd` drop-in override file so proxy credentials stay separate from the main service file and repository:

```bash
sudo mkdir -p /etc/systemd/system/shielded-pool.service.d
sudo tee /etc/systemd/system/shielded-pool.service.d/proxy.conf > /dev/null << 'EOF'
[Service]
Environment="PROXY_URL=[http://127.0.0.1:8888](http://127.0.0.1:8888)"
EOF
sudo chmod 600 /etc/systemd/system/shielded-pool.service.d/proxy.conf

sudo systemctl daemon-reload
sudo systemctl restart shielded-pool
```

> **Important `systemd` Escaping Note:** If your URL-encoded proxy password contains `%` (such as `%23` for `#`), escape each `%` as `%%` (e.g., `%%23`) inside `proxy.conf` so `systemd` does not treat it as a unit specifier.

When active, the Web UI stat card updates from **Pi 4 Native Prover** to **Proxy Active · Pi 4 Prover**. To disable proxy routing and revert to a direct connection later:

```bash
sudo rm -f /etc/systemd/system/shielded-pool.service.d/proxy.conf
sudo systemctl daemon-reload
sudo systemctl restart shielded-pool
```

---

## Security & Operational Notes

- **Never commit secrets or local state:** `.gitignore` excludes `keys/`, `pool-ledger.json`, `withdrawal-queue.json`, `mina-shield-note-*.json`, `./cache/`, and `./cache-100/`. Keep those files strictly local.
- **Anonymity Set:** Zero-knowledge proofs hide which deposit belongs to which withdrawal, but withdrawing when only `1` deposit exists in a tier leaks timing correlation. Wait until multiple deposits are in that tier (or set **Minimum Pool Crowd** to `3+` in the Stealth Queue) for stronger privacy.
## Privacy & UX Features

* **Encrypted Stealth Queue at Rest (`withdrawal-queue.json`):** Delayed stealth withdrawals encrypt note secrets on disk using `AES-256-GCM` (key derived from the local relayer key in `src/privacy-upgrades.ts`) and decrypt them in RAM only while generating the Pickles proof.
* **Offline Note Status & Self-Linkage Inspector (`ui/src/NoteInspector.tsx`):** Drop one or more `.json` or `.enc.json` note files into the UI to check pool tier, deposit confirmation, anonymity crowd size, and spent/unspent nullifier status without starting a proof. Includes a recipient address check that warns against accidental self-linkage to your connected wallet or relayer address.
- **Flat Relayer Fee (`1.2 MINA`):** Deducts a uniform `1.2 MINA` relayer fee on every withdrawal (`8.8 MINA` payout on the 10 MINA tier; `98.8 MINA` on the 100 MINA tier) so all exits share identical output amounts rather than revealing whether a destination wallet was brand-new or pre-existing.
* **Stealth Queue Cleanup (`POST /api/clear-queue`):** The **Clear Finished** button in the Server Stealth Queue panel purges `completed` and `failed` receipts from disk and the UI while preserving active `queued` and `proving` jobs, removing local note-to-recipient history.

### Choosing a Pool Contract (Shared vs. New Deployment)

* **Recommended — Join the Existing Shared Pools:** Keep the included `zkapp-v2.json` (10 MINA) and `zkapp-100.json` (100 MINA) contract addresses as-is. Sharing the same on-chain vaults pools all users into a single larger anonymity set, and the server's GraphQL archive resync automatically reconstructs the local Merkle tree without requiring note files from other depositors. You only need to generate and fund your own local relayer wallet in `config.json` and set `QUEUE_ENCRYPTION_KEY`.
* **Optional — Deploy Your Own Pool Contracts:** Only run a fresh zkApp deployment if you are modifying the `o1js` circuit, adding a new denomination tier, or starting an isolated test environment.

### Flat Relayer Fee & Uniform Payout Design

* **Fixed 1.2 MINA Relayer Fee (`8.8 MINA` / `98.8 MINA` Payouts):** Every withdrawal deducts a flat `1.2 MINA` relayer fee regardless of whether the destination wallet is brand new or already active on-chain.
* **Preserves Anonymity Set Uniformity:** Keeping every exit identical in value prevents on-chain observers from splitting the anonymity set into fresh-wallet vs. existing-wallet cohorts based on payout size.
* **Relayer Gas Subsidy:** When withdrawing to a brand-new `0 MINA` address, the Mina protocol burns `1.0 MINA` from the relayer for account creation plus network gas. When withdrawing to an already-activated address, the unburned `1.0 MINA` remains in the relayer wallet to subsidize future fresh-wallet withdrawals.
