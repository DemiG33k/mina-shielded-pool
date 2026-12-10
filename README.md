# Mina Shielded Pool (v3 — Zero-Trust Multi-Tier Privacy Vault)

A non-custodial, zero-knowledge commitment–nullifier privacy vault built on **Mina Protocol (`o1js` v3.1.0)**, featuring client-side Web Worker Pickles proving, a zero-trust blind Node.js relayer, and a React + Vite web interface served from a single unified process.

- **Repository:** [DemiG33k/mina-shielded-pool](https://github.com/DemiG33k/mina-shielded-pool)
- **Network:** Mina Devnet
- **Immutable Shared Pool Contracts (v3 — Permissions Locked On-Chain):**
  - **10 MINA Tier (`ShieldedPoolV3`):** `B62qoQo5aJ72vUiKzg3k9t1xoapGXkQ6HYPPBfTWrgMCE6YWqVbvbDv` (tracked in `zkapp-v3-10.json` · deploy tx `5Ju9MpQAF7vE4YNqyy8oPjjHHMgfkv7h3WAqhVr2Hhtq9AoJwhU8` · `8.8 MINA` net payout via Blind Pi or `10.0 MINA` via Self-Relay; circuit cap `2.0 MINA`)
  - **100 MINA Tier (`ShieldedPool100V3`):** `B62qmf2gfgdoKGDWfsuU5PjjSVRgJ73Rw3Y2N7ZS2aU42b4WrX5aNCU` (tracked in `zkapp-v3-100.json` · deploy tx `5JugcLjFYbr64DKhMMLMkRer4kbFy5kNRQ8z9Zkuyd2Z7JAAAsKr` · `98.8 MINA` net payout via Blind Pi or `100.0 MINA` via Self-Relay; circuit cap `2.0 MINA`)

> **Immutability Guarantee:** Both shared Devnet `v3` pool contracts have `setPermissions`, `setVerificationKey`, `setDelegate`, `setTiming`, `setZkappUri`, `setTokenSymbol`, `incrementNonce`, and `setVotingFor` permanently set to `Impossible` on-chain, and their deployment zkApp private keys (`keys/devnet-v3-*.json`) have been purged. State updates (`editState: Proof`) and withdrawals (`send: Proof`) can only be authorized by valid Pickles zero-knowledge proofs.

---

## Execution & Relay Modes: Security Trade-Offs & Advantages

The `v3` interface lets you choose **where** zero-knowledge proofs are generated and **who** pays blockchain fees across three execution modes:

| Mode | Where Proof Is Built | Who Pays Gas & Fees | Net Payout (10 / 100 MINA) | Secrets Seen by Pi? | Works If Pi Is Offline? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Browser Prover + Blind Pi** | Browser Web Worker (`zk-worker.ts`) | Pi Relayer (`1.2 MINA` fee covers `1.0 MINA` new-account burn + `0.2 MINA` gas/service) | **8.8 MINA** / **98.8 MINA** | **No** (Zero-Trust) | No |
| **Browser Self-Relay (Auro)** | Browser Web Worker (`zk-worker.ts`) | Your Burner Auro Wallet (`~0.1 MINA` gas; `0 MINA` relayer fee) | **10.0 MINA** / **100.0 MINA** | **No** (Zero-Trust) | **Yes (100% Standalone)** |
| **Pi 4 Server Prover** | Raspberry Pi 4 Backend | Pi Relayer (`1.2 MINA` fee) | **8.8 MINA** / **98.8 MINA** | Yes (Trusted LAN/Self-Host) | No |

### 1. Browser Prover + Blind Pi (`0 MINA` Burner Bootstrapping & Stealth Queue)
* **How it works:** Your browser generates the secret note and computes the Pickles SNARK proof locally inside a Web Worker (`ui/src/zk-worker.ts`), then submits *only* the finished proof (`POST /api/blind-relay` or `POST /api/blind-queue`) for the Pi relayer to co-sign and broadcast.
* **Security & Privacy Advantages:**
  * **Zero trust in the relayer:** Note secrets (`secret` and `nullifierSecret`) never leave your browser—even a compromised or third-party relayer cannot steal your note or link your deposit to your withdrawal.
  * **Bootstraps brand-new `0 MINA` burner wallets:** On Mina, an empty `0 MINA` address cannot pay its own first transaction fee. The Pi relayer pays the `1.0 MINA` protocol account-creation burn and network gas upfront, creating a completely fresh burner wallet with **zero on-chain link** to your main wallet or any earlier burner wallets.
  * **Background Stealth Queue:** Supports persistent server-side randomized time delays (`15s`–`2 hours`) and minimum anonymity crowd thresholds (`≥ 3` or `≥ 5` unspent deposits) that execute even after you close your browser.
  * **IP separation:** Broadcasts exit from the Pi's network (and optional `PROXY_URL` VPN tunnel) rather than your browser's IP address.
* **Trade-Offs:**
  * Deducts the flat `1.2 MINA` relayer fee (`1.0 MINA` account-creation burn + `0.2 MINA` gas/service subsidy).
  * Requires the Pi relayer backend to be online to co-sign and broadcast.

### 2. Browser Self-Relay (Auro · `0 MINA` Fee — Sovereign Burner Loop)
* **How it works:** Your browser builds the SNARK proof locally with `relayerFee = 0`, reconstructs the commitment tree directly from public Mina Devnet Archive nodes if the Pi is unavailable, and broadcasts directly through your connected Auro Wallet.
* **Security & Privacy Advantages:**
  * **Complete exit sovereignty (never reliant on the Pi):** Even if your Raspberry Pi is powered off or permanently offline, your browser can prove and withdraw every note directly to Devnet—your funds can never be trapped.
  * **Maximum payout (`0%` relayer fee):** Keep the full **10.0 MINA** or **100.0 MINA** deposit, paying only standard Mina network gas (`~0.1 MINA`).
  * **Main wallet remains unlinked:** The zero-knowledge proof still breaks the on-chain link between your original depositing wallet and your burner wallet.
* **Trade-Offs:**
  * **Requires an already-funded burner wallet:** A `0 MINA` address cannot sign as `feePayer`; you must first bootstrap the burner wallet (using Mode 1) so it holds enough MINA to cover `~0.1 MINA` gas.
  * **Burner address reuse vs. chaining linkability:**
    * Withdrawing repeatedly *into the same funded burner wallet* keeps your main wallet hidden and costs zero relayer fees, but all payouts accumulate at that single burner address (observers on Minascan can see its combined balance and outgoing spending).
    * Using Burner #1 to self-relay a withdrawal into a *second* brand-new `0 MINA` wallet (`Burner #2`) costs `1.1 MINA` (`1.0 MINA` creation burn + `0.1 MINA` gas) and **visibly links Burner #1 to Burner #2** on Minascan as the `feePayer`. Whenever you want a fresh `0 MINA` wallet with zero link even to Burner #1, use **Browser Prover + Blind Pi**.
  * **No background delay & direct RPC IP:** You must keep the browser tab open during the ~60-second proving and broadcast step, and your browser talks directly to Devnet GraphQL endpoints unless routed through a browser VPN/proxy.

### 3. Pi 4 Server Prover (Low-RAM / Mobile Fallback)
* **How it works:** Delegates secret generation and Pickles circuit proving (`POST /api/build-deposit`, `/api/relay-withdraw`, `/api/queue-withdraw`) to the Node.js backend on the Raspberry Pi 4.
* **Security & Privacy Advantages:**
  * **Lightweight mobile compatibility:** Enables older phones or memory-constrained mobile browsers to shield and unshield without freezing or hitting WASM out-of-memory limits.
  * **Full Stealth Queue & `PROXY_URL` support:** Supports background delayed releases and VPN proxy routing.
* **Trade-Offs:**
  * **Trusted-host requirement:** Because the Pi sees your note secrets during server-side proving, use this mode **only on a self-hosted Pi you control** over a trusted LAN or HTTPS.
  * Deducts the `1.2 MINA` relayer fee and requires the Pi backend to be online.

---

## Recommended Workflow: The Sovereign Burner Wallet Loop

Combining **Browser Prover + Blind Pi** with **Browser Self-Relay (Auro)** gives you both unlinked `0 MINA` wallet creation and zero-fee, Pi-independent withdrawals:

1. **Deposit from your main wallet:** On **1. Shield**, connect your main Auro Wallet and deposit `10` or `100 MINA`. Your browser generates the secret note locally and downloads `.json` (or password-encrypted `.enc.json`).
2. **Bootstrap a `0 MINA` burner wallet once:** Switch to **Browser Prover + Blind Pi**, generate a fresh `B62q...` burner address on **2. Unshield**, and withdraw a `10 MINA` note into it. The Pi pays the `1.0 MINA` account-creation burn and delivers **8.8 MINA** with zero on-chain connection to your main wallet.
3. **Operate independently via Self-Relay:** Import that funded burner wallet into Auro and switch to **Browser Self-Relay (Auro · 0 MINA Fee)**. From this point forward, you can shield and unshield into that burner wallet indefinitely—receiving **100% of your pool payouts (`10.0` or `100.0 MINA`)** with zero relayer fees and zero dependence on the Raspberry Pi.
4. **Spin up additional isolated burners on demand:** Whenever you need a brand-new `0 MINA` address with zero on-chain history linking it to your existing burner, run one withdrawal through **Browser Prover + Blind Pi** (ideally with a **Stealth Queue** delay).

---

## Core v3 Architecture & Privacy Hardening

- **6-Root Rolling Merkle History Window (`src/ShieldedPoolV3.ts`):** Utilizes all 8 on-chain `@state(Field)` slots (`commitmentsRoot`, `prevRoot1`–`prevRoot5`, `nullifiersRoot`, `nextIndex`) over a height-20 Merkle tree ($2^{20} = 1,048,576$ deposits per pool). Every deposit shifts `commitmentsRoot → prevRoot1 → ... → prevRoot5`, and withdrawals verify membership against any of the 6 most recent roots—preventing concurrent deposits from invalidating an in-flight browser proof.
- **Domain-Separated Poseidon Hashes:** Commitments and nullifiers use distinct domain prefixes (`Poseidon.hashWithPrefix`) to eliminate cross-protocol hash collisions:
  - Commitment: `Poseidon.hashWithPrefix('ShieldedPoolV3_cm', [secret, nullifierSecret])`
  - Nullifier: `Poseidon.hashWithPrefix('ShieldedPoolV3_nf', [nullifierSecret])`
- **Multi-Threaded Browser WASM Worker (`ui/src/zk-worker.ts`):** Serves `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers so browsers unlock `SharedArrayBuffer` multi-threaded Pickles proving, backed by IndexedDB circuit caching and direct Devnet Archive GraphQL witness reconstruction.
- **Blind Relayer Transaction Firewall (`validateBlindWithdrawalTx`):** Before co-signing any client-proved blind withdrawal (`POST /api/blind-relay` or `POST /api/blind-queue`), the relayer verifies that the transaction only touches the deployed `v3` contract, recipient, and relayer keys, enforces `relayerFee <= 1.2 MINA`, and restricts any signed relayer `AccountUpdate` strictly to a `-1.0 MINA` `AccountUpdate.fundNewAccount` debit (`incrementNonce: false`), restoring `lazyAuthorization` on both `feePayer` and the `fundNewAccount` update prior to signing.
- **Multi-Tier Fixed Denominations & Uniform Blind Payouts:** Separate `10 MINA` and `100 MINA` vaults prevent amount-matching correlation, while the flat `1.2 MINA` relayer fee keeps all Blind Pi exits uniform regardless of whether the recipient is brand new (`0 MINA`) or already activated.
- **Unspent Anonymity Set Tracking:** Tracks **unspent deposits** (`confirmed deposits − spent nullifiers`) alongside cumulative deposits so you can gauge the active anonymity crowd before withdrawing.
- **Persistent Confirmation-Gated Stealth Queue (`withdrawal-queue-v3.json`):** Schedules delayed withdrawals with cryptographically randomized timers (`15s` up to `2 hours` via `crypto.randomInt`) and minimum unspent crowd thresholds (`≥ 3` or `≥ 5`), retaining jobs across `queued` → `proving` → `broadcast` states until on-chain confirmation (with automatic retries on dropped transactions) and purging sensitive metadata once confirmed.
- **Client-Side AES-256-GCM Note Encryption & Note Inspector (`ui/src/NoteInspector.tsx`):** Encrypts downloaded `.enc.json` notes in the browser using PBKDF2 (`120,000` SHA-256 iterations) + AES-256-GCM (`Web Crypto API` on HTTPS/localhost with a byte-compatible `node-forge` fallback on plain HTTP LANs). Drop any `.json` or `.enc.json` file into the **Note Inspector** to check tier, confirmation, anonymity crowd size, spent/unspent status, and self-linkage warnings locally without triggering a proof.
- **Atomic SD-Card Safe Persistence & Optional VPN Proxy (`PROXY_URL`):** State writes to `pool-ledger-v3.json` and `withdrawal-queue-v3.json` use `fsync` + temporary files + atomic `rename` with automatic `.bak` recovery, and outbound Devnet RPC calls can optionally route through an HTTP proxy (such as Tinyproxy over a VPN).

---

## Switching & Changing the Contract Pool

Out of the box, `zkapp-v3-10.json` (`10 MINA`) and `zkapp-v3-100.json` (`100 MINA`) point to shared immutable `v3` contracts on Mina Devnet so all users contribute to the same anonymity sets.

### 1. Switching Between the 10 MINA and 100 MINA Pools (Web UI)
- **Manual Toggle:** Click **10 MINA Pool** or **100 MINA Pool** in the **Pool Denomination Tier** bar at the top of the Web UI to switch active vaults, balances, and anonymity set stats.
- **Automatic Note Detection:** On **2. Unshield**, pasting or uploading any `.json` or `.enc.json` withdrawal note automatically detects its `tier` / `zkAppAddress` and switches the UI to the matching pool contract.

### 2. Pointing to a Different Existing v3 Pool Contract Address
1. Edit `zkAppAddress` in `zkapp-v3-10.json` (`10 MINA`) or `zkapp-v3-100.json` (`100 MINA`):
   ```json
   {
     "version": "v3",
     "tier": "100",
     "denomination": "100000000000",
     "zkAppAddress": "B62q_NEW_V3_POOL_CONTRACT_ADDRESS"
   }
   ```
2. Clear the cached `v3` ledger so the server syncs the new contract's rolling roots:
   ```bash
   rm -f pool-ledger-v3.json pool-ledger-v3.json.bak
   ```
   *(You do **not** need to delete `./cache-v3-10` or `./cache-v3-100`—Pickles proving keys depend on the circuit math, not the `B62q...` contract address.)*
3. Restart the service:
   ```bash
   sudo systemctl restart shielded-pool
   ```

### 3. Deploying Your Own Isolated / Private v3 Pool Contracts
`deploy-v3.ts` compiles and deploys both `ShieldedPoolV3` (`10 MINA`) and `ShieldedPool100V3` (`100 MINA`) with all permissions locked to `Impossible` at deployment time:

1. Back up or remove existing `zkapp-v3-*.json` metadata and local `v3` ledger files:
   ```bash
   cd ~/shielded-pool
   rm -f zkapp-v3-10.json zkapp-v3-100.json pool-ledger-v3.json pool-ledger-v3.json.bak
   ```
2. Run the `v3` deployment script (requires at least `3.0 MINA` on `keys/devnet-feepayer.json`):
   ```bash
   npm run build
   node build/src/deploy-v3.js
   ```
3. Wait ~3 minutes for both deployment transactions to confirm on Devnet, verify on-chain permissions are locked (`Impossible`), securely delete `keys/devnet-v3-*.json`, and restart the server:
   ```bash
   shred -u keys/devnet-v3-*.json 2>/dev/null || rm -f keys/devnet-v3-*.json
   sudo systemctl restart shielded-pool
   ```

> **Note on Changing Denominations:** Because `DENOMINATION_10` and `DENOMINATION_100` are compiled into the Pickles verification keys, creating a pool with a custom amount requires updating the constant in both `src/ShieldedPoolV3.ts` and `ui/src/ShieldedPoolV3.ts`, deleting `./cache-v3-*` so `o1js` recompiles the circuits, and deploying to fresh addresses.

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
The relayer pays network gas (and `1.0 MINA` new-account creation burns) when broadcasting Blind Pi or Pi Server withdrawals, recouping a flat `1.2 MINA` from the pool inside the ZK circuit.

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

### 3. Build, Run Tests & Start the Server
```bash
npm test
npm run build
QUEUE_ENCRYPTION_KEY="$(openssl rand -hex 32)" node build/src/relayer-server.js
```

Open **`http://localhost:5173`** (or your HTTPS reverse-proxy domain).

> **Browser Proving Secure-Context Note:** Browsers only expose `SharedArrayBuffer` (required for multi-threaded `o1js` WASM proving in `zk-worker.ts`) on `http://localhost` / `127.0.0.1` or over **HTTPS** with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers active. If accessing the Pi from another device on your LAN, serve it behind an HTTPS reverse proxy (or Cloudflare Tunnel) to unlock full browser proving speed.

> **First-Boot Proving Key Cache:** On first startup, `o1js` compiles the `v3` Pickles circuits (~2 minutes per tier on a Raspberry Pi 4) and caches proving keys in `./cache-v3-10/` and `./cache-v3-100/`. Subsequent restarts load from disk in a few seconds.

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
Description=Mina Shielded Pool v3 Web UI & Blind ZK Relayer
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
- **Restart after updates:** `(cd ui && npm run build) && npm run build && sudo systemctl restart shielded-pool`

---

## Optional: Outbound Proxy Routing (`PROXY_URL`)

If you run an HTTP proxy such as **Tinyproxy** (for example, to route relayer RPC broadcasts through a VPN exit IP separate from your browser's Auro Wallet connection), set `PROXY_URL`. If omitted, the relayer connects directly to Mina Devnet.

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

When active, the Web UI stat card displays **Proxy Active**. To disable proxy routing and revert to a direct connection later:
```bash
sudo rm -f /etc/systemd/system/shielded-pool.service.d/proxy.conf
sudo systemctl daemon-reload
sudo systemctl restart shielded-pool
```

---

## Backend API Endpoints (`src/relayer-server.ts`)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/info` | Returns prover status, relayer public key, contract addresses, TVL, unspent crowd counts, rolling roots, and sanitized queue status |
| `GET` | `/api/commitments/:tier` | Returns ordered leaf commitments (`10` or `100`) so the browser Web Worker can build Merkle witnesses locally |
| `GET` | `/api/check-account?address=...` | Queries Devnet balance and account existence (`0 MINA` burner verification) |
| `POST` | `/api/record-pending-commitment` | Records a client-generated commitment hash (without note secrets) in `pool-ledger-v3.json` |
| `POST` | `/api/blind-relay` | Validates, co-signs (`feePayer` + optional `-1.0 MINA` `fundNewAccount`), and broadcasts a browser-proved withdrawal |
| `POST` | `/api/blind-queue` | Queues a browser-proved withdrawal in `withdrawal-queue-v3.json` for randomized delay and/or minimum crowd release |
| `POST` | `/api/inspect-note` | Checks note tier, confirmation, anonymity set size, and spent/unspent nullifier status without generating a proof |
| `POST` | `/api/build-deposit` | Pi-side deposit builder (used only when **Pi 4 Server Prover** mode is selected) |
| `POST` | `/api/relay-withdraw` | Pi-side instant withdrawal prover & relayer (used only in **Pi 4 Server Prover** mode) |
| `POST` | `/api/queue-withdraw` | Pi-side stealth queue scheduler (used only in **Pi 4 Server Prover** mode) |
| `POST` | `/api/resync-ledger` | Reconstructs `pool-ledger-v3.json` from Mina Devnet Archive GraphQL events |

---

## Security & Operational Notes

- **Never commit secrets or local state:** `.gitignore` excludes `keys/`, `*.key`, `.env`, `pool-ledger*.json*`, `withdrawal-queue*.json*`, `note.json`, `mina-shield-note-*.json`, `cache/`, `cache-100/`, `cache-v3-10/`, and `cache-v3-100/`. Keep those files strictly local.
- **Privacy Hygiene:** `/api/info` strips `leafIndex` and `recipientAddress` from queue status responses, and completed stealth queue jobs purge encrypted notes and linkage metadata after on-chain confirmation. Wait for multiple unspent deposits in a tier (or set **Minimum Pool Crowd** to `3+` in the Stealth Queue) before withdrawing to avoid 1-of-1 timing correlation.