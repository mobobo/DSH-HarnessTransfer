import { dshCapabilities, normalizeModelInfo, detectDshVersion } from './lib/dsh-adapter.mjs'
const caps = dshCapabilities()
console.log('version(plain node)=', detectDshVersion() ?? 'unknown', 'context cap=', caps.modelMetadata.context)
const out = normalizeModelInfo('codex', { id: 'gpt-6.2-sol-azure', name: 'gpt-6.2-sol-azure', context: { contextWindow: 1050000 }, reasoning: { efforts: [{ id: 'low', name: 'low' }] } }, caps)
console.log('normalized =', JSON.stringify(out))
