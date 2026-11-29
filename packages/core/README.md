# @testsniffer/core

Fail-closed configuration, redaction, hash-chained audit logging, and assertion-lock guardrails for TestSniffer.

```bash
pnpm add @testsniffer/core
```

```ts
import { loadConfig, createRedactor } from '@testsniffer/core';

const config = loadConfig();
const redactor = createRedactor(config.redaction);
const safeSnapshot = redactor.redactValue(snapshot);
```

API keys and HMAC keys must be supplied through environment variables. See the repository README for configuration and safety guarantees.
