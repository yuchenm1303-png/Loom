# Loom Model Gateway

Loom built-in models are authenticated with the user's Loom account and routed through a Loom-owned gateway. Upstream provider credentials never ship in the desktop or web client.

```text
Loom Desktop / Loom Host
        │ scoped Loom model credential
        ▼
https://account.smirel.com/model/v1
        │
        ├─ validate account with account.smirel.com
        ├─ enforce per-user model entitlement
        └─ use server-side provider credential
                │
                └─ Ant Ling / future Loom-managed providers
```

## Built-in versus BYOK

Built-in provider rows in the Loom model picker are Loom-managed. The user does not enter a provider key. `Add connection` remains separate and stores a user's own provider key in their OS credential store.

For Ant Ling, the built-in group uses `https://account.smirel.com/model/v1`. A user-owned Ant Ling connection may still use `https://api.ant-ling.com/v1` directly.

## Authentication boundary

Electron main owns the Loom account session. When a built-in model declares `authMode=loom-account`, Electron main mints a scoped Loom model credential tied to the current login session immediately before sending the model spec to the local Agent Runtime. The React renderer never receives the token.

The gateway forwards neither that token nor any desktop credential to the upstream provider. It replaces it with the Loom-owned upstream credential stored only in the gateway environment.

## Entitlements

The account service stores optional per-user overrides in `model_entitlements`. Without an override, `LOOM_DEFAULT_BUILTIN_MODELS` (or Loom's bundled defaults) applies.

Admins can change a user's model access from `admin.smirel.com`. The gateway checks entitlement on every inference request, so hiding or disabling a model is enforced server-side rather than only in the UI.

## Deployment secrets

The gateway reads Ant Ling's upstream secret from `LOOM_ANT_LING_API_KEY`. A populated `.env.models` must never be committed. The desktop must never receive this value.

## 本地模型 (local-device)

The optional selection `builtin:local-device:qwen3.5-9b-local` uses the independent
本地模型 group and `/model/v1/local-device/chat/completions`. The policy service
migrates the previous managed selection and its rules on startup. The gateway routes only that model to a
single outbound HTTPS worker. It never sends device prompts to Muxway. The
computer owner controls the inference process and can see input. Tell users
which computer will process their data before granting access.

1. Generate a random 32-byte key on the Windows device. Save the lowercase
   64-character hex string without a newline in the current user's private
   `%LOCALAPPDATA%\Loom\QwenDevice\device.key`. Restrict the directory to the
   device user. Set `LOOM_QWEN_DEVICE_SHA256` on the gateway to the SHA-256
   hex digest of that ASCII string. Never put the key in the repository.
2. Deploy the gateway and policy together. In the policy container, call
   `PolicyStore(Path("/data/model-policy.db")).register_device_model()` once
   using the installed policy module. A fresh entry is disabled globally.
   Re-registering preserves the administrator's rules. External catalog
   refreshes cannot replace the device entry.
3. Run `node scripts/loom-qwen-device.cjs --check` with Node 24 and a local
   OpenAI-compatible text model named `qwen-local` on 127.0.0.1 port 18981.
   Run without the flag to start the visible worker. Closing it stops sharing.
   Only the device API uses the device key. The local model receives no
   account headers. Polling does not call the local inference server.
4. Review account and group denials before enabling the model globally under
   本地模型. As for other built-ins, a global denial wins over individual
   grants, and an enabled global rule allows accounts without overrides.
   Disable the rule to stop new requests. Rotate the digest and device key
   together to revoke a connector.

The broker is in memory and requires one gateway process. It handles one
device generation at a time, returns 429 when occupied and 503 when offline.
The worker accepts text, supports streaming and limits output to 8192 tokens.
No jobs are persisted or replayed on restart. Keep the PC awake and online.
