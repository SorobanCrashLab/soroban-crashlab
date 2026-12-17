export { downsampleCorpusStats, UTILS_BOUNDARY } from './downsampler';

// NOTE: Do not export `./server-only` from this browser-safe barrel.
// Server utilities must be imported from `@/lib/utils/server-only`.
