# Security Specification & Hardening Audit

## 1. Data Invariants
1. **Master Gate (`/users/{uid}`)**: Every subcollection record (`chartStates`, `settings`, `paperSessions`, `multiTemplates`, `backtestRuns`) MUST have an existing parent `/users/{uid}` document whose `ownerId == request.auth.uid`, and `uid == request.auth.uid` with `request.auth.token.email_verified == true`.
2. **Identity & Immutability**: Every document stores `ownerId == request.auth.uid`. `ownerId` and `createdAt` are immutable across updates; `createdAt == request.time` on create and `updatedAt == request.time` on create/update.
3. **Strict Market & Schema Bounds**:
   - `ChartState.symbol` is strictly `NQ | ES | GC | BTC`; `drawings` is a list of `<= 80` maps.
   - `MultiTemplate.layout` is strictly `auto | 1x1 | 2x1 | 1x2 | 2x2 | 3x2`; `panes` is a list of `<= 6` maps; optional `heightPreset` is `compact | standard | tall`.
   - `UserSettings.prefs` is a map of `<= 64` keys.
   - `BacktestRun.trades` is a list of `<= 250` maps.
   - All path IDs match `^[a-zA-Z0-9_-]{1,128}$`.
4. **PII Isolation**: `email` and `displayName` exist solely on `/users/{uid}`, restricted strictly to `isOwner(uid)` (`get` only, no `list`).

## 2. "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated Read**: `get(/users/alice)` with `auth = null`.
2. **Unverified Email Write**: `create(/users/alice)` with `auth.uid = 'alice'`, `email_verified = false`.
3. **Cross-Tenant Read**: `get(/users/alice/chartStates/NQ)` with `auth.uid = 'bob'`.
4. **Ghost / Shadow Field Injection**: `create(/users/alice)` with extra `{ isAdmin: true }` -> rejected by `keys().hasOnly(...)`.
5. **Orphan Subcollection Write**: `create(/users/alice/chartStates/NQ)` before `/users/alice` exists -> rejected by Master Gate `exists/get`.
6. **ID Poisoning**: `create(/users/alice/paperSessions/..%2Fevil)` or `150`-char ID -> rejected by `isValidId()`.
7. **Owner Spoofing**: `create(/users/alice/settings/prefs)` with `ownerId: 'bob'` while `auth.uid = 'alice'`.
8. **Timestamp Forgery**: `create(/users/alice/settings/prefs)` with client-backdated `createdAt`.
9. **Immutable Field Tampering**: `update(/users/alice/chartStates/NQ)` modifying `ownerId` or `createdAt`.
10. **Array Exhaustion (Denial of Wallet)**: `create(/users/alice/chartStates/NQ)` with `drawings.size() == 81`.
11. **Disallowed Symbol Injection**: `create(/users/alice/chartStates/SI)` with `symbol: 'SI'` -> rejected by `symbol in ['NQ', 'ES', 'GC', 'BTC']`.
12. **Blanket User List Scraping**: `list(/users)` with authenticated user -> rejected because `allow list` is denied on `/users/{uid}`.
