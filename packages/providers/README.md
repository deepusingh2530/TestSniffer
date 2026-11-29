# @testsniffer/providers

Deterministic heuristic and optional OpenAI-compatible healing providers for TestSniffer.

```bash
pnpm add @testsniffer/providers
```

```ts
import { CompositeProvider } from '@testsniffer/providers';
```

The provider is heuristic-only unless `TESTSNIFFER_LLM_API_KEY` is set. LLM credentials stay in the environment and never belong in source or package configuration.
